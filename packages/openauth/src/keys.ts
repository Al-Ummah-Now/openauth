import {
  exportJWK,
  exportPKCS8,
  exportSPKI,
  generateKeyPair,
  importPKCS8,
  importSPKI,
  JWK,
  KeyLike,
} from "jose"
import { Storage, StorageAdapter } from "./storage/storage.js"

const signingAlg = "ES256"

/** JWS algorithm used for newly generated signing keys. */
export const SIGNING_ALG = signingAlg
const encryptionAlg = "RSA-OAEP-512"

/**
 * Keys are listed in one index per kind, `["keys:signing"]` and
 * `["keys:encryption"]` (no other key's prefix), in the storage adapter's atomic store (OA-3):
 *
 * - every key has its own random `kid`, so two keys can never share one;
 * - a new key is added with compare-and-set on the index, so of processes
 *   racing to create the first key exactly one succeeds and the others use
 *   it (no process ever signs with a key that lost the race);
 * - every key in the index is returned (newest first): JWKS publishes all
 *   non-expired keys.
 *
 * Keys stored by older versions (`signing:key/primary` and other
 * `signing:key/*` entries in the plain store) are adopted into the index on
 * first use, keeping their ids. New keys are also written to the plain store
 * under `<kind>:key/<kid>` so older readers still find them.
 */
const INDEX = {
  signing: ["keys:signing"],
  encryption: ["keys:encryption"],
} as const
const LEGACY_PREFIX = {
  signing: ["signing:key"],
  encryption: ["encryption:key"],
} as const

interface KeyIndex {
  keys: SerializedKeyPair[]
}

/**
 * Loads in progress, per storage adapter and key type. Only used for stores
 * without atomic operations, see `locked`.
 */
const keyGenerationLocks = new WeakMap<
  StorageAdapter,
  Map<string, Promise<KeyPair[]>>
>()

interface SerializedKeyPair {
  id: string
  publicKey: string
  privateKey: string
  created: number
  alg: string
  /**
   * Signing keys only: when the key starts signing (rotation). Until then it
   * is published in JWKS so verifiers already hold it when tokens use it.
   * Absent: in use from `created`.
   */
  activates?: number
  /** Retired: no longer published, signs nothing and verifies nothing. */
  expired?: number
}

export interface KeyPair {
  id: string
  alg: string
  public: KeyLike
  private: KeyLike
  created: Date
  activates?: Date
  expired?: Date
  jwk: JWK
}

/** A key's state at `now`: pending (published, not yet signing), live, or retired. */
export function keyState(
  key: { activates?: Date; expired?: Date },
  now = Date.now(),
): "pending" | "live" | "retired" {
  if (key.expired && key.expired.getTime() <= now) return "retired"
  if (key.activates && key.activates.getTime() > now) return "pending"
  return "live"
}

/**
 * The key that signs at `now`: the newest live key. Keys are created live or
 * pending, so one is live unless every key is pending (a store edited by
 * hand); then the oldest pending key signs rather than nothing.
 */
export function activeSigningKey(keys: KeyPair[], now = Date.now()): KeyPair {
  const live = keys
    .filter((k) => keyState(k, now) === "live")
    .sort((a, b) => b.created.getTime() - a.created.getTime())
  if (live[0]) return live[0]
  const pending = keys
    .filter((k) => keyState(k, now) === "pending")
    .sort((a, b) => a.activates!.getTime() - b.activates!.getTime())
  return pending[0] ?? keys[0]
}

/**
 * Keys a token of this issuer may be signed with: every key that is not
 * retired. Rotation overlap: tokens of the previous key verify until it is
 * retired; pending keys are listed so a verifier that sees one early agrees.
 */
export function verificationKeys(keys: KeyPair[], now = Date.now()) {
  return keys.filter((k) => keyState(k, now) !== "retired")
}

/**
 * Deserialize a stored key pair into a KeyPair object
 */
async function deserializeKeyPair(
  value: SerializedKeyPair,
  alg: string,
  use?: string,
): Promise<KeyPair> {
  const publicKey = await importSPKI(value.publicKey, value.alg, {
    extractable: true,
  })
  const privateKey = await importPKCS8(value.privateKey, value.alg)
  const jwk = await exportJWK(publicKey)
  jwk.kid = value.id
  if (use) jwk.use = use
  return {
    id: value.id,
    alg,
    created: new Date(value.created),
    activates: value.activates ? new Date(value.activates) : undefined,
    expired: value.expired ? new Date(value.expired) : undefined,
    public: publicKey,
    private: privateKey,
    jwk,
  }
}

/**
 * Imported key sets cached in module scope per `StorageAdapter.scope` (OA-6):
 * the issuer is often built per request, and loading keys cost a storage
 * read (and a KV list for legacy keys) plus PKCS8/SPKI imports every time.
 * Keys only change when a new one is created, which every process sees
 * within this TTL; the old key stays valid and published meanwhile.
 *
 * Only loaded key sets are shared, never a load in progress. In Cloudflare
 * Workers a load belongs to the request that started it: when that request
 * ends, the load never settles (or rejects for every other request awaiting
 * it) and handlers attached to it never run, so a cached promise would fail
 * every sign-in until its TTL. A request with no usable keys loads its own.
 */
const KEY_CACHE_TTL_MS = 5 * 60 * 1000
/**
 * For this long past the TTL, requests keep the cached keys while one of them
 * reloads. After it that request counts as ended and each loads for itself.
 */
const KEY_REFRESH_GRACE_MS = 10 * 1000
interface CachedKeys {
  /** When the load of these keys started: they are at least this recent. */
  at: number
  keys: KeyPair[]
  refreshing?: boolean
}
const keyCache = new Map<string, CachedKeys>()
/** Raised by `clearKeyCache`: a load from before it is not cached after it. */
let keyCacheGeneration = 0

async function cached(
  storage: StorageAdapter,
  kind: string,
  load: () => Promise<KeyPair[]>,
): Promise<KeyPair[]> {
  if (!storage.scope) return load()
  const id = `${storage.scope}\u0000${kind}`
  const at = Date.now()
  const generation = keyCacheGeneration
  const hit = keyCache.get(id)
  if (hit) {
    const age = at - hit.at
    if (age < KEY_CACHE_TTL_MS) return hit.keys
    if (hit.refreshing && age < KEY_CACHE_TTL_MS + KEY_REFRESH_GRACE_MS)
      return hit.keys
    hit.refreshing = true
  }
  try {
    const keys = await load()
    const current = keyCache.get(id)
    if (generation === keyCacheGeneration && !(current && current.at > at))
      keyCache.set(id, { at, keys })
    return keys
  } catch (err) {
    if (hit) hit.refreshing = false
    throw err
  }
}

/** Drop cached key sets (tests, or after creating keys out of band). */
export function clearKeyCache() {
  keyCacheGeneration++
  keyCache.clear()
}

const LEGACY_SIGNING_INDEX = ["keys:legacy_signing"]

/**
 * RS512 keys of the original openauth (`oauth:key/*`), verify-only.
 * Listed once and kept in the atomic store, instead of a KV list per request.
 * @deprecated use `signingKeys` instead
 */
export async function legacySigningKeys(
  storage: StorageAdapter,
): Promise<KeyPair[]> {
  return cached(storage, "legacy_signing", async () => {
    const atomic = Storage.atomic(storage)
    let index = (await atomic.get(LEGACY_SIGNING_INDEX)) as KeyIndex | undefined
    if (!index) {
      const keys = [] as SerializedKeyPair[]
      for await (const [, value] of Storage.scan<SerializedKeyPair>(storage, [
        "oauth:key",
      ]))
        keys.push(value)
      index = { keys }
      // Only adopted when the atomic store is real (else list every time)
      if (Storage.isAtomic(storage))
        await atomic.add(LEGACY_SIGNING_INDEX, index)
    }
    const alg = "RS512"
    const results = [] as KeyPair[]
    for (const value of index.keys) {
      const publicKey = await importSPKI(value.publicKey, alg, {
        extractable: true,
      })
      const privateKey = await importPKCS8(value.privateKey, alg)
      const jwk = await exportJWK(publicKey)
      jwk.kid = value.id
      results.push({
        id: value.id,
        alg,
        created: new Date(value.created),
        public: publicKey,
        private: privateKey,
        expired: new Date(1735858114000),
        jwk,
      })
    }
    return results
  })
}

export async function signingKeys(storage: StorageAdapter): Promise<KeyPair[]> {
  return cached(storage, "signing", () =>
    locked(storage, "signing", () =>
      loadOrCreate(storage, "signing", signingAlg, "sig"),
    ),
  )
}

export async function encryptionKeys(
  storage: StorageAdapter,
): Promise<KeyPair[]> {
  return cached(storage, "encryption", () =>
    locked(storage, "encryption", () =>
      loadOrCreate(storage, "encryption", encryptionAlg),
    ),
  )
}

/** How long to wait for another caller's load before loading instead of it. */
const LOCK_WAIT_MS = 2000

/**
 * One load at a time per storage adapter and kind, for stores without atomic
 * operations: there, nothing else stops two callers from both creating the
 * first key. Atomic stores decide that themselves (`loadOrCreate`), so their
 * callers never wait on each other. A load that failed or takes too long (its
 * request may have ended) is replaced by the first caller to notice.
 */
async function locked(
  storage: StorageAdapter,
  kind: string,
  load: () => Promise<KeyPair[]>,
): Promise<KeyPair[]> {
  if (Storage.isAtomic(storage)) return load()
  let locks = keyGenerationLocks.get(storage)
  if (!locks) {
    locks = new Map()
    keyGenerationLocks.set(storage, locks)
  }
  for (;;) {
    const running = locks.get(kind)
    if (!running) break
    const keys = await settled(running, LOCK_WAIT_MS)
    if (keys) return keys
    if (locks.get(kind) === running) locks.delete(kind)
  }
  const promise = load()
  locks.set(kind, promise)
  try {
    return await promise
  } finally {
    if (locks.get(kind) === promise) locks.delete(kind)
  }
}

/** The value of `promise`, or undefined when it fails or takes over `ms`. */
async function settled<T>(
  promise: Promise<T>,
  ms: number,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms)
      }),
    ])
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/** Keys an older version stored in the plain store. */
async function legacyKeys(
  storage: StorageAdapter,
  kind: keyof typeof LEGACY_PREFIX,
): Promise<SerializedKeyPair[]> {
  const found = new Map<string, SerializedKeyPair>()
  const primary = await Storage.get<SerializedKeyPair>(storage, [
    ...LEGACY_PREFIX[kind],
    "primary",
  ])
  if (primary) found.set(primary.id, primary)
  for await (const [, value] of Storage.scan<SerializedKeyPair>(storage, [
    ...LEGACY_PREFIX[kind],
  ]))
    if (value?.id) found.set(value.id, value)
  return [...found.values()]
}

async function deserializeAll(
  keys: SerializedKeyPair[],
  alg: string,
  use?: string,
): Promise<KeyPair[]> {
  const out = [] as KeyPair[]
  for (const value of keys) {
    // Retired by rotation: key material dropped, nothing to load
    if (value.expired && !value.privateKey) continue
    try {
      out.push(await deserializeKeyPair(value, alg, use))
    } catch (err) {
      console.error(`[openauth:keys] Failed to load key ${value.id}:`, err)
    }
  }
  // Newest non-expired first: that is the key in use
  return out.sort(
    (a, b) =>
      Number(!!a.expired) - Number(!!b.expired) ||
      b.created.getTime() - a.created.getTime(),
  )
}

async function loadOrCreate(
  storage: StorageAdapter,
  kind: keyof typeof INDEX,
  alg: string,
  use?: string,
): Promise<KeyPair[]> {
  const atomic = Storage.atomic(storage)
  const indexKey = [...INDEX[kind]]
  for (let attempt = 0; attempt < 5; attempt++) {
    const index = (await atomic.get(indexKey)) as KeyIndex | undefined
    if (!index) {
      const legacy = await legacyKeys(storage, kind)
      if (legacy.length) {
        // Adopt existing keys (same ids); whoever adds first wins, all agree
        await atomic.add(indexKey, { keys: legacy } satisfies KeyIndex)
        continue
      }
    }
    const keys = index?.keys ?? []
    if (keys.some((k) => !k.expired)) {
      const loaded = await deserializeAll(keys, alg, use)
      if (loaded.some((k) => !k.expired)) return loaded
    }

    // No usable key: create one with a unique kid and add it atomically
    const pair = await generateKeyPair(alg, { extractable: true })
    const fresh: SerializedKeyPair = {
      id: crypto.randomUUID(),
      publicKey: await exportSPKI(pair.publicKey),
      privateKey: await exportPKCS8(pair.privateKey),
      created: Date.now(),
      alg,
    }
    const next: KeyIndex = { keys: [fresh, ...keys] }
    const won = index
      ? await atomic.replace(indexKey, index, next)
      : await atomic.add(indexKey, next)
    if (won) {
      await Storage.set(storage, [...LEGACY_PREFIX[kind], fresh.id], fresh)
      return deserializeAll(next.keys, alg, use)
    }
    // Another process created a key first: use theirs
  }
  throw new Error(`[openauth:keys] Could not load or create ${kind} keys`)
}

/** A signing key as the rotation tooling sees it (no key material). */
export interface SigningKeyInfo {
  id: string
  alg: string
  created: number
  activates?: number
  expired?: number
}

const info = (k: SerializedKeyPair): SigningKeyInfo => ({
  id: k.id,
  alg: k.alg,
  created: k.created,
  ...(k.activates ? { activates: k.activates } : {}),
  ...(k.expired ? { expired: k.expired } : {}),
})

/** Every signing key in the index, newest first (no key material). */
export async function listSigningKeys(
  storage: StorageAdapter,
): Promise<SigningKeyInfo[]> {
  // Creates or adopts the first key when the index is still empty
  await signingKeys(storage)
  const index = (await Storage.atomic(storage).get([...INDEX.signing])) as
    KeyIndex | undefined
  return (index?.keys ?? []).map(info).sort((a, b) => b.created - a.created)
}

/** Apply `change` to the signing key index with compare-and-set (retried). */
async function updateSigningIndex<T>(
  storage: StorageAdapter,
  change: (index: KeyIndex) => { next: KeyIndex; result: T } | null,
): Promise<T | null> {
  await signingKeys(storage)
  const atomic = Storage.atomic(storage)
  const indexKey = [...INDEX.signing]
  for (let attempt = 0; attempt < 5; attempt++) {
    const index = (await atomic.get(indexKey)) as KeyIndex | undefined
    if (!index) throw new Error("[openauth:keys] No signing key index")
    const out = change(index)
    if (!out) return null
    if (await atomic.replace(indexKey, index, out.next)) {
      clearKeyCache()
      return out.result
    }
  }
  throw new Error("[openauth:keys] The signing key index kept changing")
}

/**
 * Rotation step 1: add a signing key that starts signing at `activates`.
 * It is published in JWKS from now on, so every verifier's cache holds it
 * before the first token uses it. Returns null when a pending key already
 * exists (one rotation at a time).
 */
export async function addPendingSigningKey(
  storage: StorageAdapter,
  activates: number,
): Promise<SigningKeyInfo | null> {
  const pair = await generateKeyPair(signingAlg, { extractable: true })
  const fresh: SerializedKeyPair = {
    id: crypto.randomUUID(),
    publicKey: await exportSPKI(pair.publicKey),
    privateKey: await exportPKCS8(pair.privateKey),
    created: Date.now(),
    alg: signingAlg,
    activates,
  }
  const added = await updateSigningIndex(storage, (index) => {
    const now = Date.now()
    if (index.keys.some((k) => !k.expired && k.activates && k.activates > now))
      return null
    return { next: { keys: [fresh, ...index.keys] }, result: info(fresh) }
  })
  if (added)
    await Storage.set(storage, [...LEGACY_PREFIX.signing, fresh.id], fresh)
  return added
}

/**
 * Rotation step 3: retire a signing key that is no longer the one signing.
 * It leaves JWKS and its tokens stop verifying, so call it only once every
 * token it signed has expired. Its private key is dropped from the index
 * and from the plain store. Returns false when the key is unknown, already
 * retired, or still the active key (never retire the key in use).
 */
export async function retireSigningKey(
  storage: StorageAdapter,
  kid: string,
  at = Date.now(),
): Promise<boolean> {
  const done = await updateSigningIndex(storage, (index) => {
    const target = index.keys.find((k) => k.id === kid)
    if (!target || target.expired) return null
    const now = Date.now()
    const live = index.keys
      .filter((k) => !k.expired && !(k.activates && k.activates > now))
      .sort((a, b) => b.created - a.created)
    if (live[0]?.id === kid || !live.some((k) => k.id !== kid)) return null
    return {
      next: {
        keys: index.keys.map((k) =>
          k.id === kid ? { ...k, privateKey: "", expired: at } : k,
        ),
      },
      result: true,
    }
  })
  if (!done) return false
  await Storage.remove(storage, [...LEGACY_PREFIX.signing, kid])
  const primary = await Storage.get<SerializedKeyPair>(storage, [
    ...LEGACY_PREFIX.signing,
    "primary",
  ])
  if (primary?.id === kid)
    await Storage.remove(storage, [...LEGACY_PREFIX.signing, "primary"])
  return true
}

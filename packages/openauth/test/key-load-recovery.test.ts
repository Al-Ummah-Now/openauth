/**
 * A key load that fails or never settles affects only its own request.
 *
 * On Cloudflare Workers a load belongs to the request that started it. When
 * that request ends, the load never settles (or rejects for everyone else
 * waiting on it), and handlers attached to it never run. So other requests
 * must neither wait on it nor find it in a cache.
 */
import {
  afterAll,
  afterEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test"
import { issuer } from "../src/issuer.js"
import {
  addPendingSigningKey,
  clearKeyCache,
  encryptionKeys,
  legacySigningKeys,
  signingKeys,
} from "../src/keys.js"
import type { StorageAdapter } from "../src/storage/storage.js"
import { createSubjects } from "../src/subject.js"
import { EventualKV, SharedAtomicStore } from "./support/consistency-fakes.js"

const MINUTE = 60 * 1000
const consoleSpy = spyOn(console, "error").mockImplementation(() => {})
afterAll(() => consoleSpy.mockRestore())
afterEach(() => {
  setSystemTime()
  clearKeyCache()
})

const within = <T>(p: Promise<T>, ms = 1500) =>
  Promise.race([
    p,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`still waiting after ${ms} ms`)), ms),
    ),
  ])
const never = () => new Promise<never>(() => {})
const fail = () => Promise.reject(new Error("storage unavailable"))

/** Requests over one store. `read` replaces a request's key index reads. */
function store(scope: string | undefined = "recovery") {
  const kv = new EventualKV()
  const d1 = new SharedAtomicStore()
  const counts = { reads: 0 }
  const request = (read?: () => Promise<any>): StorageAdapter => {
    const base = kv.pop(d1.adapter())
    return {
      ...base,
      ...(scope ? { scope } : {}),
      atomic: {
        ...base.atomic!,
        get(key) {
          if (key[0].startsWith("keys:")) {
            counts.reads++
            if (read) return read()
          }
          return base.atomic!.get(key)
        },
      },
    }
  }
  return { counts, request }
}

const loaders = { encryptionKeys, signingKeys, legacySigningKeys }

for (const [name, load] of Object.entries(loaders))
  describe(name, () => {
    test("a failed load is retried by the next request", async () => {
      const { request } = store()
      await expect(load(request(fail))).rejects.toThrow("storage unavailable")
      expect(await load(request())).toBeArray()
    })

    test("a load that never settles does not block other requests", async () => {
      const { request, counts } = store()
      void load(request(never))
      await within(load(request()))
      const { reads } = counts
      await within(load(request()))
      expect(counts.reads).toBe(reads) // and the good load is cached
    })

    test("a request does not fail with another request's load", async () => {
      const { request } = store()
      let reject!: (e: Error) => void
      const a = load(request(() => new Promise((_, r) => (reject = r))))
      const b = load(request())
      reject(new Error("the request that started this load has ended"))
      await expect(a).rejects.toThrow("has ended")
      await within(b)
    })

    test("a refresh that never settles does not block other requests", async () => {
      const t0 = Date.now()
      const { request, counts } = store()
      const keys = await load(request())
      setSystemTime(new Date(t0 + 5 * MINUTE + 1000))
      void load(request(never))
      const { reads } = counts
      // Just expired and being refreshed: no read per concurrent request
      expect(await within(load(request()))).toBe(keys)
      expect(counts.reads).toBe(reads)
      // The refresh is taken for dead: the next request loads the keys
      setSystemTime(new Date(t0 + 6 * MINUTE))
      expect(await within(load(request()))).not.toBe(keys)
      expect(counts.reads).toBe(reads + 1)
    })

    test("a failed refresh is retried by the next request", async () => {
      const { request, counts } = store()
      const keys = await load(request())
      setSystemTime(new Date(Date.now() + 5 * MINUTE + 1000))
      await expect(load(request(fail))).rejects.toThrow("storage unavailable")
      const { reads } = counts
      expect(await load(request())).not.toBe(keys)
      expect(counts.reads).toBe(reads + 1)
    })
  })

test("keys long past their time are never served, even during a refresh", async () => {
  const { request } = store()
  const keys = await signingKeys(request())
  setSystemTime(new Date(Date.now() + 60 * MINUTE))
  void signingKeys(request(never))
  expect(await within(signingKeys(request()))).not.toBe(keys)
})

test("a load that began before a rotation is not cached after it", async () => {
  const { request } = store()
  const before = await signingKeys(request())
  clearKeyCache()
  // Reads the index, then is slow to return it
  let release!: () => void
  const held = new Promise<void>((r) => (release = r))
  const plain = request()
  const slow: StorageAdapter = {
    ...plain,
    atomic: {
      ...plain.atomic!,
      async get(key) {
        const value = await plain.atomic!.get(key)
        await held
        return value
      },
    },
  }
  const old = signingKeys(slow)
  await new Promise((r) => setTimeout(r, 20))
  const added = await addPendingSigningKey(request(), Date.now() + MINUTE)
  release()
  expect((await old).map((k) => k.id)).toEqual(before.map((k) => k.id))
  expect((await signingKeys(request())).map((k) => k.id)).toContain(added!.id)
})

test("without an atomic store, a stuck load is given up on", async () => {
  const kv = new EventualKV()
  const storage = kv.pop()
  const get = storage.get
  storage.get = never
  void encryptionKeys(storage)
  storage.get = get
  const [a, b] = await within(
    Promise.all([encryptionKeys(storage), encryptionKeys(storage)]),
    4500,
  )
  expect(a[0].id).toBe(b[0].id) // still one creation at a time
})

describe("sign-in", () => {
  const app = (
    storage: StorageAdapter,
    onFlowError?: (error: unknown, req: Request) => void,
  ) =>
    issuer({
      storage,
      onFlowError,
      subjects: createSubjects({}),
      allow: async () => true,
      success: async () => new Response(),
      providers: {
        dummy: {
          type: "dummy",
          init(route: any) {
            route.get("/authorize", (c: any) => c.text("sign in"))
          },
        },
      },
    } as any)
  const authorize = async (auth: ReturnType<typeof app>) => {
    const res = await auth.request(
      "https://auth.example.com/authorize?client_id=c&response_type=code&state=s&redirect_uri=https://app.example.com/callback",
    )
    return res.headers.get("location")!
  }

  test("an issuer kept across requests recovers from a failed load", async () => {
    const { request, counts } = store()
    let healthy = false
    const good = request()
    const auth = app({
      ...good,
      atomic: {
        ...good.atomic!,
        get: (key) => (healthy ? good.atomic!.get(key) : fail()),
      },
    })
    expect(await authorize(auth)).toContain("error=server_error")
    healthy = true
    expect(await authorize(auth)).toStartWith("/dummy/authorize")
    const { reads } = counts
    expect(await authorize(auth)).toStartWith("/dummy/authorize")
    expect(counts.reads).toBe(reads)
  })

  test("the host is told why a sign-in failed, the app is not", async () => {
    const seen: unknown[] = []
    const { request } = store()
    const location = await authorize(
      app(request(fail), (error, req) => {
        seen.push((error as Error).message, new URL(req.url).pathname)
        throw new Error("a failing hook changes nothing")
      }),
    )
    expect(seen).toEqual(["storage unavailable", "/authorize"])
    expect(location).toContain("error=server_error")
    expect(location).not.toContain("unavailable")
  })

  test("a sign-in works while another request's key load is stuck", async () => {
    const { request } = store()
    void authorize(app(request(never)))
    await new Promise((r) => setTimeout(r, 20))
    expect(await within(authorize(app(request())))).toStartWith(
      "/dummy/authorize",
    )
  })

  test("an issuer without a storage scope still reads its key once", async () => {
    const { request, counts } = store("")
    const auth = app(request())
    await authorize(auth)
    const { reads } = counts
    for (let i = 0; i < 5; i++) await authorize(auth)
    expect(counts.reads).toBe(reads)
  })
})

/**
 * The Cloudflare KV adapter and KV's limit of one write per second to the
 * same key (https://developers.cloudflare.com/kv/platform/limits/): a second
 * put within that second is refused with "429 Too Many Requests".
 *
 * A sign-in writes the flow record at /authorize and again when it completes
 * (finishFlow marks it completed). A fast sign-in (a script, a password
 * manager that submits on its own) completes within a second, the second put
 * was refused, and the issuer sent the browser back to the app with
 * error=server_error although the authorization code was already issued
 * (AlUmmahNow stage seed, 2026-12-15 15:29 UTC).
 */
import { beforeEach, describe, expect, test } from "bun:test"
import { object, string } from "valibot"
import type { KVNamespace } from "@cloudflare/workers-types"
import { issuer } from "../src/issuer.js"
import { createSubjects } from "../src/subject.js"
import { CloudflareStorage } from "../src/storage/cloudflare.js"
import { Storage, type StorageAdapter } from "../src/storage/storage.js"
import { PasswordProvider, ScryptHasher } from "../src/provider/password.js"
import { PasswordUI } from "../src/ui/password.js"
import { FLOW_PARAM } from "../src/flow.js"

/** An in-memory KV namespace that refuses a second write to a key within a second, as KV does. */
class SameKeyLimitedKV {
  values = new Map<string, string>()
  lastWrite = new Map<string, number>()
  puts = 0
  refused = 0
  /** When set, every put fails with this error (a persistent failure). */
  failWith: Error | undefined

  async get(key: string, type?: "json") {
    const raw = this.values.get(key)
    if (raw === undefined) return null
    return type === "json" ? JSON.parse(raw) : raw
  }
  async put(key: string, value: string) {
    this.puts++
    if (this.failWith) throw this.failWith
    const now = Date.now()
    const last = this.lastWrite.get(key)
    if (last !== undefined && now - last < 1000) {
      this.refused++
      throw new Error("KV PUT failed: 429 Too Many Requests")
    }
    this.lastWrite.set(key, now)
    this.values.set(key, value)
  }
  async delete(key: string) {
    this.values.delete(key)
  }
  async list({ prefix }: { prefix: string }) {
    const keys = [...this.values.keys()]
      .filter((k) => k.startsWith(prefix))
      .map((name) => ({ name }))
    return { keys, list_complete: true, cursor: undefined }
  }
}

let kv: SameKeyLimitedKV
let storage: StorageAdapter

beforeEach(() => {
  kv = new SameKeyLimitedKV()
  storage = CloudflareStorage({ namespace: kv as unknown as KVNamespace })
})

describe("CloudflareStorage: one write per second to the same key", () => {
  test("a second write within the second waits out the window and lands", async () => {
    const started = Date.now()
    await Storage.set(storage, ["flow", "f1"], { step: 1 }, 600)
    await Storage.set(storage, ["flow", "f1"], { step: 2 }, 600)
    expect(await Storage.get(storage, ["flow", "f1"])).toEqual({ step: 2 })
    expect(kv.refused).toBe(1)
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000)
  })

  test("writes to different keys are not delayed", async () => {
    const started = Date.now()
    await Storage.set(storage, ["flow", "a"], { v: 1 }, 600)
    await Storage.set(storage, ["flow", "b"], { v: 1 }, 600)
    expect(kv.refused).toBe(0)
    expect(Date.now() - started).toBeLessThan(500)
  })

  test("a persistent failure still fails, after one retry", async () => {
    kv.failWith = new Error("KV PUT failed: 500 Internal Server Error")
    await expect(
      Storage.set(storage, ["flow", "f2"], { v: 1 }, 600),
    ).rejects.toThrow("500 Internal Server Error")
    expect(kv.puts).toBe(2)
  })
})

describe("issuer on KV: a sign-in that completes within a second of /authorize", () => {
  const subjects = createSubjects({ user: object({ email: string() }) })
  const ISSUER = "https://auth.example.com"
  const APP = "https://app.example.com/cb"
  const EMAIL = "fast@example.com"
  const PASSWORD = "correct horse"

  test("gets its authorization code, not error=server_error", async () => {
    await Storage.set(
      storage,
      ["email", EMAIL, "password"],
      await ScryptHasher().hash(PASSWORD),
    )
    const app = issuer({
      storage,
      subjects,
      allow: async () => true,
      providers: {
        password: PasswordProvider(PasswordUI({ sendCode: async () => {} })),
      },
      success: async (ctx, value) =>
        ctx.subject("user", { email: value.email }),
    })
    const jar = new Map<string, string>()
    const send = async (path: string, init: RequestInit = {}) => {
      const res = await app.request(new URL(path, ISSUER).toString(), {
        ...init,
        headers: {
          host: "auth.example.com",
          cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
          ...(init.headers as Record<string, string>),
        },
      })
      for (const c of res.headers.getSetCookie()) {
        const [pair] = c.split(";")
        const i = pair.indexOf("=")
        jar.set(pair.slice(0, i), pair.slice(i + 1))
      }
      return res
    }

    const authorize = await send(
      `/authorize?client_id=app&response_type=code&provider=password&state=s1&redirect_uri=${encodeURIComponent(APP)}`,
    )
    expect(authorize.status).toBe(302)
    const loginPage = authorize.headers.get("location")!
    expect(loginPage).toContain(`${FLOW_PARAM}=`)

    // Submitted at once: the flow record was written less than a second ago
    const done = await send(loginPage, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        email: EMAIL,
        password: PASSWORD,
      }).toString(),
    })
    expect(done.status).toBe(302)
    const back = new URL(done.headers.get("location")!)
    expect(back.origin + back.pathname).toBe(APP)
    expect(back.searchParams.get("error")).toBeNull()
    expect(back.searchParams.get("code")).toBeTruthy()
    expect(back.searchParams.get("state")).toBe("s1")
  })
})

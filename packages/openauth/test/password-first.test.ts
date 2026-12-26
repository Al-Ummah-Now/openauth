/**
 * The change password screen for an email without a password: with `allowFirstPassword`
 * the confirmed code saves its first password; without it nothing is saved. A confirmed
 * code is good for one new password, for 15 minutes.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { object, string } from "valibot"
import { issuer } from "../src/issuer.js"
import { createSubjects } from "../src/subject.js"
import { MemoryStorage } from "../src/storage/memory.js"
import { PasswordProvider, ScryptHasher } from "../src/provider/password.js"
import { PasswordUI } from "../src/ui/password.js"
import { Storage } from "../src/storage/storage.js"

const ROOT = "https://auth.example.com"
const EMAIL = "maryam@example.com"
const NEW = {
  action: "update",
  password: "New-pass-123",
  repeat: "New-pass-123",
}
const subjects = createSubjects({ user: object({ email: string() }) })

function setup(allowFirstPassword?: (email: string) => boolean) {
  const storage = MemoryStorage()
  const changed: string[] = []
  let code = ""
  const auth = issuer({
    storage,
    subjects,
    allow: async () => true,
    providers: {
      password: PasswordProvider({
        ...PasswordUI({
          sendCode: async (_email, sent) => {
            code = sent
          },
        }),
        allowFirstPassword,
        onPasswordChanged: async (email) => {
          changed.push(email)
        },
      }),
    },
    success: async (ctx, value) => ctx.subject("user", { email: value.email }),
  })
  const jar = new Map<string, string>()
  let path = "/password/change"
  async function request(
    url: string,
    fields?: Record<string, string>,
    cookies = jar,
  ) {
    const res = await auth.request(ROOT + url, {
      method: fields ? "POST" : "GET",
      headers: {
        cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
        ...(fields
          ? { "content-type": "application/x-www-form-urlencoded" }
          : {}),
      },
      ...(fields ? { body: new URLSearchParams(fields).toString() } : {}),
    })
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";")
      cookies.set(
        pair.slice(0, pair.indexOf("=")),
        pair.slice(pair.indexOf("=") + 1),
      )
    }
    return res
  }
  return {
    storage,
    changed,
    jar,
    post: (fields: Record<string, string>, cookies?: Map<string, string>) =>
      request(path, fields, cookies),
    stored: () => Storage.get<any>(storage, ["email", EMAIL, "password"]),
    /** Opens the screen in a sign-in and confirms the emailed code. */
    async confirm() {
      const start = await request(
        `/authorize?client_id=c&response_type=code&provider=password&redirect_uri=${encodeURIComponent("https://app.example.com/cb")}`,
      )
      path += new URL(start.headers.get("location")!, ROOT).search
      await request(path)
      await request(path, { action: "code", email: EMAIL })
      const res = await request(path, { action: "verify", code })
      expect(await res.text()).toContain('name="repeat"')
    },
  }
}

afterEach(() => {
  setSystemTime()
})

describe("a first password from the change password screen", () => {
  test("allowed: it is saved, once, and works", async () => {
    const asked: string[] = []
    const s = setup((email) => asked.push(email) > 0)
    await s.confirm()
    const res = await s.post(NEW)
    expect(res.status).toBe(302)
    expect(res.headers.get("location")).toStartWith(
      `${ROOT}/password/authorize`,
    )
    expect(asked).toEqual([EMAIL])
    expect(s.changed).toEqual([EMAIL])
    expect(await ScryptHasher().verify(NEW.password, await s.stored())).toBe(
      true,
    )
  })

  test("the usual checks still apply", async () => {
    const s = setup(() => true)
    await s.confirm()
    const res = await s.post({ ...NEW, repeat: "Other-pass-123" })
    expect(res.status).toBe(400)
    expect(await s.stored()).toBeUndefined()
    expect((await s.post(NEW)).status).toBe(302)
    expect(await s.stored()).toBeDefined()
  })

  for (const [name, hook] of [
    ["not allowed", () => false],
    ["without the hook", undefined],
  ] as const)
    test(`${name}: nothing is saved`, async () => {
      const s = setup(hook)
      await s.confirm()
      expect((await s.post(NEW)).status).toBe(302)
      expect(await s.stored()).toBeUndefined()
      expect(s.changed).toEqual([])
    })

  test("an email with a password is changed without asking", async () => {
    const s = setup(() => {
      throw new Error("not asked")
    })
    await Storage.set(
      s.storage,
      ["email", EMAIL, "password"],
      await ScryptHasher().hash("Old-pass-123"),
    )
    await s.confirm()
    expect((await s.post(NEW)).status).toBe(302)
    expect(await ScryptHasher().verify(NEW.password, await s.stored())).toBe(
      true,
    )
  })
})

describe("a confirmed code", () => {
  test("is good for 15 minutes, then a new code is needed", async () => {
    const s = setup(() => true)
    await s.confirm()
    const early = new Map(s.jar)
    setSystemTime(new Date(Date.now() + 15 * 60 * 1000 + 1000))
    const late = await s.post(NEW)
    expect(late.status).toBe(400)
    expect(await late.text()).toContain('name="email"')
    expect((await s.post(NEW, early)).status).not.toBe(302)
    expect(await s.stored()).toBeUndefined()
  })

  test("sets one new password: the same step sent again changes nothing", async () => {
    const s = setup(() => true)
    await s.confirm()
    const before = new Map(s.jar)
    await s.post(NEW)
    const saved = await s.stored()
    const again = await s.post(
      { action: "update", password: "Other-pass-9", repeat: "Other-pass-9" },
      before,
    )
    expect(again.status).toBe(200)
    expect(await s.stored()).toEqual(saved)
    expect(s.changed).toEqual([EMAIL])
  })
})

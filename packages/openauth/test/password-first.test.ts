/**
 * The change password screen: `allowPasswordChange` decides who gets the new password (without it,
 * only an email that has one). A confirmed code is good for one new password, for 15 minutes, and
 * only until the password changes.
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

type Allow = (email: string, info: { first: boolean }) => boolean
function setup(allowPasswordChange?: Allow, storage = MemoryStorage()) {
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
        allowPasswordChange,
        onPasswordChanged: async (email) => {
          changed.push(email)
        },
      }),
    },
    success: async (ctx, value) => ctx.subject("user", { email: value.email }),
  })
  let jar = new Map<string, string>()
  const firstPath = "/password/change"
  let path = firstPath
  async function request(
    url: string,
    fields?: Record<string, string>,
    cookies: Map<string, string> = jar,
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
    copy: () => ({ path, jar: new Map(jar) }),
    code: () => code,
    request,
    /** Another browser. */
    fresh() {
      jar = new Map()
      path = firstPath
    },
    post: (
      fields: Record<string, string>,
      at?: { path: string; jar: Map<string, string> },
    ) => request(at?.path ?? path, fields, at?.jar ?? jar),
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
    const s = setup((email, { first }) => first && asked.push(email) > 0)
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

  for (const [name, hook, saved] of [
    ["without the hook it is changed", undefined, true],
    [
      "allowed: it is changed",
      (_: string, i: { first: boolean }) => !i.first,
      true,
    ],
    ["not allowed: it stays", () => false, false],
  ] as const)
    test(`an email with a password, ${name}`, async () => {
      const s = setup(hook)
      await Storage.set(
        s.storage,
        ["email", EMAIL, "password"],
        await ScryptHasher().hash("Old-pass-123"),
      )
      await s.confirm()
      expect((await s.post(NEW)).status).toBe(302)
      expect(await ScryptHasher().verify(NEW.password, await s.stored())).toBe(
        saved,
      )
    })
})

describe("a confirmed code", () => {
  test("is good for 15 minutes, then a new code is needed", async () => {
    const s = setup(() => true)
    await s.confirm()
    const early = s.copy()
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
    const before = s.copy()
    await s.post(NEW)
    const saved = await s.stored()
    const again = await s.post(
      { action: "update", password: "Other-pass-9", repeat: "Other-pass-9" },
      before,
    )
    expect(again.status).toBe(302)
    expect(await s.stored()).toEqual(saved)
    expect(s.changed).toEqual([EMAIL])
    // The same with the state the browser has now
    expect(
      (await s.post({ ...NEW, password: "a-1", repeat: "a-1" })).status,
    ).toBe(302)
    expect(await s.stored()).toEqual(saved)
  })

  test("sets one new password when the step is sent several times at once", async () => {
    const s = setup(() => true)
    await s.confirm()
    const passwords = [
      "One-pass-1",
      "Two-pass-2",
      "Three-pass-3",
      "Four-pass-4",
    ]
    const results = await Promise.all(
      passwords.map((password) =>
        s.post({ action: "update", password, repeat: password }, s.copy()),
      ),
    )
    expect(results.map((r) => r.status)).toEqual([302, 302, 302, 302])
    expect(s.changed).toEqual([EMAIL])
    const saved = await s.stored()
    const works = await Promise.all(
      passwords.map((p) => ScryptHasher().verify(p, saved)),
    )
    expect(works.filter(Boolean)).toHaveLength(1)
  })

  test("two confirmations at once: one is used, the other is older than the change", async () => {
    const s = setup(() => true)
    await s.confirm()
    const first = s.copy()
    s.fresh()
    await s.confirm()
    const second = s.copy()
    const answers = await Promise.all([s.post(NEW, first), s.post(NEW, second)])
    expect(answers.map((r) => r.status).sort()).toEqual([302, 400])
    expect(s.changed).toEqual([EMAIL])
  })

  test("not used before the password changed: a new code is needed, then it works", async () => {
    const s = setup(() => true)
    await s.confirm()
    const early = s.copy()
    s.fresh()
    await s.confirm()
    await s.post(NEW)
    const saved = await s.stored()
    const late = await s.post(
      { action: "update", password: "Other-pass-9", repeat: "Other-pass-9" },
      early,
    )
    expect(late.status).toBe(400)
    expect(await late.text()).toContain('name="email"')
    expect(await s.stored()).toEqual(saved)
    s.fresh()
    await s.confirm()
    const again = {
      action: "update",
      password: "Third-pass-9",
      repeat: "Third-pass-9",
    }
    expect((await s.post(again)).status).toBe(302)
    expect(await ScryptHasher().verify("Third-pass-9", await s.stored())).toBe(
      true,
    )
  })

  test("not used before a sign-up set the password", async () => {
    const s = setup(() => true)
    await s.confirm()
    const early = s.copy()
    s.fresh()
    const start = await s.request(
      `/authorize?client_id=c&response_type=code&provider=password&redirect_uri=${encodeURIComponent("https://app.example.com/cb")}`,
    )
    const path = `/password/register${new URL(start.headers.get("location")!, ROOT).search}`
    await s.request(path)
    await s.request(path, {
      action: "register",
      email: EMAIL,
      password: "Mine-pass-1",
      repeat: "Mine-pass-1",
    })
    await s.request(path, { action: "verify", code: s.code() })
    const saved = await s.stored()
    expect(saved).toBeDefined()
    expect((await s.post(NEW, early)).status).toBe(400)
    expect(await s.stored()).toEqual(saved)
  })

  test("a save that failed is not tried again with it", async () => {
    const storage = MemoryStorage()
    const s = setup(() => true, storage)
    await s.confirm()
    const early = s.copy()
    const set = storage.set
    storage.set = async (key, ...rest) => {
      if (key[2] === "password") throw new Error("down")
      return set(key, ...rest)
    }
    await s.post(NEW, s.copy())
    storage.set = set
    expect((await s.post(NEW, early)).status).toBe(400)
    expect(await s.stored()).toBeUndefined()
    expect(s.changed).toEqual([])
  }, 10_000)
})

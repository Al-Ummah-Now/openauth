/**
 * The change password screen: `allowPasswordChange` decides who gets the new password (without it,
 * only an email that has one). A confirmed code is good for one new password, for 15 minutes, and
 * only until the password changes.
 */
import {
  afterEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test"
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
type Check = (email: string, verify: () => Promise<boolean>) => Promise<boolean>
function setup(
  allowPasswordChange?: Allow,
  storage = MemoryStorage(),
  checkSavedPassword?: Check,
) {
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
        checkSavedPassword,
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
    const other = {
      action: "update",
      password: "Other-pass-9",
      repeat: "Other-pass-9",
    }
    // From an older copy of the page, and with the state the browser has now
    expect((await s.post(NEW, before)).status).toBe(302)
    expect((await s.post(NEW)).status).toBe(302)
    // Another password was not saved, so it does not say so
    const res = await s.post(other)
    expect(res.status).toBe(400)
    expect(await res.text()).toContain('name="email"')
    expect(await s.stored()).toEqual(saved)
    expect(s.changed).toEqual([EMAIL])
  })

  for (const [name, password] of [
    ["the one it saved", NEW.password],
    ["the newer one", "Newer-pass-9"],
  ] as const)
    test(`sent again after a later change, with ${name}: it does not say saved`, async () => {
      const s = setup(() => true)
      await s.confirm()
      await s.post(NEW)
      await Storage.set(
        s.storage,
        ["email", EMAIL, "password"],
        await ScryptHasher().hash("Newer-pass-9"),
      )
      const res = await s.post({ action: "update", password, repeat: password })
      expect(res.status).toBe(400)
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
    // Only the one whose password was saved says so
    expect(results.map((r) => r.status).sort()).toEqual([302, 400, 400, 400])
    expect(s.changed).toEqual([EMAIL])
    const saved = await s.stored()
    const works = await Promise.all(
      passwords.map((p) => ScryptHasher().verify(p, saved)),
    )
    expect(works).toEqual(results.map((r) => r.status === 302))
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
  })

  /** Holds back the save of the password until `finish`. */
  function slowSave(s: ReturnType<typeof setup>, writes = true) {
    const set = s.storage.set
    let finish = () => {}
    const held = new Promise<void>((resolve) => (finish = resolve))
    let started = () => {}
    const saving = new Promise<void>((resolve) => (started = resolve))
    s.storage.set = async (key, ...rest) => {
      if (key[2] !== "password") return set(key, ...rest)
      if (writes) await set(key, ...rest)
      started()
      await held
    }
    return { finish, saving }
  }

  test("sent twice while the save is slow: the second says saved too", async () => {
    const s = setup(() => true)
    await s.confirm()
    const { finish, saving } = slowSave(s)
    const first = s.post(NEW, s.copy())
    await saving
    const second = s.post(NEW, s.copy())
    await Bun.sleep(6000)
    finish()
    expect((await first).status).toBe(302)
    expect((await second).status).toBe(302)
    expect(s.changed).toEqual([EMAIL])
  }, 15_000)

  for (const [name, writes, status] of [
    ["the password is in use: saved", true, 302],
    ["it is not: a new code is needed", false, 400],
  ] as const)
    test(`sent twice and the first never ends; ${name}`, async () => {
      const s = setup(() => true)
      await s.confirm()
      const { finish, saving } = slowSave(s, writes)
      const first = s.post(NEW, s.copy())
      await saving
      const second = s.post(NEW, s.copy())
      await Bun.sleep(1500)
      setSystemTime(new Date(Date.now() + 60_000))
      expect((await second).status).toBe(status)
      // The app hears of a saved one from the second, and not again from the first
      expect(s.changed).toEqual(writes ? [EMAIL] : [])
      finish()
      await first
      expect(s.changed).toEqual([EMAIL])
    }, 15_000)

  test("saved, and the request stopped before the app heard of it: the next one tells it, once", async () => {
    const s = setup(() => true)
    await s.confirm()
    const { finish, saving } = slowSave(s)
    void s.post(NEW, s.copy())
    await saving
    const copies = [s.copy(), s.copy(), s.copy()]
    const other = { ...NEW, password: "Other-pass-9", repeat: "Other-pass-9" }
    const later = [NEW, NEW, other].map((fields, n) =>
      s.post(fields, copies[n]),
    )
    await Bun.sleep(1500)
    setSystemTime(new Date(Date.now() + 60_000))
    const answers = await Promise.all(later)
    expect(answers.map((r) => r.status)).toEqual([302, 302, 400])
    expect(s.changed).toEqual([EMAIL])
    finish()
  }, 15_000)

  test("a later change that fails starts while the save is slow: the app still hears of this one", async () => {
    const s = setup(() => true)
    await s.confirm()
    const first = s.copy()
    const set = s.storage.set
    const { finish, saving } = slowSave(s)
    const slow = s.post(NEW, first)
    await saving
    await Bun.sleep(5)
    s.fresh()
    await s.confirm()
    s.storage.set = async (key, ...rest) => {
      if (key[2] === "password") throw new Error("down")
      return set(key, ...rest)
    }
    const other = { ...NEW, password: "Other-pass-9", repeat: "Other-pass-9" }
    await s.post(other)
    expect(s.changed).toEqual([])
    finish()
    expect((await slow).status).toBe(302)
    expect(s.changed).toEqual([EMAIL])
    expect(await ScryptHasher().verify(NEW.password, await s.stored())).toBe(
      true,
    )
  })

  test("another change was written in between: it looks again and goes on", async () => {
    const s = setup(() => true)
    await s.confirm()
    const { add } = s.storage.atomic!
    let lost = 0
    s.storage.atomic!.add = async (key, ...rest) =>
      key[0] === "password:changed" && lost++ === 0 ? false : add(key, ...rest)
    expect((await s.post(NEW)).status).toBe(302)
    expect(lost).toBe(2)
    expect(await s.stored()).toBeDefined()
  })
})

describe("sent again after the save", () => {
  const guess = (n: number) => ({
    action: "update",
    password: `Guess-pass-${n}`,
    repeat: `Guess-pass-${n}`,
  })
  /** Counts wrong tries, at most `most`. */
  function counted(most: number) {
    let tries = 0
    let checked = 0
    const s = setup(
      () => true,
      MemoryStorage(),
      async (email, verify) => {
        expect(email).toBe(EMAIL)
        if (tries >= most) return false
        tries++
        checked++
        const right = await verify()
        if (right) tries--
        return right
      },
    )
    return { s, checked: () => checked }
  }

  test("many tries at once are counted, and no more are checked than allowed", async () => {
    const { s, checked } = counted(5)
    await s.confirm()
    expect((await s.post(NEW)).status).toBe(302)
    expect(checked()).toBe(0)
    // The right one does not use up a try
    for (let i = 0; i < 6; i++) expect((await s.post(NEW)).status).toBe(302)
    expect(checked()).toBe(6)
    const at = s.copy()
    const answers = await Promise.all(
      Array.from({ length: 30 }, (_, n) =>
        s.post(guess(n), { path: at.path, jar: new Map(at.jar) }),
      ),
    )
    expect(answers.map((r) => r.status)).not.toContain(302)
    expect(checked()).toBe(11)
    expect(s.changed).toEqual([EMAIL])
  }, 15_000)

  test("also when they are sent together with the save", async () => {
    const { s, checked } = counted(5)
    await s.confirm()
    const at = s.copy()
    const answers = await Promise.all(
      Array.from({ length: 20 }, (_, n) =>
        s.post(guess(n), { path: at.path, jar: new Map(at.jar) }),
      ),
    )
    expect(answers.filter((r) => r.status === 302)).toHaveLength(1)
    expect(checked()).toBe(5)
    expect(s.changed).toEqual([EMAIL])
  }, 15_000)

  test("it says saved for 15 minutes", async () => {
    const { s, checked } = counted(5)
    await s.confirm()
    await s.post(NEW)
    const after = s.copy()
    const again = () => ({ path: after.path, jar: new Map(after.jar) })
    const now = Date.now()
    setSystemTime(new Date(now + 14 * 60 * 1000))
    expect((await s.post(NEW, again())).status).toBe(302)
    setSystemTime(new Date(now + 15 * 60 * 1000 + 1000))
    const res = await s.post(NEW, again())
    expect(res.status).toBe(400)
    expect(await res.text()).toContain('name="email"')
    expect(checked()).toBe(1)
  })
})

describe("after the save", () => {
  /** An email that has signed in, so it has a subject whose refresh tokens end. */
  async function signedIn(removePrefix: () => Promise<number>) {
    const s = setup(() => true)
    await Storage.set(s.storage, ["email", EMAIL, "subject"], "user:1")
    await s.confirm()
    s.storage.atomic!.removePrefix = removePrefix
    return s
  }

  test("the app hears of the change before the refresh tokens end", async () => {
    const order: string[] = []
    const s = await signedIn(async () => order.push("tokens"))
    s.changed.push = () => order.push("app")
    await s.post(NEW)
    expect(order[0]).toBe("app")
    expect(order).toContain("tokens")
  })

  test("the refresh tokens cannot be ended: the app still hears of it, and the user goes on", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {})
    // Another file may have left its own spy, with its calls
    log.mockClear()
    let tries = 0
    const s = await signedIn(async () => {
      tries++
      throw new Error("down")
    })
    const res = await s.post(NEW)
    expect(res.status).toBe(302)
    expect(res.headers.get("location")).toStartWith(
      `${ROOT}/password/authorize`,
    )
    expect(s.changed).toEqual([EMAIL])
    expect(await s.stored()).toBeDefined()
    expect(tries).toBe(3)
    expect(log).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(log.mock.calls)).not.toContain(EMAIL)
    log.mockRestore()
  })
})

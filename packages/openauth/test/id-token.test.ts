/**
 * OpenID Connect ID tokens from the token endpoint: issued when the granted
 * scope has `openid` (code exchange and refresh), signed with the access
 * tokens' key and verifiable with the JWKS; never issued otherwise.
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test"
import {
  base64url,
  createLocalJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  jwtVerify,
  type JSONWebKeySet,
} from "jose"
import { object, optional, strictObject, string } from "valibot"
import { createClient } from "../src/client.js"
import { issuer } from "../src/issuer.js"
import { createMultiTenantIssuer } from "../src/enterprise/issuer.js"
import { SessionServiceImpl } from "../src/session/service.js"
import { TenantServiceImpl } from "../src/tenant/service.js"
import { createSubjects } from "../src/subject.js"
import { MemoryStorage } from "../src/storage/memory.js"
import type { Provider } from "../src/provider/provider.js"
import type { IdTokenOptions } from "../src/id-token.js"

const HOST = "https://auth.example.com"
const CLIENT = "lawh"
const REDIRECT = "https://lawh.example.com/cb"
const subjects = createSubjects({
  user: object({ id: string(), email: string(), secret: optional(string()) }),
})
const PROPS = { id: "u1", email: "person@example.com", secret: "internal" }

const consoleSpy = spyOn(console, "error").mockImplementation(mock())
afterAll(() => consoleSpy.mockRestore())

const provider = {
  type: "dummy",
  init(route, ctx) {
    route.get("/authorize", (c) => ctx.success(c, { email: PROPS.email }))
  },
} satisfies Provider<{ email: string }>

function makeIssuer(idToken?: IdTokenOptions) {
  return issuer({
    storage: MemoryStorage(),
    subjects,
    issuer: HOST,
    allow: async () => true,
    ttl: { access: 600, refresh: 6000 },
    providers: { dummy: provider },
    success: async (ctx) => ctx.subject("user", PROPS),
    ...(idToken ? { idToken } : {}),
  })
}

type App = { request: (input: string, init?: RequestInit) => any }

/** Sign in with the code flow; returns the token response. */
async function signIn(
  app: App,
  params: Record<string, string> = {},
  host = HOST,
) {
  const url = new URL(`${host}/authorize`)
  url.search = new URLSearchParams({
    client_id: CLIENT,
    redirect_uri: REDIRECT,
    response_type: "code",
    state: "s1",
    ...params,
  }).toString()
  let res: Response = await app.request(url.toString())
  for (let i = 0; i < 5 && res.status === 302; i++) {
    const location = new URL(res.headers.get("location")!, host)
    if (location.origin !== new URL(host).origin) break
    res = await app.request(location.toString(), {
      headers: { cookie: res.headers.get("set-cookie") ?? "" },
    })
  }
  const code = new URL(res.headers.get("location")!).searchParams.get("code")
  expect(code).toBeTruthy()
  const token: Response = await app.request(`${host}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      redirect_uri: REDIRECT,
      client_id: CLIENT,
    }),
  })
  expect(token.status).toBe(200)
  return (await token.json()) as Record<string, any>
}

async function refresh(app: App, refreshToken: string, host = HOST) {
  const res: Response = await app.request(`${host}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: CLIENT,
    }),
  })
  expect(res.status).toBe(200)
  return (await res.json()) as Record<string, any>
}

async function verifyWithJwks(app: App, token: string, host = HOST) {
  const jwks = (await (
    await app.request(`${host}/.well-known/jwks.json`)
  ).json()) as JSONWebKeySet
  return (
    await jwtVerify(token, createLocalJWKSet(jwks), {
      issuer: HOST,
      audience: CLIENT,
    })
  ).payload
}

const T0 = new Date("2026-06-01T00:00:00Z")
beforeEach(() => setSystemTime(T0))
afterEach(() => setSystemTime())

describe("code exchange", () => {
  test("scope=openid returns an id_token that verifies against the JWKS", async () => {
    const app = makeIssuer()
    const body = await signIn(app, { scope: "openid", nonce: "n-0S6_WzA2Mj" })
    expect(typeof body.id_token).toBe("string")
    const claims = await verifyWithJwks(app, body.id_token)
    const access = decodeJwt(body.access_token)
    expect(claims.iss).toBe(HOST)
    expect(claims.aud).toBe(CLIENT)
    expect(claims.azp).toBe(CLIENT)
    expect(claims.sub).toBe(access.sub!)
    expect(claims.nonce).toBe("n-0S6_WzA2Mj")
    expect(claims.iat).toBe(T0.getTime() / 1000)
    expect(claims.exp).toBe(T0.getTime() / 1000 + 300)
    expect(claims.auth_time).toBe(T0.getTime() / 1000)
    // Same key as the access token
    const header = decodeProtectedHeader(body.id_token)
    expect(header.alg).toBe("ES256")
    expect(header.kid).toBe(decodeProtectedHeader(body.access_token).kid!)
    // at_hash: left half of SHA-256 of the access token
    const digest = new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(body.access_token),
      ),
    )
    expect(claims.at_hash).toBe(base64url.encode(digest.slice(0, 16)))
    // No subject internals, no email without the email scope
    expect(claims.email).toBeUndefined()
    expect(claims.properties).toBeUndefined()
    expect(claims.secret).toBeUndefined()
    expect(claims.id).toBeUndefined()
    expect(claims.mode).toBeUndefined()
  })

  test("no nonce in the request: no nonce claim", async () => {
    const app = makeIssuer()
    const body = await signIn(app, { scope: "openid" })
    expect(decodeJwt(body.id_token).nonce).toBeUndefined()
  })

  test("without openid there is no id_token", async () => {
    const app = makeIssuer()
    expect((await signIn(app)).id_token).toBeUndefined()
    expect(
      (await signIn(app, { scope: "email profile", nonce: "n" })).id_token,
    ).toBeUndefined()
  })

  test("email claims only with the email scope", async () => {
    const app = makeIssuer()
    const withEmail = decodeJwt(
      (await signIn(app, { scope: "openid email" })).id_token,
    )
    expect(withEmail.email).toBe(PROPS.email)
    // Not known from the subject: left out, never guessed
    expect(withEmail.email_verified).toBeUndefined()
    expect(withEmail.name).toBeUndefined()
    const profileOnly = decodeJwt(
      (await signIn(app, { scope: "openid profile" })).id_token,
    )
    expect(profileOnly.email).toBeUndefined()
  })

  test("the claims hook adds standard claims for the granted scopes only", async () => {
    const app = makeIssuer({
      ttl: 120,
      claims: async (input) => ({
        email_verified: true,
        name: `Name of ${input.subject.length > 0 ? "user" : "?"}`,
        // Not a standard claim: dropped
        ...({ roles: ["admin"] } as object),
      }),
    })
    const email = decodeJwt(
      (await signIn(app, { scope: "openid email" })).id_token,
    )
    expect(email.email).toBe(PROPS.email)
    expect(email.email_verified).toBe(true)
    expect(email.name).toBeUndefined()
    expect(email.roles).toBeUndefined()
    expect(email.exp! - email.iat!).toBe(120)
    const both = decodeJwt(
      (await signIn(app, { scope: "openid email profile" })).id_token,
    )
    expect(both.name).toBe("Name of user")
  })

  test("a failing claims hook adds nothing; the token is still issued", async () => {
    const app = makeIssuer({
      claims: async () => {
        throw new Error("down")
      },
    })
    const claims = decodeJwt(
      (await signIn(app, { scope: "openid email" })).id_token,
    )
    expect(claims.email).toBe(PROPS.email)
    expect(claims.email_verified).toBeUndefined()
  })
})

describe("refresh", () => {
  test("with openid: an id_token with the same sub/aud, original auth_time, no nonce", async () => {
    const app = makeIssuer()
    const first = await signIn(app, { scope: "openid email", nonce: "abc" })
    const original = decodeJwt(first.id_token)
    setSystemTime(new Date(T0.getTime() + 3_600_000))
    const body = await refresh(app, first.refresh_token)
    expect(typeof body.id_token).toBe("string")
    const claims = await verifyWithJwks(app, body.id_token)
    expect(claims.sub).toBe(original.sub!)
    expect(claims.aud).toBe(original.aud!)
    expect(claims.azp).toBe(original.azp!)
    expect(claims.iss).toBe(HOST)
    expect(claims.auth_time).toBe(T0.getTime() / 1000)
    expect(claims.iat).toBe(T0.getTime() / 1000 + 3600)
    expect(claims.nonce).toBeUndefined()
    expect(claims.email).toBe(PROPS.email)
  })

  test("without openid: no id_token", async () => {
    const app = makeIssuer()
    const first = await signIn(app, { scope: "email" })
    expect((await refresh(app, first.refresh_token)).id_token).toBeUndefined()
  })
})

describe("userinfo", () => {
  test("returns sub next to the subject's properties", async () => {
    const app = makeIssuer()
    const body = await signIn(app, { scope: "openid" })
    const res: Response = await app.request(`${HOST}/userinfo`, {
      headers: { authorization: `Bearer ${body.access_token}` },
    })
    expect(res.status).toBe(200)
    const info = (await res.json()) as Record<string, unknown>
    expect(info.sub).toBe(decodeJwt(body.id_token).sub!)
    expect(info.email).toBe(PROPS.email)
    expect(info.id).toBe(PROPS.id)
  })

  test("the client still reads it with a strict subject schema", async () => {
    const app = makeIssuer()
    const body = await signIn(app, { scope: "openid" })
    const client = createClient({
      issuer: HOST,
      clientID: CLIENT,
      fetch: (a, b) => Promise.resolve(app.request(String(a), b)),
    })
    const strict = strictObject({
      id: string(),
      email: string(),
      secret: optional(string()),
    })
    const info = await client.userinfo(strict, body.access_token)
    if (info.err) throw info.err
    expect(info.properties).toEqual(PROPS)
  })
})

describe("enterprise issuer", () => {
  async function enterprise() {
    const storage = MemoryStorage()
    const tenantService = new TenantServiceImpl(storage)
    await tenantService.createTenant({ id: "default", name: "Default" })
    const { app } = createMultiTenantIssuer({
      tenantService,
      sessionService: new SessionServiceImpl(storage),
      storage,
      sessionSecret: new Uint8Array(32).fill(0x42),
      subjects,
      providers: { dummy: provider },
      issuer: HOST,
      onAllow: async () => true,
      tenantResolver: {
        customDomains: new Map([["auth.example.com", "default"]]),
      },
      onSuccess: async (ctx: any) => ctx.subject("user", PROPS),
    } as any)
    // Tenants resolve by host
    return {
      request: (input: string, init: RequestInit = {}) => {
        const headers = new Headers(init.headers)
        headers.set("host", "auth.example.com")
        return app.request(input, { ...init, headers })
      },
    }
  }

  test("issues a verifiable id_token with the nonce through the code flow", async () => {
    const app = await enterprise()
    const body = await signIn(app, { scope: "openid email", nonce: "ent-n" })
    const claims = await verifyWithJwks(app, body.id_token)
    expect(claims.nonce).toBe("ent-n")
    expect(claims.sub).toBe(decodeJwt(body.access_token).sub!)
    expect(claims.email).toBe(PROPS.email)
  })

  test("discovery lists openid in scopes_supported and the ID token claims", async () => {
    const app = await enterprise()
    const doc = (await (
      await app.request(`${HOST}/.well-known/openid-configuration`)
    ).json()) as Record<string, any>
    expect(doc.scopes_supported).toContain("openid")
    expect(doc.claims_supported).toEqual(
      expect.arrayContaining(["nonce", "azp", "at_hash", "email"]),
    )
    expect(doc.issuer).toBe(HOST)
    expect(doc.response_types_supported).toEqual(["code", "token"])
  })
})

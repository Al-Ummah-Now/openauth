/**
 * Resource indicators (RFC 8707), scope and client_id claims, RFC 9207 `iss`,
 * the consent hook and token exchange (RFC 8693).
 */
import { beforeEach, describe, expect, mock, test } from "bun:test"
import { object, string } from "valibot"
import { decodeJwt } from "jose"
import { issuer } from "../src/issuer.js"
import { createClient } from "../src/client.js"
import { createSubjects } from "../src/subject.js"
import { MemoryStorage } from "../src/storage/memory.js"
import { hashClientSecret } from "../src/client/secret-generator.js"
import {
  narrowScope,
  resolveResourceGrant,
  type ResourceIndicatorOptions,
} from "../src/resource.js"
import {
  ACCESS_TOKEN_TYPE,
  TOKEN_EXCHANGE_GRANT,
} from "../src/token-exchange.js"

const HOST = "https://auth.example.com"
const REDIRECT = "https://client.example.com/callback"
const MCP = "https://mcp.example.com/mcp"
const API = "https://api.example.com"
const subjects = createSubjects({ user: object({ userID: string() }) })

const resources: ResourceIndicatorOptions = {
  uris: [MCP, API],
  scopes: () => ["videos:read", "videos:write", "channels:read"],
  defaultScopes: () => ["videos:read", "channels:read"],
  required: (clientID) => clientID.startsWith("https://"),
}

function mockD1(rows: Record<string, any>) {
  return {
    prepare: (sql: string) => ({
      bind: (...params: any[]) => ({
        run: mock(async () => ({ success: true, meta: { changes: 1 } })),
        first: mock(async () =>
          sql.includes("FROM oauth_clients WHERE id = ?")
            ? (rows[params[0]] ?? null)
            : null,
        ),
        all: mock(async () => ({ results: [] })),
      }),
    }),
  }
}

function row(id: string, hash: string | null, grants: string[]) {
  return {
    id,
    tenant_id: "default",
    name: id,
    client_secret_hash: hash,
    grant_types: JSON.stringify(grants),
    scopes: JSON.stringify([]),
    redirect_uris: JSON.stringify([REDIRECT]),
    metadata: JSON.stringify({}),
    enabled: 1,
    created_at: 0,
    updated_at: 0,
  }
}

let db: ReturnType<typeof mockD1>
let consentCalls: any[]
let consentPage: Response | undefined
beforeEach(async () => {
  consentCalls = []
  consentPage = undefined
  db = mockD1({
    app: row("app", null, ["authorization_code", "refresh_token"]),
    gateway: row("gateway", await hashClientSecret("gw-secret"), [
      TOKEN_EXCHANGE_GRANT,
    ]),
    plain: row("plain", await hashClientSecret("plain-secret"), [
      "client_credentials",
    ]),
  })
})

function makeIssuer(extra: Record<string, unknown> = {}) {
  return issuer({
    storage: MemoryStorage(),
    subjects,
    clientDb: db,
    allow: async () => true,
    resources,
    consent: async (input: any) => {
      consentCalls.push(input)
      return consentPage
    },
    tokenExchange: {
      policy: ({ clientID, subjectAudience, resource }) =>
        clientID === "gateway" && subjectAudience === MCP && resource === API,
      actor: ({ subject }) => ({
        sub: MCP,
        client_id: String(subject.client_id),
        client_name: "Example agent",
      }),
    },
    clientIdMetadataDocuments: true,
    scopesSupported: ["openid", "videos:read"],
    providers: {
      dummy: {
        type: "dummy",
        init(route: any, ctx: any) {
          route.get("/authorize", async (c: any) =>
            ctx.success(c, { email: "a@b.c" }),
          )
        },
      } as any,
    },
    success: async (ctx: any) => ctx.subject("user", { userID: "u1" }),
    ...extra,
  } as any)
}
type Auth = ReturnType<typeof makeIssuer>

const form = (
  body: Record<string, string>,
  headers: Record<string, string> = {},
) => ({
  method: "POST",
  headers: {
    "Content-Type": "application/x-www-form-urlencoded",
    ...headers,
  },
  body: new URLSearchParams(body).toString(),
})

async function authorize(
  auth: Auth,
  params: Record<string, string>,
  clientID = "app",
) {
  const { challenge, url } = await createClient({
    issuer: HOST,
    clientID,
    fetch: (a, b) => Promise.resolve(auth.request(a, b)),
  }).authorize(REDIRECT, "code", { pkce: true })
  const u = new URL(url)
  for (const [k, v] of Object.entries(params)) u.searchParams.append(k, v)
  let res = await auth.request(u.toString())
  if (res.headers.get("location")?.startsWith(REDIRECT))
    return { res, verifier: challenge.verifier }
  // The provider redirect is relative: resolve it on the issuer's host, so `iss` is that host
  res = await auth.request(
    new URL(res.headers.get("location")!, HOST).toString(),
    {
      headers: { cookie: res.headers.get("set-cookie")! },
    },
  )
  return { res, verifier: challenge.verifier }
}

async function tokensFor(auth: Auth, params: Record<string, string>) {
  const { res, verifier } = await authorize(auth, params)
  const location = new URL(res.headers.get("location")!)
  const code = location.searchParams.get("code")!
  const tokenRes = await auth.request(
    `${HOST}/token`,
    form({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id: "app",
      code_verifier: verifier,
      ...(params.resource ? { resource: params.resource } : {}),
    }),
  )
  return { location, tokenRes, body: (await tokenRes.json()) as any }
}

describe("resolveResourceGrant", () => {
  test("no resource passes the scope through", async () => {
    expect(
      await resolveResourceGrant(resources, {
        clientID: "app",
        scope: "openid  profile openid",
      }),
    ).toEqual({ ok: true, scope: "openid profile" })
  })
  test("unknown resource is invalid_target", async () => {
    const r = await resolveResourceGrant(resources, {
      clientID: "app",
      resource: "https://evil.example.com",
    })
    expect(r.ok).toBe(false)
    expect((r as any).error).toBe("invalid_target")
  })
  test("resource without indicators configured is invalid_target", async () => {
    const r = await resolveResourceGrant(undefined, {
      clientID: "app",
      resource: MCP,
    })
    expect((r as any).error).toBe("invalid_target")
  })
  test("two resources are refused", async () => {
    const r = await resolveResourceGrant(resources, {
      clientID: "app",
      resource: MCP,
      resourceCount: 2,
    })
    expect((r as any).error).toBe("invalid_target")
  })
  test("a scope the resource does not offer is invalid_scope", async () => {
    const r = await resolveResourceGrant(resources, {
      clientID: "app",
      resource: MCP,
      scope: "videos:read admin",
    })
    expect((r as any).error).toBe("invalid_scope")
  })
  test("identity scopes alone get the default resource scopes", async () => {
    expect(
      await resolveResourceGrant(resources, {
        clientID: "app",
        resource: MCP,
        scope: "offline_access",
      }),
    ).toEqual({
      ok: true,
      resource: MCP,
      scope: "offline_access videos:read channels:read",
    })
  })
  test("clients that must name a resource", async () => {
    const r = await resolveResourceGrant(resources, {
      clientID: "https://agent.example.com/client.json",
    })
    expect((r as any).error).toBe("invalid_target")
  })
  test("narrowScope", () => {
    expect(narrowScope("a b", undefined)).toEqual({ ok: true, scope: "a b" })
    expect(narrowScope("a b", "a")).toEqual({ ok: true, scope: "a" })
    expect(narrowScope("a b", "a c")).toEqual({ ok: false })
    expect(narrowScope(undefined, "a")).toEqual({ ok: false })
  })
})

describe("authorization code with a resource", () => {
  test("aud is the resource; scope and client_id claims; iss on the redirect", async () => {
    const auth = makeIssuer()
    const { location, tokenRes, body } = await tokensFor(auth, {
      resource: MCP,
      scope: "videos:read videos:write",
    })
    expect(location.searchParams.get("iss")).toBe(HOST)
    expect(tokenRes.status).toBe(200)
    expect(body.scope).toBe("videos:read videos:write")
    const claims = decodeJwt(body.access_token)
    expect(claims.aud).toBe(MCP)
    expect(claims.client_id).toBe("app")
    expect(claims.scope).toBe("videos:read videos:write")
    expect(claims.act).toBeUndefined()
  })

  test("refresh keeps the resource and scope", async () => {
    const auth = makeIssuer()
    const { body } = await tokensFor(auth, {
      resource: MCP,
      scope: "videos:read",
    })
    const refreshed = await auth.request(
      `${HOST}/token`,
      form({
        grant_type: "refresh_token",
        refresh_token: body.refresh_token,
        client_id: "app",
      }),
    )
    expect(refreshed.status).toBe(200)
    const claims = decodeJwt(((await refreshed.json()) as any).access_token)
    expect(claims.aud).toBe(MCP)
    expect(claims.scope).toBe("videos:read")
  })

  test("refresh can't widen the scope or change the resource", async () => {
    const auth = makeIssuer()
    const { body } = await tokensFor(auth, {
      resource: MCP,
      scope: "videos:read",
    })
    const wider = await auth.request(
      `${HOST}/token`,
      form({
        grant_type: "refresh_token",
        refresh_token: body.refresh_token,
        scope: "videos:read videos:write",
      }),
    )
    expect(wider.status).toBe(400)
    expect(((await wider.json()) as any).error).toBe("invalid_scope")
    const other = await auth.request(
      `${HOST}/token`,
      form({
        grant_type: "refresh_token",
        refresh_token: body.refresh_token,
        resource: API,
      }),
    )
    expect(((await other.json()) as any).error).toBe("invalid_target")
  })

  test("a different resource at the code exchange is invalid_target", async () => {
    const auth = makeIssuer()
    const { res, verifier } = await authorize(auth, { resource: MCP })
    const code = new URL(res.headers.get("location")!).searchParams.get("code")!
    const tokenRes = await auth.request(
      `${HOST}/token`,
      form({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT,
        client_id: "app",
        code_verifier: verifier,
        resource: API,
      }),
    )
    expect(tokenRes.status).toBe(400)
    expect(((await tokenRes.json()) as any).error).toBe("invalid_target")
  })

  test("an unknown resource redirects with invalid_target, state and iss", async () => {
    const auth = makeIssuer()
    const { res } = await authorize(auth, {
      resource: "https://evil.example.com/mcp",
    })
    const location = new URL(res.headers.get("location")!)
    expect(location.origin + location.pathname).toBe(REDIRECT)
    expect(location.searchParams.get("error")).toBe("invalid_target")
    expect(location.searchParams.get("iss")).toBe(HOST)
    expect(location.searchParams.get("state")).toBeTruthy()
  })

  test("without a resource: aud is the client, client_id claim, scope passed through", async () => {
    const auth = makeIssuer()
    const { body } = await tokensFor(auth, { scope: "openid profile" })
    const claims = decodeJwt(body.access_token)
    expect(claims.aud).toBe("app")
    expect(claims.client_id).toBe("app")
    expect(claims.scope).toBe("openid profile")
  })
})

describe("consent hook", () => {
  test("sees the client, scope and resource before the code", async () => {
    const auth = makeIssuer()
    await tokensFor(auth, { resource: MCP, scope: "videos:read" })
    expect(consentCalls).toHaveLength(1)
    expect(consentCalls[0]).toMatchObject({
      clientID: "app",
      redirectURI: REDIRECT,
      resource: MCP,
      scope: "videos:read",
      type: "user",
    })
  })

  test("a returned page is shown instead of the code", async () => {
    const auth = makeIssuer()
    consentPage = new Response("consent please", { status: 200 })
    const { res } = await authorize(auth, { resource: MCP })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("consent please")
  })
})

describe("token exchange", () => {
  async function subjectToken(auth: Auth, scope = "videos:read videos:write") {
    const { body } = await tokensFor(auth, { resource: MCP, scope })
    return body.access_token as string
  }
  const basic = (id: string, secret: string) => ({
    Authorization: `Basic ${btoa(`${id}:${secret}`)}`,
  })
  const exchange = (
    auth: Auth,
    token: string,
    extra: Record<string, string> = {},
    headers = basic("gateway", "gw-secret"),
  ) =>
    auth.request(
      `${HOST}/token`,
      form(
        {
          grant_type: TOKEN_EXCHANGE_GRANT,
          subject_token: token,
          subject_token_type: ACCESS_TOKEN_TYPE,
          resource: API,
          ...extra,
        },
        headers,
      ),
    )

  test("mints an access-only token for the resource with act", async () => {
    const auth = makeIssuer()
    const subject = await subjectToken(auth)
    const res = await exchange(auth, subject)
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.refresh_token).toBeUndefined()
    expect(body.issued_token_type).toBe(ACCESS_TOKEN_TYPE)
    const before = decodeJwt(subject)
    const claims = decodeJwt(body.access_token)
    expect(claims.aud).toBe(API)
    expect(claims.sub).toBe(before.sub)
    expect(claims.client_id).toBe("app")
    expect(claims.scope).toBe("videos:read videos:write")
    expect(claims.act).toEqual({
      sub: MCP,
      client_id: "app",
      client_name: "Example agent",
    })
    expect(claims.jti).not.toBe(before.jti)
    expect(claims.auth_time).toBe(before.auth_time)
    expect(claims.exp!).toBeLessThanOrEqual(before.exp!)
  })

  test("narrower scope only", async () => {
    const auth = makeIssuer()
    const subject = await subjectToken(auth, "videos:read")
    const wider = await exchange(auth, subject, {
      scope: "videos:read videos:write",
    })
    expect(((await wider.json()) as any).error).toBe("invalid_scope")
    const narrow = await exchange(auth, subject, { scope: "videos:read" })
    expect(narrow.status).toBe(200)
  })

  test("refuses unauthenticated, wrong grant, wrong audience, re-exchange and bad types", async () => {
    const auth = makeIssuer()
    const subject = await subjectToken(auth)
    expect((await exchange(auth, subject, {}, {} as any)).status).toBe(401)
    expect(
      (await exchange(auth, subject, {}, basic("gateway", "wrong"))).status,
    ).toBe(401)
    expect(
      (await exchange(auth, subject, {}, basic("plain", "plain-secret")))
        .status,
    ).toBe(403)
    const toMcp = await exchange(auth, subject, { resource: MCP })
    expect(((await toMcp.json()) as any).error).toBe("invalid_target")
    const unknown = await exchange(auth, subject, {
      resource: "https://evil.example.com",
    })
    expect(((await unknown.json()) as any).error).toBe("invalid_target")
    const exchanged = ((await (await exchange(auth, subject)).json()) as any)
      .access_token
    const again = await exchange(auth, exchanged)
    expect(((await again.json()) as any).error).toBe("invalid_grant")
    const badType = await exchange(auth, subject, {
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
    })
    expect(((await badType.json()) as any).error).toBe("invalid_request")
    const garbage = await exchange(auth, "not-a-jwt")
    expect(((await garbage.json()) as any).error).toBe("invalid_grant")
  })

  test("a token for another audience can't be exchanged", async () => {
    const auth = makeIssuer()
    const { body } = await tokensFor(auth, { scope: "openid" })
    const res = await exchange(auth, body.access_token)
    expect(((await res.json()) as any).error).toBe("invalid_target")
  })

  test("isRevoked refuses, and an error fails closed", async () => {
    let answer: boolean | Error = true
    const auth = makeIssuer({
      tokenExchange: {
        policy: () => true,
        actor: () => ({ sub: MCP }),
        isRevoked: async () => {
          if (answer instanceof Error) throw answer
          return answer
        },
      },
    })
    const subject = await subjectToken(auth)
    expect(((await (await exchange(auth, subject)).json()) as any).error).toBe(
      "invalid_grant",
    )
    answer = new Error("kv down")
    expect((await exchange(auth, subject)).status).toBe(503)
    answer = false
    expect((await exchange(auth, subject)).status).toBe(200)
  })
})

describe("discovery", () => {
  test("advertises iss, CIMD, token exchange and scopes", async () => {
    const auth = makeIssuer()
    const res = await auth.request(
      `${HOST}/.well-known/oauth-authorization-server`,
    )
    const doc = (await res.json()) as any
    expect(doc.authorization_response_iss_parameter_supported).toBe(true)
    expect(doc.client_id_metadata_document_supported).toBe(true)
    expect(doc.grant_types_supported).toContain(TOKEN_EXCHANGE_GRANT)
    expect(doc.scopes_supported).toEqual(["openid", "videos:read"])
  })

  test("leaves them out when off", async () => {
    const auth = issuer({
      storage: MemoryStorage(),
      subjects,
      allow: async () => true,
      providers: {},
      success: async (ctx: any) => ctx.subject("user", { userID: "u1" }),
    } as any)
    const doc = (await (
      await auth.request(`${HOST}/.well-known/oauth-authorization-server`)
    ).json()) as any
    expect(doc.authorization_response_iss_parameter_supported).toBe(true)
    expect(doc.client_id_metadata_document_supported).toBeUndefined()
    expect(doc.grant_types_supported).not.toContain(TOKEN_EXCHANGE_GRANT)
    expect(doc.scopes_supported).toBeUndefined()
  })
})

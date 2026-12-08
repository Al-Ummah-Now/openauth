/**
 * Device authorization grant (RFC 8628) with RFC 8707 resource indicators:
 * `resource` on /device_authorization follows the /authorize rules, travels
 * through /activate and the sign-in, and is the `aud` of the device's tokens
 * and of every refreshed token.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { object, string } from "valibot"
import { decodeJwt } from "jose"
import { issuer } from "../src/issuer.js"
import { createSubjects } from "../src/subject.js"
import { MemoryStorage } from "../src/storage/memory.js"
import { DEVICE_CODE_GRANT } from "../src/device.js"
import type { ResourceIndicatorOptions } from "../src/resource.js"

const HOST = "https://auth.example.com"
const MCP = "https://mcp.example.com/mcp"
const API = "https://api.example.com"
const subjects = createSubjects({ user: object({ userID: string() }) })

const resources: ResourceIndicatorOptions = {
  uris: [MCP, API],
  scopes: () => ["videos:read", "videos:write", "channels:read"],
  defaultScopes: () => ["videos:read", "channels:read"],
  required: (clientID) => clientID === "aun-cli",
}

function mockD1(rows: any[]) {
  const clients = new Map(rows.map((r) => [r.id, r]))
  return {
    prepare: (sql: string) => ({
      bind: (...params: any[]) => ({
        run: mock(async () => ({ success: true, meta: { changes: 1 } })),
        first: mock(async () =>
          sql.includes("FROM oauth_clients WHERE id = ?")
            ? clients.get(params[0]) || null
            : null,
        ),
        all: mock(async () => ({ results: [] })),
      }),
    }),
  }
}

const row = (id: string, grants: string[]) => ({
  id,
  tenant_id: "default",
  name: id,
  client_secret_hash: null,
  grant_types: JSON.stringify(grants),
  scopes: "[]",
  redirect_uris: "[]",
  metadata: JSON.stringify({ type: "native" }),
  enabled: 1,
  created_at: 0,
  updated_at: 0,
})

const db = mockD1([
  row("tv", [DEVICE_CODE_GRANT, "refresh_token"]),
  row("aun-cli", [DEVICE_CODE_GRANT, "refresh_token"]),
])

const dummyProvider = {
  type: "dummy",
  init(route: any, ctx: any) {
    route.get("/authorize", async (c: any) =>
      ctx.success(c, { email: "foo@bar.com" }),
    )
  },
}

let auth: ReturnType<typeof issuer>
let consent: ReturnType<typeof mock>
function makeIssuer(withResources = true) {
  consent = mock(async () => undefined)
  auth = issuer({
    storage: MemoryStorage(),
    subjects,
    allow: async () => true,
    clientDb: db as any,
    device: {},
    ...(withResources ? { resources } : {}),
    consent,
    providers: { dummy: dummyProvider as any },
    success: async (ctx: any) => ctx.subject("user", { userID: "u-123" }),
  } as any)
}
beforeEach(() => makeIssuer())
afterEach(() => mock.restore())

const post = (
  path: string,
  body: Record<string, string> | URLSearchParams,
  headers: Record<string, string> = {},
) =>
  auth.request(`${HOST}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "cf-connecting-ip": "1.2.3.4",
      ...headers,
    },
    body: (body instanceof URLSearchParams
      ? body
      : new URLSearchParams(body)
    ).toString(),
  })
const get = (url: string, headers: Record<string, string> = {}) =>
  auth.request(url.startsWith("http") ? url : `${HOST}${url}`, {
    headers: { "cf-connecting-ip": "1.2.3.4", ...headers },
  })

const cookieNamed = (res: Response, name: string) =>
  (res.headers.get("set-cookie") ?? "")
    .split(/,\s*(?=[^;=]+=)/)
    .map((c) => c.split(";")[0])
    .find((c) => c.startsWith(`${name}=`) && c.length > name.length + 1)

async function approve(userCode: string) {
  const page = await get(`/activate?user_code=${encodeURIComponent(userCode)}`)
  expect(page.status).toBe(200)
  const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())![1]
  const cookie = page.headers.get("set-cookie")!.split(";")[0]
  const res = await post(
    "/activate",
    { user_code: userCode, csrf, action: "approve" },
    { cookie },
  )
  expect(res.status).toBe(302)
  const authorizeUrl = new URL(res.headers.get("location")!)
  const handleCookie = cookieNamed(res, "__device_handle")!
  let r = await get(authorizeUrl.toString())
  const cookies = r.headers.get("set-cookie") ?? ""
  while (
    r.status === 302 &&
    !r.headers.get("location")!.includes("/activate/callback")
  )
    r = await get(r.headers.get("location")!, { cookie: cookies })
  const done = await get(r.headers.get("location")!, { cookie: handleCookie })
  expect(await done.text()).toContain('data-page="device-done"')
  return authorizeUrl
}

const poll = async (deviceCode: string, clientId: string, extra = {}) => {
  const res = await post("/token", {
    grant_type: DEVICE_CODE_GRANT,
    device_code: deviceCode,
    client_id: clientId,
    ...extra,
  })
  return { status: res.status, body: (await res.json()) as any }
}

async function deviceAuthorization(params: [string, string][]) {
  const res = await post("/device_authorization", new URLSearchParams(params))
  return { status: res.status, body: (await res.json()) as any }
}

async function deviceTokens(clientId: string, params: [string, string][]) {
  const d = await deviceAuthorization([["client_id", clientId], ...params])
  expect(d.status).toBe(200)
  const authorizeUrl = await approve(d.body.user_code)
  const tokens = await poll(d.body.device_code, clientId)
  expect(tokens.status).toBe(200)
  return { authorizeUrl, body: tokens.body, deviceCode: d.body.device_code }
}

const refresh = async (refreshToken: string, clientId: string, extra = {}) => {
  const res = await post("/token", {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
    ...extra,
  })
  return { status: res.status, body: (await res.json()) as any }
}

describe("device flow with a resource", () => {
  test("aud is the resource; refresh keeps aud and scope", async () => {
    const { authorizeUrl, body } = await deviceTokens("aun-cli", [
      ["resource", MCP],
      ["scope", "videos:read offline_access"],
    ])
    // /activate sends the resource on to the sign-in
    expect(authorizeUrl.searchParams.get("resource")).toBe(MCP)
    expect(body.scope).toBe("videos:read offline_access")
    const claims = decodeJwt(body.access_token)
    expect(claims.aud).toBe(MCP)
    expect(claims.scope).toBe("videos:read offline_access")
    expect(claims.client_id).toBe("aun-cli")

    const first = await refresh(body.refresh_token, "aun-cli")
    expect(first.status).toBe(200)
    const refreshed = decodeJwt(first.body.access_token)
    expect(refreshed.aud).toBe(MCP)
    expect(refreshed.scope).toBe("videos:read offline_access")

    // and again from the rotated refresh token
    const second = await refresh(first.body.refresh_token, "aun-cli")
    expect(second.status).toBe(200)
    expect(decodeJwt(second.body.access_token).aud).toBe(MCP)
  })

  test("the resource's default scopes are granted when none are asked", async () => {
    const { body } = await deviceTokens("aun-cli", [["resource", API]])
    const claims = decodeJwt(body.access_token)
    expect(claims.aud).toBe(API)
    expect(claims.scope).toBe("videos:read channels:read")
  })

  test("the consent hook sees the resource", async () => {
    await deviceTokens("aun-cli", [["resource", MCP]])
    expect(consent).toHaveBeenCalled()
    const [request] = consent.mock.calls[0] as any[]
    expect(request.clientID).toBe("aun-cli")
    expect(request.resource).toBe(MCP)
  })

  test("refresh can't change the resource", async () => {
    const { body } = await deviceTokens("aun-cli", [["resource", MCP]])
    const res = await refresh(body.refresh_token, "aun-cli", { resource: API })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe("invalid_target")
  })

  test("a different resource on the device token request is invalid_target", async () => {
    const d = await deviceAuthorization([
      ["client_id", "aun-cli"],
      ["resource", MCP],
    ])
    await approve(d.body.user_code)
    const wrong = await poll(d.body.device_code, "aun-cli", { resource: API })
    expect(wrong.status).toBe(400)
    expect(wrong.body.error).toBe("invalid_target")
    // The grant is still there for the right request
    const ok = await poll(d.body.device_code, "aun-cli", { resource: MCP })
    expect(ok.status).toBe(200)
    expect(decodeJwt(ok.body.access_token).aud).toBe(MCP)
  })
})

describe("device authorization request: resource rules", () => {
  test("a client that must name a resource is refused without one", async () => {
    const res = await deviceAuthorization([["client_id", "aun-cli"]])
    expect(res.status).toBe(400)
    expect(res.body.error).toBe("invalid_target")
  })

  test("an unknown resource is invalid_target", async () => {
    const res = await deviceAuthorization([
      ["client_id", "aun-cli"],
      ["resource", "https://evil.example.com"],
    ])
    expect(res.status).toBe(400)
    expect(res.body.error).toBe("invalid_target")
  })

  test("a non-canonical spelling of a resource is invalid_target", async () => {
    for (const resource of [
      `${MCP}/`,
      "https://MCP.example.com/mcp",
      `${MCP}#frag`,
      `${MCP}?x=1`,
    ]) {
      const res = await deviceAuthorization([
        ["client_id", "aun-cli"],
        ["resource", resource],
      ])
      expect(res.status).toBe(400)
      expect(res.body.error).toBe("invalid_target")
    }
  })

  test("two resources are invalid_target", async () => {
    const res = await deviceAuthorization([
      ["client_id", "aun-cli"],
      ["resource", MCP],
      ["resource", API],
    ])
    expect(res.status).toBe(400)
    expect(res.body.error).toBe("invalid_target")
  })

  test("a scope the resource doesn't offer is invalid_scope", async () => {
    const res = await deviceAuthorization([
      ["client_id", "aun-cli"],
      ["resource", MCP],
      ["scope", "admin:all"],
    ])
    expect(res.status).toBe(400)
    expect(res.body.error).toBe("invalid_scope")
  })

  test("a resource without resource indicators configured is invalid_target", async () => {
    makeIssuer(false)
    const res = await deviceAuthorization([
      ["client_id", "tv"],
      ["resource", MCP],
    ])
    expect(res.status).toBe(400)
    expect(res.body.error).toBe("invalid_target")
  })
})

describe("device flow without a resource", () => {
  test("aud stays the client id, with resource indicators configured", async () => {
    const { authorizeUrl, body } = await deviceTokens("tv", [
      ["scope", "openid offline_access"],
    ])
    expect(authorizeUrl.searchParams.has("resource")).toBe(false)
    expect(decodeJwt(body.access_token).aud).toBe("tv")
    const r = await refresh(body.refresh_token, "tv")
    expect(r.status).toBe(200)
    expect(decodeJwt(r.body.access_token).aud).toBe("tv")
  })

  test("aud stays the client id without resource indicators", async () => {
    makeIssuer(false)
    const { body } = await deviceTokens("tv", [])
    const claims = decodeJwt(body.access_token)
    expect(claims.aud).toBe("tv")
    expect(claims.scope).toBeUndefined()
    expect(body.scope).toBeUndefined()
    const r = await refresh(body.refresh_token, "tv")
    expect(r.status).toBe(200)
    expect(decodeJwt(r.body.access_token).aud).toBe("tv")
  })
})

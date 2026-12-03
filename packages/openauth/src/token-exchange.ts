/**
 * OAuth 2.0 Token Exchange (RFC 8693), for one purpose: a confidential
 * resource server (a gateway) that received a person's access token trades it
 * for an access token to a downstream API, on that person's behalf.
 *
 * The exchanged token:
 * - belongs to the same person (`sub`, `properties`) and sign-in (`sid`,
 *   `auth_time`, `amr`), with a fresh `jti`;
 * - has `aud` = the requested resource, which must be one of the issuer's
 *   resource indicators and allowed for this subject audience by `policy`;
 * - carries a scope no wider than the subject token's;
 * - names the gateway in `act` (RFC 8693 §4.1) and keeps the original
 *   `client_id` (the app the person granted access to);
 * - never outlives the subject token and never comes with a refresh token.
 */
import type { Context } from "hono"
import {
  narrowScope,
  scopeList,
  type ResourceIndicatorOptions,
} from "./resource.js"

export const TOKEN_EXCHANGE_GRANT =
  "urn:ietf:params:oauth:grant-type:token-exchange"
export const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token"

/** The verified subject token's claims the exchange reads. */
export interface SubjectTokenClaims {
  sub: string
  aud: string | string[]
  exp: number
  iat?: number
  jti?: string
  client_id?: string
  scope?: string
  sid?: string
  auth_time?: number
  amr?: string[]
  type: string
  properties: unknown
  [claim: string]: unknown
}

export interface TokenExchangeOptions {
  /**
   * May `clientID` (an authenticated confidential client registered with the
   * token-exchange grant) trade a token whose audience is `subjectAudience`
   * for one to `resource`? Both are exact URIs.
   */
  policy(input: {
    clientID: string
    subjectAudience: string
    resource: string
  }): boolean | Promise<boolean>
  /**
   * The `act` claim: who acts for the person. `sub` is required (the
   * gateway's identifier); other members are copied as they are.
   */
  actor(input: {
    clientID: string
    subject: SubjectTokenClaims
  }):
    | Promise<{ sub: string } & Record<string, string>>
    | ({ sub: string } & Record<string, string>)
  /**
   * The person's sign-in may have been ended (user, session or client
   * revoked) since the subject token was issued. Return true to refuse.
   */
  isRevoked?(subject: SubjectTokenClaims, req: Request): Promise<boolean>
  /** Longest life of an exchanged token in seconds. Default 15 minutes. */
  ttl?: number
}

export interface TokenExchangeDeps {
  options: TokenExchangeOptions
  resources?: ResourceIndicatorOptions
  /** Verify an access token's signature and issuer; throws when invalid. */
  verify(c: Context, token: string): Promise<SubjectTokenClaims>
  isJtiRevoked(jti: string): Promise<boolean>
  /** The authenticated client's id and allowed grants, or an error response. */
  authenticateClient(
    c: Context,
    form: FormData,
  ): Promise<{ clientID: string; grantTypes: string[] } | Response>
  mint(
    c: Context,
    value: {
      type: string
      properties: unknown
      subject: string
      clientID: string
      ttl: { access: number; refresh: number }
      authTime?: number
      amr?: string[]
      sid?: string
      resource: string
      scope?: string
      act: Record<string, string>
    },
  ): Promise<{ access: string; expiresIn: number }>
}

const error = (
  c: Context,
  code: string,
  description: string,
  status: 400 | 401 | 403 | 503 = 400,
) =>
  c.json({ error: code, error_description: description }, status, {
    "Cache-Control": "no-store",
  })

export async function handleTokenExchange(
  c: Context,
  form: FormData,
  deps: TokenExchangeDeps,
): Promise<Response> {
  // The gateway proves who it is before anything about the token is said
  const client = await deps.authenticateClient(c, form)
  if (client instanceof Response) return client
  if (!client.grantTypes.includes(TOKEN_EXCHANGE_GRANT))
    return error(
      c,
      "unauthorized_client",
      "Client not authorized for token exchange",
      403,
    )

  if (form.get("subject_token_type") !== ACCESS_TOKEN_TYPE)
    return error(c, "invalid_request", "Unsupported subject_token_type")
  const requestedType = form.get("requested_token_type")
  if (requestedType && requestedType !== ACCESS_TOKEN_TYPE)
    return error(c, "invalid_request", "Unsupported requested_token_type")
  if (form.get("actor_token") || form.get("actor_token_type"))
    return error(c, "invalid_request", "actor_token is not supported")
  const subjectToken = form.get("subject_token")
  if (typeof subjectToken !== "string" || !subjectToken)
    return error(c, "invalid_request", "Missing subject_token")

  // One target: `resource` (RFC 8707) or `audience` naming the same URI
  const resourceField = form.get("resource")
  const audienceField = form.get("audience")
  const resource =
    (typeof resourceField === "string" && resourceField) ||
    (typeof audienceField === "string" && audienceField) ||
    ""
  if (
    typeof resourceField === "string" &&
    typeof audienceField === "string" &&
    resourceField &&
    audienceField &&
    resourceField !== audienceField
  )
    return error(c, "invalid_target", "resource and audience differ")
  if (!resource || !deps.resources?.uris.includes(resource))
    return error(c, "invalid_target", "Unknown resource")

  let subject: SubjectTokenClaims
  try {
    subject = await deps.verify(c, subjectToken)
  } catch {
    return error(c, "invalid_grant", "Invalid subject_token")
  }
  if (
    (subject as { mode?: unknown }).mode !== "access" ||
    typeof subject.sub !== "string" ||
    typeof subject.type !== "string" ||
    typeof subject.exp !== "number"
  )
    return error(c, "invalid_grant", "Invalid subject_token")
  // An exchanged token is never exchanged again
  if ((subject as { act?: unknown }).act !== undefined)
    return error(c, "invalid_grant", "Invalid subject_token")
  const subjectAudience = Array.isArray(subject.aud)
    ? subject.aud.length === 1
      ? subject.aud[0]
      : undefined
    : subject.aud
  if (typeof subjectAudience !== "string")
    return error(c, "invalid_grant", "Invalid subject_token")
  if (
    !(await deps.options.policy({
      clientID: client.clientID,
      subjectAudience,
      resource,
    }))
  )
    return error(c, "invalid_target", "This exchange is not allowed")

  if (subject.jti && (await deps.isJtiRevoked(subject.jti)))
    return error(c, "invalid_grant", "Invalid subject_token")
  if (deps.options.isRevoked) {
    let revoked: boolean
    try {
      revoked = await deps.options.isRevoked(subject, c.req.raw)
    } catch {
      // Revocation state unknown: never mint on a guess
      return error(
        c,
        "temporarily_unavailable",
        "Please retry the exchange",
        503,
      )
    }
    if (revoked) return error(c, "invalid_grant", "Invalid subject_token")
  }

  // Scope: no wider than the subject token's, and only what the target offers
  const offered = new Set(deps.resources.scopes(resource))
  const narrowed = narrowScope(
    subject.scope,
    form.get("scope") as string | null,
  )
  if (!narrowed.ok)
    return error(c, "invalid_scope", "Scope is wider than the subject token's")
  const scope = scopeList(narrowed.scope)
    .filter((s) => offered.has(s))
    .join(" ")

  const now = Math.floor(Date.now() / 1000)
  const remaining = subject.exp - now
  if (remaining <= 0) return error(c, "invalid_grant", "Invalid subject_token")
  const ttl = Math.min(remaining, deps.options.ttl ?? 15 * 60)

  const act = await deps.options.actor({ clientID: client.clientID, subject })
  if (!act || typeof act.sub !== "string" || !act.sub)
    return error(c, "server_error" as never, "No actor", 503)

  const minted = await deps.mint(c, {
    type: subject.type,
    properties: subject.properties,
    subject: subject.sub,
    // The app the person granted access to, not the gateway
    clientID:
      typeof subject.client_id === "string" && subject.client_id
        ? subject.client_id
        : subjectAudience,
    ttl: { access: ttl, refresh: 0 },
    ...(typeof subject.auth_time === "number"
      ? { authTime: subject.auth_time * 1000 }
      : {}),
    ...(Array.isArray(subject.amr) ? { amr: subject.amr } : {}),
    ...(typeof subject.sid === "string" ? { sid: subject.sid } : {}),
    resource,
    ...(scope ? { scope } : {}),
    act,
  })
  return c.json(
    {
      access_token: minted.access,
      issued_token_type: ACCESS_TOKEN_TYPE,
      token_type: "Bearer",
      expires_in: minted.expiresIn,
      ...(scope ? { scope } : {}),
    },
    200,
    { "Cache-Control": "no-store" },
  )
}

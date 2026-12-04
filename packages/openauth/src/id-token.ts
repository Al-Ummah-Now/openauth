/**
 * OpenID Connect ID tokens (OIDC Core §2, §3.1.3.3, §12.2).
 *
 * The token endpoint returns an `id_token` next to the access token when the
 * grant's scope contains `openid`: on the authorization_code grant, and again
 * on the refresh_token grant with the same `iss`, `sub`, `aud`, `azp` and the
 * original `auth_time` (and no `nonce`). Other grants never get one.
 *
 * The token is signed with the issuer's active signing key (the same key and
 * `kid` as access tokens), so relying parties verify it with the JWKS.
 *
 * Profile claims are standard OIDC claims only, and only for the scopes that
 * were granted: `email` → email, email_verified; `profile` → name and the
 * other standard profile claims. Nothing else of the subject goes in.
 */
import { base64url } from "jose"
import { scopeList } from "./resource.js"

/** Seconds an ID token is valid when `idToken.ttl` is not set. */
export const DEFAULT_ID_TOKEN_TTL = 300

/** Standard claims each scope releases (OIDC Core §5.4). */
const SCOPE_CLAIMS = {
  email: ["email", "email_verified"],
  profile: [
    "name",
    "given_name",
    "family_name",
    "middle_name",
    "nickname",
    "preferred_username",
    "profile",
    "picture",
    "website",
    "gender",
    "birthdate",
    "zoneinfo",
    "locale",
    "updated_at",
  ],
} as const

/** Standard profile claims an ID token can carry. */
export interface IdTokenProfileClaims {
  email?: string
  email_verified?: boolean
  name?: string
  given_name?: string
  family_name?: string
  middle_name?: string
  nickname?: string
  preferred_username?: string
  profile?: string
  picture?: string
  website?: string
  gender?: string
  birthdate?: string
  zoneinfo?: string
  locale?: string
  /** Seconds since the epoch. */
  updated_at?: number
}

/** Input of {@link IdTokenOptions.claims}. */
export interface IdTokenClaimsInput {
  type: string
  properties: any
  subject: string
  clientID: string
  /** The granted scopes (always contains `openid`). */
  scopes: string[]
}

export interface IdTokenOptions {
  /** Lifetime of an ID token in seconds. Defaults to 300 (5 minutes). */
  ttl?: number
  /**
   * The person's standard profile claims (email, email_verified, name, …),
   * when the subject's properties don't hold them. Its values win over the
   * properties. Only the claims of the granted `email` / `profile` scopes are
   * used, whatever it returns; an error adds none.
   */
  claims?: (
    input: IdTokenClaimsInput,
  ) =>
    | Promise<IdTokenProfileClaims | undefined>
    | IdTokenProfileClaims
    | undefined
}

/** True when the space-separated scope contains `openid`. */
export function wantsIdToken(scope: unknown): scope is string {
  return typeof scope === "string" && scopeList(scope).includes("openid")
}

/** `idToken.ttl` as whole seconds, at least one. */
export function idTokenTtl(options: IdTokenOptions | undefined): number {
  const ttl = options?.ttl
  if (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl < 1)
    return DEFAULT_ID_TOKEN_TTL
  return Math.floor(ttl)
}

function validClaim(name: string, value: unknown): boolean {
  if (name === "email_verified") return typeof value === "boolean"
  if (name === "updated_at")
    return typeof value === "number" && Number.isFinite(value)
  return typeof value === "string" && value.length > 0
}

/**
 * The profile claims for the granted scopes: from the subject's properties
 * (`email`, `email_verified` or `emailVerified`, `name`, …) overlaid with what
 * the `claims` hook returns. Wrongly typed values are dropped.
 */
export async function profileClaims(
  options: IdTokenOptions | undefined,
  input: IdTokenClaimsInput,
): Promise<IdTokenProfileClaims> {
  const allowed: string[] = []
  for (const scope of input.scopes) {
    if (scope === "email" || scope === "profile")
      allowed.push(...SCOPE_CLAIMS[scope])
  }
  if (!allowed.length) return {}

  const props =
    input.properties && typeof input.properties === "object"
      ? (input.properties as Record<string, unknown>)
      : {}
  const source: Record<string, unknown> = {}
  for (const name of allowed) {
    if (Object.hasOwn(props, name)) source[name] = props[name]
  }
  if (
    source.email_verified === undefined &&
    Object.hasOwn(props, "emailVerified")
  )
    source.email_verified = props.emailVerified

  if (options?.claims) {
    try {
      const extra = await options.claims(input)
      if (extra && typeof extra === "object") {
        for (const name of allowed) {
          if (Object.hasOwn(extra, name))
            source[name] = (extra as Record<string, unknown>)[name]
        }
      }
    } catch (err) {
      console.error(
        "idToken.claims failed; the ID token has no profile claims from it",
        err instanceof Error ? err.message : String(err),
      )
    }
  }

  const out: Record<string, unknown> = {}
  for (const name of allowed) {
    if (validClaim(name, source[name])) out[name] = source[name]
  }
  return out as IdTokenProfileClaims
}

const HASH_FOR_ALG: Record<string, string> = {
  "256": "SHA-256",
  "384": "SHA-384",
  "512": "SHA-512",
}

/**
 * `at_hash` (OIDC Core §3.1.3.6): the left half of the hash of the access
 * token, with the hash of the ID token's `alg`, base64url-encoded. Undefined
 * for an algorithm without a SHA-2 size suffix.
 */
export async function accessTokenHash(
  accessToken: string,
  alg: string,
): Promise<string | undefined> {
  const hash = HASH_FOR_ALG[alg.slice(-3)]
  if (!hash) return undefined
  const digest = new Uint8Array(
    await crypto.subtle.digest(hash, new TextEncoder().encode(accessToken)),
  )
  return base64url.encode(digest.slice(0, digest.length / 2))
}

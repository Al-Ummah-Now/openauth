/**
 * Resource indicators (RFC 8707) and the scopes a person's token carries.
 *
 * A client names the API it wants a token for with `resource` on `/authorize`
 * (and may repeat it on `/token`). The issuer accepts only the canonical URIs
 * it is configured with, and the access token's `aud` is that URI instead of
 * the client id. The requested `scope` is checked against the scopes the
 * resource offers, kept on the code and the refresh token, and written to
 * every access token of the grant as the `scope` claim.
 *
 * Without a `resource` nothing changes: `aud` is the client id and a
 * requested scope is passed through as it was asked for.
 */

/** OpenID and refresh scopes: allowed with any resource, never resource scopes. */
export const IDENTITY_SCOPES: readonly string[] = [
  "openid",
  "profile",
  "email",
  "offline_access",
]

export interface ResourceIndicatorOptions {
  /** Canonical resource URIs, compared exactly (scheme, host, path). */
  uris: readonly string[]
  /** The scopes a token for `resource` may carry, besides {@link IDENTITY_SCOPES}. */
  scopes(resource: string): readonly string[]
  /**
   * Scopes granted when the request names none of the resource's scopes.
   * Defaults to none: the token then carries only identity scopes.
   */
  defaultScopes?(resource: string): readonly string[]
  /**
   * Clients that must name a resource. A client whose tokens are only good
   * for a resource server (third-party agents, CLIs) should never get a token
   * whose `aud` is its own id.
   */
  required?(clientID: string): boolean | Promise<boolean>
}

export type ResourceGrant =
  | { ok: true; resource?: string; scope?: string }
  | {
      ok: false
      error: "invalid_target" | "invalid_scope"
      description: string
    }

/** Space-separated scope string to a list without duplicates, in order. */
export function scopeList(scope: string | undefined | null): string[] {
  if (!scope) return []
  return [...new Set(scope.split(" ").filter(Boolean))]
}

/**
 * What a request for `resource` and `scope` is granted, or why it is refused.
 * `resources` absent: resource indicators are off and any `resource` is an
 * unknown target.
 */
export async function resolveResourceGrant(
  resources: ResourceIndicatorOptions | undefined,
  input: {
    clientID: string
    resource?: string | null
    /** All `resource` values of the request; only one is supported. */
    resourceCount?: number
    scope?: string | null
  },
): Promise<ResourceGrant> {
  const resource = input.resource || undefined
  const scope = input.scope || undefined
  if ((input.resourceCount ?? (resource ? 1 : 0)) > 1)
    return {
      ok: false,
      error: "invalid_target",
      description: "Only one resource can be requested",
    }
  if (!resource) {
    if (resources?.required && (await resources.required(input.clientID)))
      return {
        ok: false,
        error: "invalid_target",
        description: "This client must name a resource",
      }
    return { ok: true, ...(scope ? { scope: scopeList(scope).join(" ") } : {}) }
  }
  if (!resources || !resources.uris.includes(resource))
    return {
      ok: false,
      error: "invalid_target",
      description: "Unknown resource",
    }
  const offered = new Set(resources.scopes(resource))
  const requested = scopeList(scope)
  const denied = requested.filter(
    (s) => !offered.has(s) && !IDENTITY_SCOPES.includes(s),
  )
  if (denied.length)
    return {
      ok: false,
      error: "invalid_scope",
      description: `Scope(s) not offered by this resource: ${denied.join(" ")}`,
    }
  const granted = requested.some((s) => offered.has(s))
    ? requested
    : [
        ...requested,
        ...(resources.defaultScopes?.(resource) ?? []).filter((s) =>
          offered.has(s),
        ),
      ]
  const list = [...new Set(granted)]
  return {
    ok: true,
    resource,
    ...(list.length ? { scope: list.join(" ") } : {}),
  }
}

/**
 * A narrower scope asked for on a later request (refresh, token exchange):
 * every scope must already be granted. Returns the scope to use, or undefined
 * when the request is wider than the grant.
 */
export function narrowScope(
  granted: string | undefined,
  requested: string | undefined | null,
): { ok: true; scope?: string } | { ok: false } {
  if (!requested) return { ok: true, ...(granted ? { scope: granted } : {}) }
  const have = new Set(scopeList(granted))
  const asked = scopeList(requested)
  if (asked.some((s) => !have.has(s))) return { ok: false }
  return { ok: true, scope: asked.join(" ") }
}

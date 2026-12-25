/**
 * The `issuer` create an OpentAuth server, a [Hono](https://hono.dev) app that's
 * designed to run anywhere.
 *
 * The `issuer` function requires a few things:
 *
 * ```ts title="issuer.ts"
 * import { issuer } from "@openauthjs/openauth"
 *
 * const app = issuer({
 *   providers: { ... },
 *   storage,
 *   subjects,
 *   success: async (ctx, value) => { ... }
 * })
 * ```
 *
 * #### Add providers
 *
 * You start by specifying the auth providers you are going to use. Let's say you want your users
 * to be able to authenticate with GitHub and with their email and password.
 *
 * ```ts title="issuer.ts"
 * import { GithubProvider } from "@openauthjs/openauth/provider/github"
 * import { PasswordProvider } from "@openauthjs/openauth/provider/password"
 *
 * const app = issuer({
 *   providers: {
 *     github: GithubProvider({
 *       // ...
 *     }),
 *     password: PasswordProvider({
 *       // ...
 *     }),
 *   },
 * })
 * ```
 *
 * #### Handle success
 *
 * The `success` callback receives the payload when a user completes a provider's auth flow.
 *
 * ```ts title="issuer.ts"
 * const app = issuer({
 *   providers: { ... },
 *   subjects,
 *   async success(ctx, value) {
 *     let userID
 *     if (value.provider === "password") {
 *       console.log(value.email)
 *       userID = ... // lookup user or create them
 *     }
 *     if (value.provider === "github") {
 *       console.log(value.tokenset.access)
 *       userID = ... // lookup user or create them
 *     }
 *     return ctx.subject("user", {
 *       userID
 *     })
 *   }
 * })
 * ```
 *
 * Once complete, the `issuer` issues the access tokens that a client can use. The `ctx.subject`
 * call is what is placed in the access token as a JWT.
 *
 * #### Define subjects
 *
 * You define the shape of these in the `subjects` field.
 *
 * ```ts title="subjects.ts"
 * import { object, string } from "valibot"
 * import { createSubjects } from "@openauthjs/openauth/subject"
 *
 * const subjects = createSubjects({
 *   user: object({
 *     userID: string()
 *   })
 * })
 * ```
 *
 * It's good to place this in a separate file since this'll be used in your client apps as well.
 *
 * ```ts title="issuer.ts"
 * import { subjects } from "./subjects.js"
 *
 * const app = issuer({
 *   providers: { ... },
 *   subjects,
 *   // ...
 * })
 * ```
 *
 * #### Deploy
 *
 * Since `issuer` is a Hono app, you can deploy it anywhere Hono supports.
 *
 * <Tabs>
 *   <TabItem label="Node">
 *   ```ts title="issuer.ts"
 *   import { serve } from "@hono/node-server"
 *
 *   serve(app)
 *   ```
 *   </TabItem>
 *   <TabItem label="Lambda">
 *   ```ts title="issuer.ts"
 *   import { handle } from "hono/aws-lambda"
 *
 *   export const handler = handle(app)
 *   ```
 *   </TabItem>
 *   <TabItem label="Bun">
 *   ```ts title="issuer.ts"
 *   export default app
 *   ```
 *   </TabItem>
 *   <TabItem label="Workers">
 *   ```ts title="issuer.ts"
 *   export default app
 *   ```
 *   </TabItem>
 * </Tabs>
 *
 * @packageDocumentation
 */
import { parseInstallId } from "./session/token-id.js"
import { Provider, ProviderOptions } from "./provider/provider.js"
import { SubjectPayload, SubjectSchema } from "./subject.js"
import { Hono } from "hono/tiny"
import { handle as awsHandle } from "hono/aws-lambda"
import { Context } from "hono"
import { deleteCookie, getCookie, setCookie } from "hono/cookie"
import type { v1 } from "@standard-schema/spec"

/**
 * Sets the subject payload in the JWT token and returns the response.
 *
 * ```ts
 * ctx.subject("user", {
 *   userID
 * })
 * ```
 */
export interface OnSuccessResponder<
  T extends { type: string; properties: any },
> {
  /**
   * The `type` is the type of the subject, that was defined in the `subjects` field.
   *
   * The `properties` are the properties of the subject. This is the shape of the subject that
   * you defined in the `subjects` field.
   */
  subject<Type extends T["type"]>(
    type: Type,
    properties: Extract<T, { type: Type }>["properties"],
    opts?: {
      ttl?: {
        access?: number
        refresh?: number
      }
      subject?: string
      /**
       * How the user authenticated (RFC 8176 `amr`): written to the access
       * token. Defaults to what the provider reported.
       */
      amr?: string[]
      /**
       * Session id (`sid`) of this sign-in, see `sessionTokenId`: kept on the
       * code and refresh token and written to every access token, so the
       * application can revoke one device's sign-in.
       */
      sid?: string
    },
  ): Promise<Response>
}

/**
 * @internal
 */
/**
 * Context key of a native passkey sign-in's authorization (see
 * native-passkey.ts). The enterprise issuer reads it to skip the browser
 * session.
 * @internal
 */
export const NATIVE_AUTHORIZATION_KEY = "nativeAuthorization"

export interface AuthorizationState {
  redirect_uri: string
  response_type: string
  state: string
  client_id: string
  audience?: string
  /** Granted scope (space-separated), see `resources`. */
  scope?: string
  /** RFC 8707 resource the token is for: its `aud`. */
  resource?: string
  /** OIDC `nonce` of the request: echoed in the ID token. */
  nonce?: string
  pkce?: {
    challenge: string
    method: "S256"
  }
  /**
   * The flow id this authorization belongs to (see `flow.ts`). Set on the
   * legacy `authorization` cookie so it is only used by its own tab.
   */
  flow?: string
}

/** The scope and resource of an authorization, for its code and tokens. */
export function grantFields(authorization: {
  scope?: string
  resource?: string
}): { scope?: string; resource?: string } {
  return {
    ...(authorization.scope ? { scope: authorization.scope } : {}),
    ...(authorization.resource ? { resource: authorization.resource } : {}),
  }
}

/**
 * An OAuth error sent back to the client's redirect_uri, with `state` and
 * (RFC 9207) `iss`.
 */
export function errorRedirectUrl(
  redirectURI: string,
  error: { error: string; description: string },
  state: string | undefined,
  iss: string | undefined,
): string {
  const url = new URL(redirectURI)
  url.searchParams.set("error", error.error)
  url.searchParams.set("error_description", error.description)
  if (state) url.searchParams.set("state", state)
  if (iss) url.searchParams.set("iss", iss)
  return url.toString()
}

/**
 * @internal
 */
export type Prettify<T> = {
  [K in keyof T]: T[K]
} & {}

import {
  MissingParameterError,
  OauthError,
  UnknownStateError,
} from "./error.js"
import { compactDecrypt, CompactEncrypt, jwtVerify, SignJWT } from "jose"
import {
  extraAccessTokenClaims,
  type AccessTokenClaims,
} from "./access-token-claims.js"
import { Storage, StorageAdapter } from "./storage/storage.js"
import {
  activeSigningKey,
  encryptionKeys,
  type KeyPair,
  keyState,
  legacySigningKeys,
  signingKeys,
  verificationKeys,
} from "./keys.js"
import { authorizationServerMetadata } from "./discovery.js"
import {
  resolveResourceGrant,
  narrowScope,
  scopeList,
  type ResourceIndicatorOptions,
} from "./resource.js"
import {
  accessTokenHash,
  idTokenTtl,
  profileClaims,
  wantsIdToken,
  type IdTokenOptions,
} from "./id-token.js"
import {
  handleTokenExchange,
  TOKEN_EXCHANGE_GRANT,
  type SubjectTokenClaims,
  type TokenExchangeOptions,
} from "./token-exchange.js"
import { validatePKCE } from "./pkce.js"
import {
  type AuthorizationCodePayload,
  type CodeGrant,
  consumeAuthorizationCode,
  isRefreshFamilyRevoked,
  redeemAuthorizationCode,
  revokeRefreshFamily,
  storeAuthorizationCode,
  usedCodeKey,
} from "./authorization-code.js"
import {
  type RefreshTokenPayload,
  loadRefreshToken,
  markRefreshTokenUsed,
  refreshKey,
  removeAllRefreshTokens,
  removeRefreshToken,
  storeRefreshToken,
} from "./refresh-token.js"
import { clientRequiresPkce, isAllowedRedirectScheme } from "./client/native.js"
import {
  DEVICE_CODE_GRANT,
  registerDeviceFlow,
  type DeviceFlowOptions,
} from "./device.js"
import { Select } from "./ui/select.js"
import type { Theme } from "./ui/theme.js"
import {
  RESOLVED_THEME_KEY,
  renderOptions,
  type RenderOptions,
} from "./ui/render.js"
import { RestartPage } from "./ui/restart.js"
import { inheritForwarded } from "./forward.js"
import {
  registerNativePasskey,
  type NativeAuthorization,
  type NativePasskeyOptions,
} from "./native-passkey.js"
import {
  FLOW_BIND_COOKIE,
  FLOW_COMPLETED_TTL,
  FLOW_PARAM,
  FLOW_RECORD_VERSION,
  type FlowRecord,
  bindingHash,
  flowKey,
  isBindSecret,
  isFlowId,
  localeHintFor,
  newBindSecret,
  newFlowId,
  restartUrlFor,
} from "./flow.js"
import { timingSafeCompare } from "./random.js"

/** Key in a provider-state cookie naming the flow it was written for. */
const PROVIDER_FLOW_TAG = "__oaflow"
import { getRelativeUrl, isDomainMatch, lazy } from "./util.js"
import { DynamoStorage } from "./storage/dynamo.js"
import { MemoryStorage } from "./storage/memory.js"
import { cors } from "hono/cors"
import type { D1Database } from "@cloudflare/workers-types"
import { ClientD1Adapter } from "./client/client-d1-adapter.js"
import { ClientAuthenticator } from "./client/authenticator.js"
import { AuditService, type TokenUsageEvent } from "./services/audit.js"
import { RevocationService } from "./revocation.js"
import {
  TOKEN_LIMITS,
  TOKEN_LOOKUP_LIMITS,
  validFormFields,
  validScopeString,
  validScopeToken,
} from "./request-input.js"
import { validateScopes, parseScopes, generateM2MToken } from "./m2m/index.js"
import type { M2MConfig } from "./m2m/types.js"

/** @internal */
export const aws = awsHandle

export interface IssuerInput<
  Providers extends Record<string, Provider<any>>,
  Subjects extends SubjectSchema,
  Result = {
    [key in keyof Providers]: Prettify<
      {
        provider: key
      } & (Providers[key] extends Provider<infer T> ? T : {})
    >
  }[keyof Providers],
> {
  /**
   * The shape of the subjects that you want to return.
   *
   * @example
   *
   * ```ts title="issuer.ts"
   * import { object, string } from "valibot"
   * import { createSubjects } from "@openauthjs/openauth/subject"
   *
   * issuer({
   *   subjects: createSubjects({
   *     user: object({
   *       userID: string()
   *     })
   *   })
   *   // ...
   * })
   * ```
   */
  subjects: Subjects
  /**
   * The storage adapter that you want to use.
   *
   * @example
   * ```ts title="issuer.ts"
   * import { DynamoStorage } from "@openauthjs/openauth/storage/dynamo"
   *
   * issuer({
   *   storage: DynamoStorage()
   *   // ...
   * })
   * ```
   */
  storage?: StorageAdapter
  /**
   * The providers that you want your OpenAuth server to support.
   *
   * @example
   *
   * ```ts title="issuer.ts"
   * import { GithubProvider } from "@openauthjs/openauth/provider/github"
   *
   * issuer({
   *   providers: {
   *     github: GithubProvider()
   *   }
   * })
   * ```
   *
   * The key is just a string that you can use to identify the provider. It's passed back to
   * the `success` callback.
   *
   * You can also specify multiple providers.
   *
   * ```ts
   * {
   *   providers: {
   *     github: GithubProvider(),
   *     google: GoogleProvider()
   *   }
   * }
   * ```
   */
  providers: Providers
  /**
   * The theme you want to use for the UI.
   *
   * This includes the UI the user sees when selecting a provider. And the `PasswordUI` and
   * `CodeUI` that are used by the `PasswordProvider` and `CodeProvider`.
   *
   * @example
   * ```ts title="issuer.ts"
   * import { THEME_SST } from "@openauthjs/openauth/ui/theme"
   *
   * issuer({
   *   theme: THEME_SST
   *   // ...
   * })
   * ```
   *
   * Or define your own.
   *
   * ```ts title="issuer.ts"
   * import type { Theme } from "@openauthjs/openauth/ui/theme"
   *
   * const MY_THEME: Theme = {
   *   // ...
   * }
   *
   * issuer({
   *   theme: MY_THEME
   *   // ...
   * })
   * ```
   */
  theme?: Theme
  /**
   * Fixed issuer URL, e.g. `https://auth.example.com`.
   *
   * When set, it is used as the `iss` claim of issued tokens, in the
   * `/.well-known/oauth-authorization-server` document and when verifying
   * tokens. Request-derived values (Host, `X-Forwarded-Host`,
   * `X-Forwarded-Proto`, `X-Forwarded-Port`) are then ignored for the issuer
   * and for the default redirect_uri allow check.
   *
   * When not set, the issuer is derived from the request URL and forwarded
   * headers (legacy behavior).
   */
  issuer?: string
  /**
   * Where developers read about this server: `service_documentation` in the
   * discovery documents (RFC 8414). Left out when not set.
   */
  documentation?: string
  /**
   * Extra top-level claims for a person's access tokens, computed at the
   * sign-in and at each refresh. Machine tokens (`client_credentials`) never
   * get them. Never stored, never part of the subject. A standard claim can't
   * be set, and an error adds none.
   */
  accessTokenClaims?: AccessTokenClaims
  /**
   * Enable the device authorization grant (RFC 8628) for clients registered
   * in `clientDb` with the `urn:ietf:params:oauth:grant-type:device_code`
   * grant. Adds `/device_authorization`, `/activate` (en/ar) and the grant
   * on `/token`. Requires `clientDb`.
   */
  device?: DeviceFlowOptions
  /**
   * Native passkey sign-in (`/native/passkey/options` and `/verify`): native
   * apps run the WebAuthn ceremony with the platform API and get an
   * authorization code to exchange at `/token` with PKCE. See
   * `native-passkey.ts`.
   */
  nativePasskey?: NativePasskeyOptions
  /**
   * PKCE policy. Only `S256` is ever accepted.
   */
  pkce?: {
    /**
     * Require PKCE on `/authorize` (response_type=code) for clients that are
     * registered in `clientDb` without a client secret (public clients).
     * Confidential clients and clients not registered in `clientDb` are not
     * affected.
     * @default false
     */
    requireForPublicClients?: boolean
    /**
     * Require PKCE or client authentication on every authorization code
     * exchange: a code issued without PKCE is only redeemed by a client that
     * authenticates (client_secret). Turn on once every client sends PKCE.
     * Independently of this flag, client credentials that are presented must
     * be valid.
     * @default false
     */
    requireForCodeExchange?:
      boolean | readonly string[] | ((clientId: string) => boolean)
  }
  /**
   * Confidential clients that must authenticate with their client secret
   * (HTTP Basic or `client_secret` in the form) on the authorization_code and
   * refresh_token grants, PKCE or not. A stolen code or refresh token is then
   * useless without the secret. List a client once every consumer of it
   * sends its secret. Needs `clientDb`.
   */
  requireClientAuthentication?:
    readonly string[] | ((clientId: string) => boolean)
  /**
   * Set the TTL, in seconds, for access and refresh tokens.
   *
   * @example
   * ```ts
   * {
   *   ttl: {
   *     access: 60 * 60 * 24 * 30,
   *     refresh: 60 * 60 * 24 * 365
   *   }
   * }
   * ```
   */
  ttl?: {
    /**
     * Interval in seconds where the access token is valid.
     * @default 30d
     */
    access?: number
    /**
     * Interval in seconds where the refresh token is valid.
     * @default 1y
     */
    refresh?: number
    /**
     * Interval in seconds where refresh token reuse is allowed. This helps mitigrate
     * concurrency issues.
     * @default 120s
     */
    reuse?: number
    /**
     * Interval in seconds to retain refresh tokens for reuse detection.
     * @default 0s
     */
    retention?: number
    /**
     * Interval in seconds an authorization code stays redeemable.
     * @default 60
     * At most 600 (RFC 6749 §4.1.2).
     */
    code?: number
  }
  /**
   * Optionally, configure the UI that's displayed when the user visits the root URL of the
   * of the OpenAuth server.
   *
   * ```ts title="issuer.ts"
   * import { Select } from "@openauthjs/openauth/ui/select"
   *
   * issuer({
   *   select: Select({
   *     providers: {
   *       github: { hide: true },
   *       google: { display: "Google" }
   *     }
   *   })
   *   // ...
   * })
   * ```
   *
   * @default Select()
   */
  select?(providers: Record<string, string>, req: Request): Promise<Response>
  /**
   * @internal
   */
  start?(req: Request): Promise<void>
  /**
   * The success callback that's called when the user completes the flow.
   *
   * This is called after the user has been redirected back to your app after the OAuth flow.
   *
   * @example
   * ```ts
   * {
   *   success: async (ctx, value) => {
   *     let userID
   *     if (value.provider === "password") {
   *       console.log(value.email)
   *       userID = ... // lookup user or create them
   *     }
   *     if (value.provider === "github") {
   *       console.log(value.tokenset.access)
   *       userID = ... // lookup user or create them
   *     }
   *     return ctx.subject("user", {
   *       userID
   *     })
   *   },
   *   // ...
   * }
   * ```
   */
  success(
    response: OnSuccessResponder<SubjectPayload<Subjects>>,
    input: Result,
    req: Request,
    c?: Context,
  ): Promise<Response>
  /**
   * Render the response for an unrecoverable sign-in state. Defaults to a
   * friendly, localized "Start sign-in again" page (see `restart`).
   */
  error?(
    error: UnknownStateError,
    req: Request,
    render?: RenderOptions,
  ): Promise<Response>
  /**
   * Called with every unexpected error (not an OauthError) that ends a sign-in:
   * the browser returns to the app with `error=server_error` and no details, so
   * this is where the host learns the cause. A throw is ignored.
   */
  onFlowError?(error: unknown, req: Request): void
  /**
   * The friendly page shown when a sign-in can't be resumed links back to the
   * app that started it (origin of the flow's redirect_uri). When that client
   * is unknown (e.g. a bookmarked `/password/authorize`), it links here.
   */
  restart?: {
    /** e.g. `https://app.example.com`. Defaults to `/`. */
    fallbackUrl?: string
  }
  /**
   * Override the logic for whether a client request is allowed to call the issuer.
   *
   * By default, it uses the following:
   *
   * - Allow if the `redirectURI` is localhost.
   * - Compare `redirectURI` to the request's hostname or the `x-forwarded-host` header. If they
   *   are from the same sub-domain level, then allow.
   *
   * @example
   * ```ts
   * {
   *   allow: async (input, req) => {
   *     // Allow all clients
   *     return true
   *   }
   * }
   * ```
   */
  allow?(
    input: {
      clientID: string
      redirectURI: string
      audience?: string
    },
    req: Request,
    c?: Context,
  ): Promise<boolean>
  /**
   * D1 database for client credentials (optional).
   * If provided, enables client authentication for confidential clients.
   *
   * @example
   * ```ts
   * issuer({
   *   clientDb: env.AUTH_DB,
   *   // ... other config
   * })
   * ```
   */
  clientDb?: D1Database
  /**
   * Audit configuration for token usage logging (optional).
   * Provides async, non-blocking audit logging to D1.
   *
   * @example
   * ```ts
   * issuer({
   *   audit: {
   *     service: new AuditService({ database: env.AUTH_DB }),
   *     hooks: {
   *       onTokenGenerated: true,
   *       onTokenRefreshed: true,
   *       onTokenRevoked: true,
   *       onTokenReused: true
   *     }
   *   }
   * })
   * ```
   */
  audit?: {
    service: AuditService
    hooks?: {
      onTokenGenerated?: boolean
      onTokenRefreshed?: boolean
      onTokenRevoked?: boolean
      onTokenReused?: boolean
    }
  }
  /**
   * CORS configuration for cross-origin requests (optional).
   * Applies globally to all endpoints.
   *
   * @example
   * ```ts
   * issuer({
   *   cors: {
   *     origins: env.ALLOWED_ORIGINS.split(','),
   *     credentials: true
   *   }
   * })
   * ```
   */
  cors?: {
    origins: string[]
    credentials?: boolean
    methods?: string[]
    headers?: string[]
    maxAge?: number
  }
  /**
   * M2M (Machine-to-Machine) authentication configuration (optional).
   * Enables OAuth 2.0 Client Credentials Grant (RFC 6749 Section 4.4).
   *
   * Requires `clientDb` to be configured for client authentication.
   *
   * @example
   * ```ts
   * issuer({
   *   clientDb: env.AUTH_DB,
   *   m2m: {
   *     ttl: 3600, // 1 hour token lifetime
   *     includeTenantId: true
   *   }
   * })
   * ```
   */
  m2m?: M2MConfig
  /**
   * Called on every refresh grant, before the refresh token is spent, to
   * recompute the subject's claims. Without it a refreshed access token
   * carries the properties frozen at sign-in for the refresh token's whole
   * life (a revoked role stays, a granted one never arrives).
   *
   * - `{ properties }`: the new access token and the rotated refresh token
   *   carry these properties.
   * - `{ revoke: true }`: the user may no longer refresh (deleted, suspended):
   *   the token's family is revoked and the client gets `invalid_grant`.
   * - throwing: the claims could not be read. The client gets a retryable
   *   `503 temporarily_unavailable` and the refresh token stays unspent; stale
   *   claims are never served.
   */
  refresh?: RefreshHook
  /**
   * Resource indicators (RFC 8707): the APIs a client may ask a token for
   * with `resource`, and the scopes each offers. The token's `aud` is then
   * the resource, and its `scope` claim the granted scope.
   */
  resources?: ResourceIndicatorOptions
  /**
   * Token exchange (RFC 8693): a confidential client registered with the
   * `urn:ietf:params:oauth:grant-type:token-exchange` grant trades a person's
   * access token for one to another resource. Requires `clientDb` and
   * `resources`. See token-exchange.ts.
   */
  tokenExchange?: TokenExchangeOptions
  /**
   * Called before an authorization code (or implicit token) is issued to a
   * client. Return a response (a consent page) to show it instead; return
   * undefined to issue the code. The consent page sends the person back to
   * `/authorize` once they agree.
   */
  consent?: ConsentHook
  /**
   * Advertise `client_id_metadata_document_supported` (OAuth Client ID
   * Metadata Documents): the host resolves URL client ids itself.
   */
  clientIdMetadataDocuments?: boolean
  /** `scopes_supported` in the discovery documents. Left out when not set. */
  scopesSupported?: readonly string[]
  /**
   * OpenID Connect ID tokens. When the granted scope contains `openid`, the
   * authorization_code and refresh_token grants also return an `id_token`
   * signed with the access tokens' key. See id-token.ts.
   */
  idToken?: IdTokenOptions
}

/** What {@link IssuerInput.consent} decides on. */
export interface ConsentInput {
  clientID: string
  redirectURI: string
  scope?: string
  resource?: string
  /** The subject id the code will be issued for. */
  subject: string
  type: string
  properties: any
  /** All parameters of the authorization, to send the person back. */
  authorization: AuthorizationState
}

export type ConsentHook = (
  input: ConsentInput,
  req: Request,
  ctx: Context,
) => Promise<Response | undefined>

/** Input of {@link IssuerInput.refresh}: the refresh token being redeemed. */
export interface RefreshHookInput {
  type: string
  properties: any
  subject: string
  clientID: string
  /** Session id of the sign-in (browser sign-ins only). */
  sid?: string
  /** Native app install id sent at the code exchange (`install_id`). */
  installId?: string
  /** When the user signed in (ms), if recorded. */
  authTime?: number
}

/** Result of {@link IssuerInput.refresh}. */
export type RefreshHookResult =
  { properties: any; revoke?: undefined } | { revoke: true; reason?: string }

export type RefreshHook = (
  input: RefreshHookInput,
  req: Request,
  ctx: Context,
) => Promise<RefreshHookResult>

/**
 * Create an OpenAuth server, a Hono app.
 */
export function issuer<
  Providers extends Record<string, Provider<any>>,
  Subjects extends SubjectSchema,
  Result = {
    [key in keyof Providers]: Prettify<
      {
        provider: key
      } & (Providers[key] extends Provider<infer T> ? T : {})
    >
  }[keyof Providers],
>(input: IssuerInput<Providers, Subjects, Result>) {
  // Default TTL constants (in seconds)
  const DEFAULT_ACCESS_TOKEN_TTL = 60 * 60 * 24 * 30 // 30 days
  const DEFAULT_REFRESH_TOKEN_TTL = 60 * 60 * 24 * 365 // 1 year
  // Concurrent refreshes of one token (several tabs, a retried request) within
  // this window get the same next token. Kept above KV's ~60 s read staleness
  // so tokens stored before the atomic store existed are not misread as reuse.
  const DEFAULT_REFRESH_REUSE_WINDOW = 120 // seconds
  const DEFAULT_REFRESH_RETENTION = 0 // No retention
  // Seconds; `ttl.code` raises it (at most 10 minutes, RFC 6749 §4.1.2)
  const AUTHORIZATION_CODE_TTL = Math.min(
    Math.max(input.ttl?.code ?? 60, 1),
    600,
  )
  const AUTHORIZATION_COOKIE_TTL = 60 * 60 * 24 // 24 hours

  const error =
    input.error ??
    async function (
      err: UnknownStateError,
      req: Request,
      render?: RenderOptions,
    ) {
      return unknownStateResponse(
        err,
        req,
        input.restart?.fallbackUrl,
        render?.theme,
      )
    }
  const configuredIssuer = normalizeIssuer(input.issuer)
  const ttlAccess = input.ttl?.access ?? DEFAULT_ACCESS_TOKEN_TTL

  /**
   * RFC 8176 `amr` for a provider that reports none: password → pwd, email
   * code → otp, passkey → passkey, anything else (OAuth/OIDC) → fed.
   */
  function defaultAmr(providerKey: string | undefined): string[] {
    const type = providerKey ? input.providers[providerKey]?.type : undefined
    if (type === "password") return ["pwd"]
    if (type === "code") return ["otp"]
    if (type === "passkey") return ["passkey"]
    return ["fed"]
  }
  const ttlRefresh = input.ttl?.refresh ?? DEFAULT_REFRESH_TOKEN_TTL
  const ttlRefreshReuse = input.ttl?.reuse ?? DEFAULT_REFRESH_REUSE_WINDOW
  const ttlRefreshRetention = input.ttl?.retention ?? DEFAULT_REFRESH_RETENTION
  const select = lazy(() => input.select ?? Select())
  const allow = lazy(
    () =>
      input.allow ??
      (async (input: any, req: Request) => {
        const parsed = new URL(input.redirectURI)
        // The domain rule only applies to web redirects
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
          return false
        const redir = parsed.hostname
        if (redir === "localhost" || redir === "127.0.0.1") {
          return true
        }
        // When a fixed issuer is configured, never trust X-Forwarded-Host
        const forwarded = configuredIssuer
          ? undefined
          : req.headers.get("x-forwarded-host")
        const host = forwarded
          ? new URL(`https://${forwarded}`).hostname
          : new URL(req.url).hostname

        return isDomainMatch(redir, host)
      }),
  )

  let storage = input.storage
  if (process.env.OPENAUTH_STORAGE) {
    const parsed = JSON.parse(process.env.OPENAUTH_STORAGE)
    if (parsed.type === "dynamo") storage = DynamoStorage(parsed.options)
    if (parsed.type === "memory") storage = MemoryStorage()
    if (parsed.type === "cloudflare")
      throw new Error(
        "Cloudflare storage cannot be configured through env because it requires bindings.",
      )
  }
  if (!storage)
    throw new Error(
      "Store is not configured. Either set the `storage` option or set `OPENAUTH_STORAGE` environment variable.",
    )
  const flowStorage: StorageAdapter = storage
  // Not memoized per issuer: a long-lived issuer must see rotated keys. The
  // key loaders cache per storage scope (KEY_CACHE_TTL_MS) instead.
  const allSigning = () =>
    Promise.all([signingKeys(storage), legacySigningKeys(storage)]).then(
      ([a, b]) => [...a, ...b],
    )
  // Chosen per call: a pending key starts signing at its activation time
  const signingKey = () => allSigning().then((all) => activeSigningKey(all))
  /**
   * The public key a token names in its kid, among the keys that are not
   * retired (rotation overlap: the previous key's tokens still verify).
   * Tokens without a kid were signed by the active key.
   */
  const pickVerifyKey = (
    all: Awaited<ReturnType<typeof allSigning>>,
    header: { kid?: string },
  ) => {
    if (!header.kid) return activeSigningKey(all).public
    const key = verificationKeys(all).find((k) => k.id === header.kid)
    if (!key) throw new Error("Token signed by an unknown or retired key")
    return key.public
  }
  const verifyKey = async (header: { kid?: string }) =>
    pickVerifyKey(await allSigning(), header)
  // Kept once loaded. A load that failed or is still running is never kept: it
  // belongs to one request, and the next one must be able to load the key.
  let encryption: KeyPair | undefined
  const encryptionKey = async () =>
    (encryption ??= (await encryptionKeys(storage))[0])

  // Initialize client authentication if clientDb is provided
  let clientAuthenticator: ClientAuthenticator | undefined
  let clientAdapter: ClientD1Adapter | undefined
  if (input.clientDb) {
    clientAdapter = new ClientD1Adapter(input.clientDb)
    clientAuthenticator = new ClientAuthenticator({
      adapter: clientAdapter,
    })
  }

  // Token exchange (RFC 8693) needs registered confidential clients and
  // resource indicators to name the target
  const tokenExchangeOn = !!(
    input.tokenExchange &&
    input.resources &&
    input.clientDb
  )

  // Initialize revocation service
  const revocationService = new RevocationService({
    storage,
    revocationTTL: ttlAccess, // Match access token TTL
  })

  const auth: Omit<ProviderOptions<any>, "name"> = {
    async success(ctx: Context, properties: any, successOpts) {
      const providerAmr = successOpts?.amr ?? defaultAmr(ctx.get("provider"))
      return await input.success(
        {
          async subject(type, properties, subjectOpts) {
            const authorization = await getAuthorization(ctx)
            const subject = subjectOpts?.subject
              ? subjectOpts.subject
              : await resolveSubject(type, properties)
            await successOpts?.invalidate?.(
              await resolveSubject(type, properties),
            )
            if (input.consent) {
              const page = await input.consent(
                {
                  clientID: authorization.client_id,
                  redirectURI: authorization.redirect_uri,
                  ...(authorization.scope
                    ? { scope: authorization.scope }
                    : {}),
                  ...(authorization.resource
                    ? { resource: authorization.resource }
                    : {}),
                  subject,
                  type: type as string,
                  properties,
                  authorization,
                },
                ctx.req.raw,
                ctx,
              )
              if (page) return page
            }
            if (authorization.response_type === "token") {
              const location = new URL(authorization.redirect_uri)
              const tokens = await generateTokens(ctx, {
                subject,
                type: type as string,
                properties,
                clientID: authorization.client_id,
                ttl: {
                  access: subjectOpts?.ttl?.access ?? ttlAccess,
                  refresh: subjectOpts?.ttl?.refresh ?? ttlRefresh,
                },
                authTime: Date.now(),
                amr: subjectOpts?.amr ?? providerAmr,
                ...(subjectOpts?.sid ? { sid: subjectOpts.sid } : {}),
                ...grantFields(authorization),
              })
              location.hash = new URLSearchParams({
                access_token: tokens.access,
                refresh_token: tokens.refresh,
                state: authorization.state || "",
                // RFC 9207: which issuer answered
                iss: issuer(ctx),
              }).toString()
              await finishFlow(ctx)
              return ctx.redirect(location.toString(), 302)
            }
            if (authorization.response_type === "code") {
              const code = crypto.randomUUID()
              // Strongly consistent store: the code is consumed atomically
              await storeAuthorizationCode(
                storage,
                code,
                {
                  type,
                  properties,
                  subject,
                  redirectURI: authorization.redirect_uri,
                  clientID: authorization.client_id,
                  pkce: authorization.pkce,
                  ttl: {
                    access: subjectOpts?.ttl?.access ?? ttlAccess,
                    refresh: subjectOpts?.ttl?.refresh ?? ttlRefresh,
                  },
                  // The user just authenticated (OIDC auth_time)
                  authTime: Date.now(),
                  amr: subjectOpts?.amr ?? providerAmr,
                  ...(subjectOpts?.sid ? { sid: subjectOpts.sid } : {}),
                  // OIDC: echoed in the ID token, never kept past the code
                  ...(authorization.nonce
                    ? { nonce: authorization.nonce }
                    : {}),
                  ...grantFields(authorization),
                },
                AUTHORIZATION_CODE_TTL,
              )
              const location = new URL(authorization.redirect_uri)
              location.searchParams.set("code", code)
              location.searchParams.set("state", authorization.state || "")
              // RFC 9207: which issuer answered
              location.searchParams.set("iss", issuer(ctx))
              await finishFlow(ctx)
              return ctx.redirect(location.toString(), 302)
            }
            throw new OauthError(
              "invalid_request",
              `Unsupported response_type: ${authorization.response_type}`,
            )
          },
        },
        {
          provider: ctx.get("provider"),
          amr: providerAmr,
          ...properties,
        },
        ctx.req.raw,
        ctx,
      )
    },
    forward(ctx, response) {
      return ctx.newResponse(
        response.body,
        response.status as any,
        Object.fromEntries(response.headers.entries()),
      )
    },
    async set(ctx, key, maxAge, value) {
      const cookieOptions = {
        maxAge,
        httpOnly: true,
        ...(ctx.req.url.startsWith("https://")
          ? { secure: true, sameSite: "None" as const }
          : {}),
      }
      if (key === "authorization") {
        setCookie(ctx, key, await encrypt(value), cookieOptions)
        return
      }
      const flow = await loadFlow(ctx)
      if (flow?.record && flow.bound && !flow.record.completedAt) {
        // Inside a live flow, provider state is kept per flow (encrypted, so
        // codes and password hashes are never readable in storage) and the
        // cookie is tagged with the flow: an OAuth callback, which comes back
        // without ?auth_flow=, recovers its own flow from it, and the cookie
        // can stand in for a storage read that lags behind.
        //
        // Both copies carry a revision (OA-5): the stored copy can be stale
        // (KV caches reads for ~60 s and other PoPs see writes late), so a
        // read takes whichever copy is newer.
        const rev = Math.max(
          Date.now(),
          (flow.record.providerRev?.[key] ?? 0) + 1,
        )
        const sealed = await encrypt(value)
        flow.record.provider = { ...flow.record.provider, [key]: sealed }
        flow.record.providerRev = { ...flow.record.providerRev, [key]: rev }
        setCookie(
          ctx,
          key,
          await encrypt({ [PROVIDER_FLOW_TAG]: flow.id, v: value, rev }),
          cookieOptions,
        )
        await saveFlow(flow.id, flow.record)
        return
      }
      setCookie(ctx, key, await encrypt(value), cookieOptions)
    },
    async get(ctx: Context, key: string) {
      const raw = getCookie(ctx, key)
      const decoded = raw
        ? await decrypt(raw).catch((ex) => {
            console.error("failed to decrypt", key, ex)
          })
        : undefined
      if (key === "authorization") return decoded
      const tagged =
        decoded &&
        typeof decoded === "object" &&
        typeof decoded[PROVIDER_FLOW_TAG] === "string"
      const cookieFlow: string | undefined = tagged
        ? decoded[PROVIDER_FLOW_TAG]
        : undefined
      const cookieValue = tagged ? decoded.v : decoded
      const cookieRev: number =
        tagged && typeof decoded.rev === "number" ? decoded.rev : 0

      // A callback without ?auth_flow= (OAuth redirect): adopt the flow the
      // provider state was written for, so the code goes to that flow's client.
      if (!ctx.req.query(FLOW_PARAM) && cookieFlow && isFlowId(cookieFlow)) {
        if (ctx.get("oauthFlowId") !== cookieFlow) {
          ctx.set("oauthFlowId", cookieFlow)
          ctx.set("oauthFlow", undefined)
        }
      }

      const flow = await loadFlow(ctx)
      if (flow?.record && flow.bound && !flow.record.completedAt) {
        // This flow's cookie is newer than a stale stored copy: use it
        const storedRev = flow.record.providerRev?.[key] ?? 0
        if (cookieFlow === flow.id && cookieRev > storedRev) return cookieValue
        const sealed = flow.record.provider?.[key]
        if (typeof sealed === "string") {
          const value = await decrypt(sealed).catch(() => undefined)
          if (value !== undefined) return value
        }
        // Storage lag: the cookie of this same flow is just as good.
        if (cookieFlow === flow.id) return cookieValue
        // Never use another tab's progress.
        return undefined
      }
      if (flow) {
        // Flow id present but no usable record (lag / expired): only this
        // flow's cookie, or a legacy untagged cookie.
        if (cookieFlow) return cookieFlow === flow.id ? cookieValue : undefined
        return cookieValue
      }
      return cookieValue
    },
    async unset(ctx: Context, key: string) {
      deleteCookie(ctx, key)
      if (key === "authorization") return
      const flow = await loadFlow(ctx)
      if (flow?.record && flow.bound && flow.record.provider?.[key]) {
        delete flow.record.provider[key]
        if (flow.record.providerRev) delete flow.record.providerRev[key]
        await saveFlow(flow.id, flow.record)
      }
    },
    async invalidate(subject: string) {
      await removeAllRefreshTokens(this.storage, subject)
    },
    storage,
  }

  type LoadedFlow = {
    id: string
    record?: FlowRecord<AuthorizationState>
    /** The record is bound to this browser's `oa_flow_bind` cookie. */
    bound: boolean
  }

  /** The flow named by `?auth_flow=`, loaded once per request. */
  async function loadFlow(ctx: Context): Promise<LoadedFlow | undefined> {
    const cached = ctx.get("oauthFlow") as LoadedFlow | null | undefined
    if (cached !== undefined) return cached ?? undefined
    const id =
      ctx.req.query(FLOW_PARAM) ||
      (ctx.get("oauthFlowId") as string | undefined)
    let result: LoadedFlow | undefined
    if (id) {
      result = { id, bound: false }
      if (isFlowId(id)) {
        const record = await Storage.get<FlowRecord<AuthorizationState>>(
          flowStorage,
          flowKey(id),
        )
        if (record && record.v === FLOW_RECORD_VERSION) {
          result.record = record
          const secret = getCookie(ctx, FLOW_BIND_COOKIE)
          result.bound =
            isBindSecret(secret) &&
            timingSafeCompare(await bindingHash(secret), record.binding)
        }
      }
    }
    ctx.set("oauthFlow", result ?? null)
    return result
  }

  async function saveFlow(id: string, record: FlowRecord<AuthorizationState>) {
    const ttl = Math.max(60, Math.ceil((record.expiresAt - Date.now()) / 1000))
    await Storage.set(flowStorage, flowKey(id), record, ttl)
  }

  function flowError(
    reason: UnknownStateError["reason"],
    authorization?: AuthorizationState,
  ) {
    return new UnknownStateError({
      reason,
      restartUrl: restartUrlFor(authorization?.redirect_uri),
      locale: localeHintFor(authorization?.redirect_uri),
    })
  }

  async function getAuthorization(ctx: Context) {
    // A native passkey sign-in carries its own authorization (never a
    // browser's cookie or flow)
    const native = ctx.get(NATIVE_AUTHORIZATION_KEY) as
      NativeAuthorization | undefined
    if (native) return native as AuthorizationState
    const flow = await loadFlow(ctx)
    if (flow) {
      // A flow id in the URL pins this request to that flow: never fall back
      // to another tab's authorization.
      if (flow.record && flow.bound) {
        if (flow.record.completedAt)
          throw flowError("completed", flow.record.authorization)
        return flow.record.authorization
      }
      // Storage may lag right after /authorize: accept the legacy cookie, but
      // only when it was written for this same flow (it is browser-bound).
      const cookie = (await auth.get(ctx, "authorization")) as
        AuthorizationState | undefined
      if (cookie?.flow && cookie.flow === flow.id) return cookie
      throw flowError(
        flow.record ? "mismatch" : "expired",
        flow.record?.authorization,
      )
    }
    const match =
      (await auth.get(ctx, "authorization")) || ctx.get("authorization")
    if (!match) throw new UnknownStateError({ reason: "missing" })
    return match as AuthorizationState
  }

  /**
   * Called once a code/token was issued. Marks the flow completed (kept for a
   * while so a resubmitted form sends the user back to the app instead of
   * failing) and removes the legacy cookie only when it belongs to this flow.
   */
  async function finishFlow(ctx: Context) {
    if (ctx.get(NATIVE_AUTHORIZATION_KEY)) return
    const flow = await loadFlow(ctx)
    if (!flow) {
      deleteCookie(ctx, "authorization")
      return
    }
    if (flow.record && flow.bound) {
      const now = Date.now()
      flow.record = {
        ...flow.record,
        completedAt: now,
        provider: undefined,
        expiresAt: now + FLOW_COMPLETED_TTL * 1000,
      }
      ctx.set("oauthFlow", flow)
      await saveFlow(flow.id, flow.record)
    }
    const cookie = (await auth.get(ctx, "authorization")) as
      AuthorizationState | undefined
    if (cookie?.flow === flow.id) deleteCookie(ctx, "authorization")
  }

  /** Start a flow for a validated authorization; returns its id. */
  async function startFlow(c: Context, authorization: AuthorizationState) {
    const https = c.req.url.startsWith("https://")
    const cookieOptions = {
      httpOnly: true,
      path: "/",
      maxAge: AUTHORIZATION_COOKIE_TTL,
      ...(https ? { secure: true, sameSite: "None" as const } : {}),
    }
    let secret = getCookie(c, FLOW_BIND_COOKIE)
    if (!isBindSecret(secret)) secret = newBindSecret()
    // Re-set on every /authorize so the binding outlives every open flow.
    setCookie(c, FLOW_BIND_COOKIE, secret, cookieOptions)
    const id = newFlowId()
    const now = Date.now()
    await Storage.set(
      flowStorage,
      flowKey(id),
      {
        v: FLOW_RECORD_VERSION,
        authorization,
        binding: await bindingHash(secret),
        createdAt: now,
        expiresAt: now + AUTHORIZATION_COOKIE_TTL * 1000,
      } satisfies FlowRecord<AuthorizationState>,
      AUTHORIZATION_COOKIE_TTL,
    )
    return id
  }

  async function encrypt(value: any) {
    return await new CompactEncrypt(
      new TextEncoder().encode(JSON.stringify(value)),
    )
      .setProtectedHeader({ alg: "RSA-OAEP-512", enc: "A256GCM" })
      .encrypt(await encryptionKey().then((k) => k.public))
  }

  async function resolveSubject(type: string, properties: any) {
    const jsonString = JSON.stringify(properties)
    const encoder = new TextEncoder()
    const data = encoder.encode(jsonString)
    const hashBuffer = await crypto.subtle.digest("SHA-1", data)
    const hashArray = Array.from(new Uint8Array(hashBuffer))
    const hashHex = hashArray
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
    return `${type}:${hashHex.slice(0, 16)}`
  }

  async function generateTokens(
    ctx: Context,
    value: {
      type: string
      properties: any
      subject: string
      clientID: string
      ttl: {
        access: number
        refresh: number
      }
      timeUsed?: number
      nextToken?: string
      /** Refresh-token family (the authorization code that started it). */
      family?: string
      /** `jti` for the access token; random when absent. Never stored. */
      jti?: string
      /**
       * When the user last authenticated (ms). Kept on the refresh token, so
       * refreshed access tokens report the original sign-in, not the refresh.
       * Absent for tokens issued before it was recorded and for clients.
       */
      authTime?: number
      /** How the user authenticated (RFC 8176), kept on the refresh token. */
      amr?: string[]
      /** Session id of the sign-in: kept on the refresh token, `sid` claim. */
      sid?: string
      /** Native app install id: kept on the refresh token only. */
      installId?: string
      /** Granted scope: kept on the refresh token, `scope` claim. */
      scope?: string
      /** RFC 8707 resource: kept on the refresh token, the token's `aud`. */
      resource?: string
      /** RFC 8693 actor (token exchange only): `act` claim, never stored. */
      act?: Record<string, string>
    },
    opts?: {
      generateRefreshToken?: boolean
    },
  ) {
    const refreshToken = value.nextToken ?? crypto.randomUUID()
    if (opts?.generateRefreshToken ?? true) {
      /**
       * Generate and store the next refresh token after the one we are currently returning.
       * Reserving these in advance avoids concurrency issues with multiple refreshes.
       *
       * The access token includes a `jti` (JWT ID) claim which is used for token revocation tracking.
       * This allows access tokens to be revoked before expiration via the /token/revoke endpoint (RFC 7009).
       * The jti is stored in the revocation list when a token is explicitly revoked, and checked during
       * token introspection to determine if the token is still active.
       */
      const refreshValue = {
        ...value,
        nextToken: crypto.randomUUID(),
      }
      delete refreshValue.timeUsed
      delete refreshValue.jti
      delete refreshValue.act
      await storeRefreshToken(
        storage!,
        refreshKey(value.subject, refreshToken),
        refreshValue as RefreshTokenPayload,
        value.ttl.refresh,
      )
    }
    const accessTimeUsed = Math.floor((value.timeUsed ?? Date.now()) / 1000)
    // A person signed in (auth_time): a machine's tokens never have extra claims
    const extraClaims = value.authTime
      ? await extraAccessTokenClaims(input.accessTokenClaims, {
          type: value.type,
          properties: value.properties,
          subject: value.subject,
          clientID: value.clientID,
        })
      : {}
    const tokens = {
      access: await new SignJWT({
        ...extraClaims,
        mode: "access",
        type: value.type,
        properties: value.properties,
        jti: value.jti ?? crypto.randomUUID(),
        // RFC 8707: a token for a resource is only good there
        aud: value.resource ?? value.clientID,
        iss: issuer(ctx),
        sub: value.subject,
        // The app the person signed in to (RFC 9068 client_id)
        client_id: value.clientID,
        ...(typeof value.scope === "string" && value.scope
          ? { scope: value.scope }
          : {}),
        ...(value.act ? { act: value.act } : {}),
        // OIDC auth_time (seconds): lets resource servers demand a recent
        // sign-in for sensitive actions (e.g. account deletion)
        ...(value.authTime
          ? { auth_time: Math.floor(value.authTime / 1000) }
          : {}),
        // RFC 8176 authentication methods (pwd, otp, passkey, fed)
        ...(Array.isArray(value.amr) && value.amr.length
          ? { amr: value.amr }
          : {}),
        // Session id (OIDC `sid`): which sign-in the token belongs to
        ...(typeof value.sid === "string" && value.sid
          ? { sid: value.sid }
          : {}),
      })
        .setIssuedAt(accessTimeUsed)
        .setExpirationTime(Math.floor(accessTimeUsed + value.ttl.access))
        .setProtectedHeader(
          await signingKey().then((k) => ({
            alg: k.alg,
            kid: k.id,
            typ: "JWT",
          })),
        )
        .sign(await signingKey().then((item) => item.private)),
      expiresIn: Math.floor(
        accessTimeUsed + value.ttl.access - Date.now() / 1000,
      ),
      refresh: [value.subject, refreshToken].join(":"),
    }

    // Fire audit event for token generation if configured
    if (input.audit?.hooks?.onTokenGenerated) {
      void input.audit.service.logTokenUsage({
        token_id: refreshToken,
        subject: value.subject,
        event_type: "generated",
        client_id: value.clientID,
        timestamp: Date.now(),
      })
    }

    return tokens
  }

  /**
   * An OpenID Connect ID token for a grant whose scope has `openid`, signed
   * with the access tokens' key (same `kid`, verifiable with the JWKS).
   */
  async function signIdToken(
    ctx: Context,
    value: {
      type: string
      properties: any
      subject: string
      clientID: string
      scope: string
      /** The access token issued with it, for `at_hash`. */
      accessToken: string
      /** When the user authenticated (ms). */
      authTime?: number
      amr?: string[]
      sid?: string
      /** The authorization request's nonce (code exchange only). */
      nonce?: string
    },
  ) {
    const key = await signingKey()
    const now = Math.floor(Date.now() / 1000)
    const scopes = scopeList(value.scope)
    const profile = await profileClaims(input.idToken, {
      type: value.type,
      properties: value.properties,
      subject: value.subject,
      clientID: value.clientID,
      scopes,
    })
    const atHash = await accessTokenHash(value.accessToken, key.alg)
    return await new SignJWT({
      ...profile,
      iss: issuer(ctx),
      sub: value.subject,
      aud: value.clientID,
      azp: value.clientID,
      ...(typeof value.authTime === "number"
        ? { auth_time: Math.floor(value.authTime / 1000) }
        : {}),
      ...(typeof value.nonce === "string" ? { nonce: value.nonce } : {}),
      ...(Array.isArray(value.amr) && value.amr.length
        ? { amr: value.amr }
        : {}),
      ...(typeof value.sid === "string" && value.sid ? { sid: value.sid } : {}),
      ...(atHash ? { at_hash: atHash } : {}),
    })
      .setIssuedAt(now)
      .setExpirationTime(now + idTokenTtl(input.idToken))
      .setProtectedHeader({ alg: key.alg, kid: key.id, typ: "JWT" })
      .sign(key.private)
  }

  async function decrypt(value: string) {
    return JSON.parse(
      new TextDecoder().decode(
        await compactDecrypt(
          value,
          await encryptionKey().then((v) => v.private),
        ).then((value) => value.plaintext),
      ),
    )
  }

  function issuer(ctx: Context) {
    if (configuredIssuer) return configuredIssuer
    return new URL(getRelativeUrl(ctx, "/")).origin
  }

  const app = new Hono<{
    Variables: {
      authorization: AuthorizationState
      resolvedTheme?: Theme
    }
  }>()

  // The theme travels with the request. The enterprise issuer has already set
  // this request's tenant theme (and tenant context) when it mounts or forwards
  // to this app.
  app.use("*", async (c, next) => {
    inheritForwarded(c, [RESOLVED_THEME_KEY, "enterpriseRequestContext"])
    if (input.theme && !c.get(RESOLVED_THEME_KEY))
      c.set(RESOLVED_THEME_KEY, input.theme)
    await next()
  })

  // Device authorization grant (RFC 8628), see device.ts
  const deviceToken =
    input.device && clientAdapter
      ? registerDeviceFlow(
          app,
          {
            storage,
            clients: clientAdapter,
            issuer,
            generateTokens: (c, grant) => generateTokens(c, grant),
            revokeCodeGrant: (grant) => revokeCodeGrant(grant),
            resources: input.resources,
          },
          input.device,
        )
      : undefined

  // Native passkey sign-in, see native-passkey.ts
  if (input.nativePasskey) {
    registerNativePasskey(
      app,
      {
        storage,
        async complete(c, authorization, value, provider) {
          c.set(NATIVE_AUTHORIZATION_KEY as never, authorization as never)
          c.set("provider" as never, provider as never)
          return auth.success(c, value, { amr: ["passkey"] })
        },
      },
      input.nativePasskey,
    )
  }

  // Apply global CORS if configured
  if (input.cors) {
    app.use(
      "*",
      cors({
        origin: input.cors.origins,
        credentials: input.cors.credentials ?? true,
        allowMethods: input.cors.methods ?? [
          "GET",
          "POST",
          "PUT",
          "DELETE",
          "OPTIONS",
        ],
        allowHeaders: input.cors.headers ?? ["Content-Type", "Authorization"],
        maxAge: input.cors.maxAge,
      }),
    )
  }

  for (const [name, value] of Object.entries(input.providers)) {
    const route = new Hono<any>()
    route.use(async (c, next) => {
      c.set("provider", name)
      await next()
    })
    value.init(route, {
      name,
      ...auth,
    })
    app.route(`/${name}`, route)
  }

  app.get(
    "/.well-known/jwks.json",
    cors({
      origin: "*",
      allowHeaders: ["*"],
      allowMethods: ["GET"],
      credentials: false,
    }),
    async (c) => {
      // Retired keys are left out: their tokens must stop verifying everywhere
      const all = (await allSigning()).filter(
        (item) => keyState(item) !== "retired",
      )
      return c.json({
        keys: all.map((item) => ({
          ...item.jwk,
          alg: item.alg,
          exp: item.expired
            ? Math.floor(item.expired.getTime() / 1000)
            : undefined,
        })),
      })
    },
  )

  app.get(
    "/.well-known/oauth-authorization-server",
    cors({
      origin: "*",
      allowHeaders: ["*"],
      allowMethods: ["GET"],
      credentials: false,
    }),
    async (c) => {
      const iss = issuer(c)
      return c.json(
        authorizationServerMetadata(iss, {
          clients: !!clientAuthenticator,
          device: deviceToken ? input.device! : undefined,
          documentation: input.documentation,
          tokenExchange: !!(tokenExchangeOn && clientAuthenticator),
          clientIdMetadataDocuments: input.clientIdMetadataDocuments,
          scopes: input.scopesSupported,
        }),
      )
    },
  )

  app.post(
    "/token",
    cors({
      origin: "*",
      allowHeaders: ["*"],
      allowMethods: ["POST"],
      credentials: false,
    }),
    async (c) => {
      const form = await c.req.formData().catch(() => null)
      if (!form || !validFormFields(form, TOKEN_LIMITS)) {
        return c.json(
          {
            error: "invalid_request",
            error_description: "Invalid token request",
          },
          400,
        )
      }
      const grantType = form.get("grant_type")

      if (grantType === DEVICE_CODE_GRANT && deviceToken) {
        return deviceToken(c, form)
      }

      if (grantType === "authorization_code") {
        const code = form.get("code")
        if (!code)
          return c.json(
            {
              error: "invalid_request",
              error_description: "Missing code",
            },
            400,
          )
        const redeemed = await redeemAuthorizationCode(storage, code.toString())
        if (redeemed.replayed) {
          // RFC 6749 §4.1.2: a reused code revokes what it was exchanged for
          await revokeCodeGrant(redeemed.replayed)
          return c.json(
            {
              error: "invalid_grant",
              error_description: "Authorization code has been used or expired",
            },
            400,
          )
        }
        const payload = redeemed.payload as
          | (AuthorizationCodePayload & {
              type: string
              properties: any
              subject: string
              ttl: { access: number; refresh: number }
              authTime?: number
              amr?: string[]
            })
          | undefined
        if (!payload) {
          return c.json(
            {
              error: "invalid_grant",
              error_description: "Authorization code has been used or expired",
            },
            400,
          )
        }
        if (payload.redirectURI !== form.get("redirect_uri")) {
          return c.json(
            {
              error: "invalid_redirect_uri",
              error_description: "Redirect URI mismatch",
            },
            400,
          )
        }
        if (payload.clientID !== form.get("client_id")) {
          return c.json(
            {
              error: "unauthorized_client",
              error_description:
                "Client is not authorized to use this authorization code",
            },
            403,
          )
        }
        // RFC 8707 §2.2: a resource named here must be the authorized one
        const askedResource = form.get("resource")
        if (askedResource && askedResource !== payload.resource) {
          return c.json(
            {
              error: "invalid_target",
              error_description: "Resource does not match the authorization",
            },
            400,
          )
        }
        // Client authentication: credentials that are presented must be
        // valid. A code issued without PKCE needs them when the client is
        // confidential, or always with pkce.requireForCodeExchange.
        const clientError = await authenticateCodeClient(c, form, payload)
        if (clientError) return clientError

        if (payload.pkce) {
          const codeVerifier = form.get("code_verifier")?.toString()
          if (!codeVerifier)
            return c.json(
              {
                error: "invalid_grant",
                error_description: "Missing code_verifier",
              },
              400,
            )

          if (
            !(await validatePKCE(
              codeVerifier,
              payload.pkce.challenge,
              payload.pkce.method,
            ))
          ) {
            return c.json(
              {
                error: "invalid_grant",
                error_description: "Code verifier does not match",
              },
              400,
            )
          }
        }
        // Every check passed: consume the code. Exactly one concurrent
        // request wins; the record of the use is written before any token
        // exists, so a replay can always find what to revoke.
        const grant = {
          family: crypto.randomUUID(),
          jti: crypto.randomUUID(),
          subject: payload.subject,
          clientID: payload.clientID,
        }
        const consumed = await consumeAuthorizationCode(
          storage,
          code.toString(),
          redeemed,
          grant,
        )
        if (!consumed) {
          const used = await Storage.atomic(storage).get(
            usedCodeKey(code.toString()),
          )
          if (used) await revokeCodeGrant(used)
          return c.json(
            {
              error: "invalid_grant",
              error_description: "Authorization code has been used or expired",
            },
            400,
          )
        }
        // Native apps name their install, so one device's tokens can be revoked
        const installId = parseInstallId(form.get("install_id"))
        // The nonce belongs to this response's ID token only: never stored
        // on the refresh token (a refreshed ID token has none, OIDC §12.2).
        const { nonce, ...grantValue } = payload
        const tokens = await generateTokens(c, {
          ...grantValue,
          family: grant.family,
          jti: grant.jti,
          ...(installId ? { installId } : {}),
        })
        const idToken = wantsIdToken(payload.scope)
          ? await signIdToken(c, {
              ...grantValue,
              scope: payload.scope,
              accessToken: tokens.access,
              ...(typeof nonce === "string" ? { nonce } : {}),
            })
          : undefined
        return c.json({
          access_token: tokens.access,
          token_type: "bearer",
          expires_in: tokens.expiresIn,
          refresh_token: tokens.refresh,
          ...(typeof payload.scope === "string" && payload.scope
            ? { scope: payload.scope }
            : {}),
          ...(idToken ? { id_token: idToken } : {}),
        })
      }

      if (grantType === TOKEN_EXCHANGE_GRANT && tokenExchangeOn) {
        return handleTokenExchange(c, form, {
          options: input.tokenExchange!,
          resources: input.resources,
          verify: async (ctx, token) => {
            const keys = await allSigning()
            return (
              await jwtVerify<SubjectTokenClaims>(
                token,
                (header) => pickVerifyKey(keys, header),
                {
                  issuer: issuer(ctx),
                  algorithms: [...new Set(keys.map((k) => k.alg))],
                },
              )
            ).payload as SubjectTokenClaims
          },
          isJtiRevoked: (jti) => revocationService.isAccessTokenRevoked(jti),
          authenticateClient: async (ctx, tokenForm) => {
            const credentials = extractClientCredentials(ctx, tokenForm, false)
            // No or unreadable credentials: 401 invalid_client (RFC 6749 §5.2)
            if (credentials.error) return invalidClientResponse(ctx)
            if (
              !clientAuthenticator ||
              !credentials.clientId ||
              !credentials.clientSecret
            )
              return invalidClientResponse(ctx)
            const result = await clientAuthenticator.authenticateClient(
              credentials.clientId,
              credentials.clientSecret,
            )
            if (!result.client) return invalidClientResponse(ctx)
            return {
              clientID: credentials.clientId,
              grantTypes: result.client.grant_types || [],
            }
          },
          mint: (ctx, value) =>
            generateTokens(ctx, value, { generateRefreshToken: false }),
        })
      }

      if (grantType === "refresh_token") {
        const refreshToken = form.get("refresh_token")
        if (!refreshToken)
          return c.json(
            {
              error: "invalid_request",
              error_description: "Missing refresh_token",
            },
            400,
          )
        const splits = refreshToken.toString().split(":")
        const token = splits.pop()!
        const subject = splits.join(":")
        const key = refreshKey(subject, token)
        let payload = await loadRefreshToken(storage, key)
        if (
          !payload ||
          (await isRefreshFamilyRevoked(storage, payload.family))
        ) {
          if (payload) await removeRefreshToken(storage, key)
          return c.json(
            {
              error: "invalid_grant",
              error_description: "Refresh token has been used or expired",
            },
            400,
          )
        }
        // SECURITY: if the caller identifies itself (client_id in the form or
        // HTTP Basic auth), it must be the client the token was issued to.
        // Callers that send no client_id keep working (legacy behavior).
        // Checked before any reuse bookkeeping so a mismatched request does
        // not consume the token.
        const presentedClientIds = getPresentedClientIds(c, form)
        if (
          presentedClientIds.length > 0 &&
          presentedClientIds.some((id) => id !== payload!.clientID)
        ) {
          return c.json(
            {
              error: "invalid_grant",
              error_description: "Refresh token was not issued to this client",
            },
            400,
          )
        }
        // RFC 8707 / RFC 6749 §6: the same resource, no wider scope
        const refreshResource = form.get("resource")
        if (refreshResource && refreshResource !== payload.resource) {
          return c.json(
            {
              error: "invalid_target",
              error_description: "Resource does not match the grant",
            },
            400,
          )
        }
        const refreshScope = narrowScope(
          payload.scope,
          form.get("scope") as string | null,
        )
        if (!refreshScope.ok) {
          return c.json(
            {
              error: "invalid_scope",
              error_description: "Scope is wider than the grant",
            },
            400,
          )
        }
        // A confidential client proves itself before the token is spent
        if (clientAuthRequired(payload.clientID)) {
          const clientError = await requireClientSecret(
            c,
            form,
            payload.clientID,
          )
          if (clientError) return clientError
        }
        // Tokens from before families existed start one at their first use
        const family = payload.family ?? token
        // Current claims, computed before the token is spent: a failure here
        // leaves it unspent, so the client simply retries. A token already
        // reused past the window is revoked below without asking.
        const replayed =
          payload.timeUsed !== undefined &&
          (ttlRefreshReuse <= 0 ||
            Date.now() > payload.timeUsed + ttlRefreshReuse * 1000)
        let currentProperties = payload.properties
        if (input.refresh && !replayed) {
          let decision: RefreshHookResult
          try {
            decision = await input.refresh(
              {
                type: payload.type,
                properties: payload.properties,
                subject: payload.subject,
                clientID: payload.clientID,
                ...(typeof payload.sid === "string"
                  ? { sid: payload.sid }
                  : {}),
                ...(typeof payload.installId === "string"
                  ? { installId: payload.installId }
                  : {}),
                ...(typeof payload.authTime === "number"
                  ? { authTime: payload.authTime }
                  : {}),
              },
              c.req.raw,
              c,
            )
          } catch (err) {
            console.error(
              "refresh: could not recompute the subject's claims",
              err instanceof Error ? err.message : String(err),
            )
            return c.json(
              {
                error: "temporarily_unavailable",
                error_description: "Please retry the refresh",
              },
              503,
              { "Retry-After": "5", "Cache-Control": "no-store" },
            )
          }
          if (decision.revoke) {
            await revokeRefreshFamily(storage, family, ttlRefresh)
            await removeRefreshToken(storage, key)
            return c.json(
              {
                error: "invalid_grant",
                error_description: "Refresh token has been used or expired",
              },
              400,
            )
          }
          currentProperties = decision.properties
        }
        let generateRefreshToken = false
        // First use: exactly one request marks it used and rotates. A losing
        // request re-reads: normally it then sees it used (a reuse within
        // the window); if the value changed otherwise, it tries again.
        for (
          let attempt = 0;
          payload.timeUsed === undefined && attempt < 3;
          attempt++
        ) {
          const used = { ...payload, family, timeUsed: Date.now() }
          if (
            await markRefreshTokenUsed(
              storage,
              key,
              payload,
              used,
              ttlRefreshReuse + ttlRefreshRetention,
            )
          ) {
            payload = used
            generateRefreshToken = true
            break
          }
          const current: RefreshTokenPayload | undefined =
            await loadRefreshToken(storage, key)
          if (!current)
            return c.json(
              {
                error: "invalid_grant",
                error_description: "Refresh token has been used or expired",
              },
              400,
            )
          payload = current
        }
        if (payload.timeUsed === undefined)
          return c.json(
            {
              error: "temporarily_unavailable",
              error_description: "Please retry the refresh",
            },
            503,
          )
        if (
          !generateRefreshToken &&
          (ttlRefreshReuse <= 0 ||
            Date.now() > payload.timeUsed! + ttlRefreshReuse * 1000)
        ) {
          // Reused past the window: the token was stolen or replayed.
          // Revoke this token's family only; the user's other sessions stay.
          await revokeRefreshFamily(
            storage,
            payload.family ?? family,
            ttlRefresh,
          )
          await removeRefreshToken(storage, key)

          // Fire audit event for token reuse detection if configured
          if (input.audit?.hooks?.onTokenReused) {
            void input.audit.service.logTokenUsage({
              token_id: token,
              subject,
              event_type: "reused",
              client_id: payload.clientID,
              timestamp: Date.now(),
            })
          }

          return c.json(
            {
              error: "invalid_grant",
              error_description: "Refresh token has been used or expired",
            },
            400,
          )
        }
        const tokens = await generateTokens(
          c,
          { ...payload, properties: currentProperties },
          { generateRefreshToken },
        )
        // OIDC §12.2: same iss, sub, aud and azp, the original auth_time
        const refreshedIdToken = wantsIdToken(payload.scope)
          ? await signIdToken(c, {
              type: payload.type,
              properties: currentProperties,
              subject: payload.subject,
              clientID: payload.clientID,
              scope: payload.scope,
              accessToken: tokens.access,
              authTime: payload.authTime,
              amr: payload.amr,
              sid: payload.sid,
            })
          : undefined

        // Fire audit event for token refresh if configured
        if (input.audit?.hooks?.onTokenRefreshed) {
          void input.audit.service.logTokenUsage({
            token_id: token,
            subject,
            event_type: "refreshed",
            client_id: payload.clientID,
            timestamp: Date.now(),
          })
        }

        return c.json({
          access_token: tokens.access,
          token_type: "bearer",
          refresh_token: tokens.refresh,
          expires_in: tokens.expiresIn,
          ...(typeof payload.scope === "string" && payload.scope
            ? { scope: payload.scope }
            : {}),
          ...(refreshedIdToken ? { id_token: refreshedIdToken } : {}),
        })
      }

      if (grantType === "client_credentials") {
        const provider = form.get("provider")

        if (!provider) {
          // ============================================
          // M2M CLIENT CREDENTIALS FLOW (RFC 6749 Section 4.4)
          // ============================================
          // When no provider is specified, this is a pure M2M flow
          // using client_id/client_secret from the clientDb.

          if (!clientAuthenticator) {
            return c.json(
              {
                error: "unsupported_grant_type",
                error_description:
                  "M2M authentication requires clientDb configuration",
              },
              400,
            )
          }

          // Extract client credentials (Basic auth or POST body)
          const credentials = extractClientCredentials(c, form)
          if (!credentials.clientId || !credentials.clientSecret) {
            return c.json(
              {
                error: "invalid_request",
                error_description: "Missing client credentials",
              },
              400,
            )
          }

          // Authenticate client
          const authResult = await clientAuthenticator.authenticateClient(
            credentials.clientId,
            credentials.clientSecret,
          )

          if (!authResult.client) {
            return c.json(
              {
                error: "invalid_client",
                error_description: "Client authentication failed",
              },
              401,
            )
          }

          const client = authResult.client

          // Verify client has client_credentials grant type
          const allowedGrants = client.grant_types || []
          if (!allowedGrants.includes("client_credentials")) {
            return c.json(
              {
                error: "unauthorized_client",
                error_description:
                  "Client not authorized for client_credentials grant",
              },
              403,
            )
          }

          // Parse and validate scopes
          const scope = form.get("scope")
          if (typeof scope === "string" && !validScopeString(scope)) {
            return c.json(
              {
                error: "invalid_scope",
                error_description: "Invalid scope syntax",
              },
              400,
            )
          }
          const requestedScopes = parseScopes(
            typeof scope === "string" ? scope : undefined,
          )
          const allowedScopes = (client.scopes || []).filter(
            (scope) => typeof scope === "string" && validScopeToken(scope),
          )

          const scopeResult = validateScopes(requestedScopes, allowedScopes)
          if (!scopeResult.valid) {
            return c.json(
              {
                error: "invalid_scope",
                error_description: `Scope(s) not allowed: ${scopeResult.denied.join(", ")}`,
              },
              400,
            )
          }

          // Generate M2M token
          const { access_token, expires_in } = await generateM2MToken({
            clientId: credentials.clientId,
            tenantId: (client as any).tenant_id,
            scopes: scopeResult.granted,
            issuer: issuer(c),
            signingKey: await signingKey(),
            config: input.m2m,
          })

          // Return token response (no refresh token per RFC 6749)
          return c.json({
            access_token,
            token_type: "Bearer",
            expires_in,
            scope: scopeResult.granted.join(" "),
          })
        }

        // ============================================
        // PROVIDER-BASED CLIENT CREDENTIALS FLOW
        // ============================================
        // When a provider is specified, use the provider's client() method.
        const match = input.providers[provider.toString()]
        if (!match)
          return c.json({ error: "invalid `provider` query parameter" }, 400)
        if (!match.client)
          return c.json(
            { error: "this provider does not support client_credentials" },
            400,
          )
        const clientID = form.get("client_id")
        const clientSecret = form.get("client_secret")
        if (!clientID)
          return c.json({ error: "missing `client_id` form value" }, 400)
        if (!clientSecret)
          return c.json({ error: "missing `client_secret` form value" }, 400)
        const response = await match.client({
          clientID: clientID.toString(),
          clientSecret: clientSecret.toString(),
          params: Object.fromEntries([...form.entries()]) as Record<
            string,
            string
          >,
        })
        return input.success(
          {
            async subject(type, properties, opts) {
              const tokens = await generateTokens(c, {
                type: type as string,
                subject:
                  opts?.subject || (await resolveSubject(type, properties)),
                properties,
                clientID: clientID.toString(),
                ttl: {
                  access: opts?.ttl?.access ?? ttlAccess,
                  refresh: opts?.ttl?.refresh ?? ttlRefresh,
                },
              })
              return c.json({
                access_token: tokens.access,
                refresh_token: tokens.refresh,
              })
            },
          },
          {
            provider: provider.toString(),
            ...response,
          },
          c.req.raw,
          c,
        )
      }

      throw new Error("Invalid grant_type")
    },
  )

  app.get("/authorize", async (c) => {
    const provider = c.req.query("provider")
    const response_type = c.req.query("response_type")
    const redirect_uri = c.req.query("redirect_uri")
    const state = c.req.query("state")
    const client_id = c.req.query("client_id")
    const audience = c.req.query("audience")
    const code_challenge = c.req.query("code_challenge")
    const code_challenge_method = c.req.query("code_challenge_method")
    const nonce = c.req.query("nonce")
    const authorization: AuthorizationState = {
      response_type,
      redirect_uri,
      state,
      client_id,
      audience,
      ...(nonce ? { nonce } : {}),
      pkce:
        code_challenge && code_challenge_method
          ? {
              challenge: code_challenge,
              method: code_challenge_method,
            }
          : undefined,
    } as AuthorizationState
    if (!redirect_uri) {
      return c.text("Missing redirect_uri", { status: 400 })
    }

    if (!response_type) {
      throw new MissingParameterError("response_type")
    }

    if (!client_id) {
      throw new MissingParameterError("client_id")
    }

    if (
      !isAllowedRedirectScheme(redirect_uri) ||
      !(await allow()(
        {
          clientID: client_id,
          redirectURI: redirect_uri,
          audience,
        },
        c.req.raw,
        c,
      ))
    )
      return c.json(
        {
          error: "unauthorized_client",
          error_description:
            "Client is not authorized to use this redirect_uri",
        },
        400,
      )

    // RFC 8707 resource and the scope it offers (resource.ts)
    const grant = await resolveResourceGrant(input.resources, {
      clientID: client_id,
      resource: c.req.query("resource"),
      resourceCount: c.req.queries("resource")?.length ?? 0,
      scope: c.req.query("scope"),
    })
    if (!grant.ok)
      return c.redirect(
        errorRedirectUrl(
          redirect_uri,
          { error: grant.error, description: grant.description },
          state,
          issuer(c),
        ),
        302,
      )
    Object.assign(authorization, grantFields(grant))

    c.set("authorization", authorization)
    if (provider && !Object.hasOwn(input.providers, provider)) {
      throw new OauthError("invalid_request", "Unknown provider")
    }
    if (input.start) await input.start(c.req.raw)

    // PKCE: only S256 is supported (and advertised). Reject other methods
    // up-front instead of failing later at the token endpoint.
    if (code_challenge_method && code_challenge_method !== "S256") {
      throw new OauthError(
        "invalid_request",
        "Unsupported code_challenge_method; only S256 is supported",
      )
    }
    // PKCE policy: issuer-wide for public clients, or per client (native apps)
    if (response_type === "code" && !code_challenge && clientAdapter) {
      const registered = await clientAdapter.getClientById(client_id)
      if (clientRequiresPkce(registered, input.pkce)) {
        throw new OauthError(
          "invalid_request",
          "PKCE (code_challenge with S256) is required for this client",
        )
      }
    }
    const flowId = await startFlow(c, authorization)
    await auth.set(c, "authorization", AUTHORIZATION_COOKIE_TTL, {
      ...authorization,
      flow: flowId,
    })
    const flowQuery = new URLSearchParams({ [FLOW_PARAM]: flowId })
    const lang = c.req.query("lang")
    if (lang) flowQuery.set("lang", lang)
    if (provider) return c.redirect(`/${provider}/authorize?${flowQuery}`)
    // Embedded providers (passkeys) start from another provider's page
    const providers = Object.keys(input.providers).filter(
      (key) => !input.providers[key].embedded,
    )
    if (providers.length === 1)
      return c.redirect(`/${providers[0]}/authorize?${flowQuery}`)
    // The selection page links to /{provider}/authorize: let it see the flow.
    const selectUrl = new URL(c.req.url)
    selectUrl.searchParams.set(FLOW_PARAM, flowId)
    return auth.forward(
      c,
      await select()(
        Object.fromEntries(
          Object.entries(input.providers)
            .filter(([, value]) => !value.embedded)
            .map(([key, value]) => [key, value.type]),
        ),
        new Request(selectUrl.toString(), c.req.raw),
        renderOptions(c),
      ),
    )
  })

  app.get("/userinfo", async (c) => {
    const header = c.req.header("Authorization")

    if (!header) {
      return c.json(
        {
          error: "invalid_request",
          error_description: "Missing Authorization header",
        },
        400,
      )
    }

    const [type, token] = header.split(" ")

    if (type !== "Bearer") {
      return c.json(
        {
          error: "invalid_request",
          error_description: "Missing or invalid Authorization header",
        },
        400,
      )
    }

    if (!token) {
      return c.json(
        {
          error: "invalid_request",
          error_description: "Missing token",
        },
        400,
      )
    }

    // RFC 6750 §3.1: a token that can't be used is the caller's problem (401),
    // never a server error.
    const invalidToken = () =>
      c.json(
        {
          error: "invalid_token",
          error_description: "Invalid token",
        },
        401,
        { "WWW-Authenticate": 'Bearer error="invalid_token"' },
      )

    // Ours, so a failure here is a server error. Answered here: thrown, it would
    // reach onError, which looks for a sign-in flow, finds none and tells the
    // caller (400) to start signing in again.
    let keys: Awaited<ReturnType<typeof allSigning>>
    try {
      keys = await allSigning()
    } catch (err) {
      console.error("Failed to load signing keys for userinfo:", err)
      return c.json(
        {
          error: "server_error",
          error_description: "The token could not be checked",
        },
        500,
      )
    }
    // Past this point only the caller's token can be at fault, whatever the
    // error: jose throws its own, WebCrypto a TypeError for a header whose alg
    // doesn't match the key.
    const iss = issuer(c)

    type Claims = {
      mode?: string
      type?: string
      properties?: unknown
      sub?: string
    }
    let payload: Claims
    try {
      payload = (
        await jwtVerify<Claims>(
          token,
          (tokenHeader) => pickVerifyKey(keys, tokenHeader),
          { issuer: iss, algorithms: [...new Set(keys.map((k) => k.alg))] },
        )
      ).payload
    } catch {
      return invalidToken()
    }

    const schema =
      payload.mode === "access" &&
      payload.type !== undefined &&
      Object.hasOwn(input.subjects, payload.type)
        ? input.subjects[payload.type]
        : undefined
    if (!schema) return invalidToken()
    const validated = await schema["~standard"].validate(payload.properties)
    if (validated.issues) return invalidToken()
    // OIDC Core §5.3.2: `sub` always, the same as the ID token's. The
    // subject's properties stay at the top level as before.
    return c.json({
      ...(validated.value as Record<string, unknown>),
      ...(typeof payload.sub === "string" ? { sub: payload.sub } : {}),
    })
  })

  /**
   * Collect the client_id values a token request identifies itself with
   * (form `client_id` and/or the username of HTTP Basic auth).
   */
  /**
   * `pkce.requireForCodeExchange`: for every client (`true`), the listed
   * client ids, or as a function decides.
   */
  function pkceRequiredAtExchange(clientId: string): boolean {
    const rule = input.pkce?.requireForCodeExchange
    if (typeof rule === "function") return rule(clientId)
    if (Array.isArray(rule)) return rule.includes(clientId)
    return rule === true
  }

  /** `requireClientAuthentication`: the listed client ids, or as a function decides. */
  function clientAuthRequired(clientId: string): boolean {
    const rule = input.requireClientAuthentication
    if (typeof rule === "function") return rule(clientId)
    if (Array.isArray(rule)) return rule.includes(clientId)
    return false
  }

  /**
   * Valid client credentials for `clientId`, or an `invalid_client` error.
   */
  async function requireClientSecret(
    c: Context,
    form: FormData,
    clientId: string,
  ): Promise<Response | undefined> {
    // No credentials at all is a failed client authentication too (RFC 6749 5.2)
    const credentials = extractClientCredentials(c, form, false)
    if (
      credentials.error ||
      !clientAuthenticator ||
      !credentials.clientSecret ||
      credentials.clientId !== clientId
    )
      return invalidClientResponse(c)
    const result = await clientAuthenticator.authenticateClient(
      credentials.clientId,
      credentials.clientSecret!,
    )
    return result.client ? undefined : invalidClientResponse(c)
  }

  function invalidClientResponse(c: Context) {
    return c.json(
      {
        error: "invalid_client",
        error_description: "Client authentication failed",
      },
      401,
    )
  }

  /** A replayed authorization code: revoke what its first use minted. */
  async function revokeCodeGrant(grant: CodeGrant) {
    await revokeRefreshFamily(storage!, grant.family, ttlRefresh)
    if (grant.jti) await revocationService.revokeAccessToken(grant.jti)
    if (input.audit?.hooks?.onTokenReused) {
      void input.audit.service.logTokenUsage({
        token_id: grant.family,
        subject: grant.subject,
        event_type: "reused",
        client_id: grant.clientID,
        timestamp: Date.now(),
      })
    }
  }

  /**
   * Client authentication on the authorization_code grant. Presented
   * credentials must be valid for the code's client. With
   * `pkce.requireForCodeExchange`, a code without PKCE needs them. Returns an
   * error response, or undefined. Clients listed in
   * `requireClientAuthentication` always need them.
   */
  async function authenticateCodeClient(
    c: Context,
    form: FormData,
    payload: AuthorizationCodePayload,
  ): Promise<Response | undefined> {
    if (clientAuthRequired(payload.clientID))
      return requireClientSecret(c, form, payload.clientID)
    const invalidClient = () => invalidClientResponse(c)
    const credentials = extractClientCredentials(c, form, false)
    if (credentials.error) return credentials.error
    if (credentials.clientSecret) {
      if (!clientAuthenticator || credentials.clientId !== payload.clientID)
        return invalidClient()
      const result = await clientAuthenticator.authenticateClient(
        credentials.clientId,
        credentials.clientSecret,
      )
      return result.client ? undefined : invalidClient()
    }
    if (payload.pkce) return undefined
    if (pkceRequiredAtExchange(payload.clientID))
      return c.json(
        {
          error: "invalid_grant",
          error_description: "PKCE or client authentication is required",
        },
        400,
      )
    return undefined
  }

  function getPresentedClientIds(c: Context, form: FormData): string[] {
    const ids: string[] = []
    const formClientId = form.get("client_id")?.toString()
    if (formClientId) ids.push(formClientId)
    const authHeader = c.req.header("Authorization")
    if (authHeader) {
      const [type, credentials] = authHeader.split(" ")
      if (type === "Basic" && credentials) {
        try {
          const decoded = atob(credentials)
          const colonIndex = decoded.indexOf(":")
          const id =
            colonIndex === -1 ? decoded : decoded.substring(0, colonIndex)
          if (id) ids.push(decodeURIComponentSafe(id))
        } catch {
          // Malformed header: treat as an unknown client
          ids.push("")
        }
      }
    }
    return ids
  }

  /**
   * Helper function to extract and validate client credentials from request.
   * Supports both Authorization header (Basic auth) and form data.
   *
   * @param requireSecret - If true, requires client_secret (for introspection).
   *                        If false, only requires client_id (for revocation with public clients).
   */
  function extractClientCredentials(
    c: Context,
    form: FormData,
    requireSecret: boolean = true,
  ): {
    clientId?: string
    clientSecret?: string
    error?: Response
  } {
    const authHeader = c.req.header("Authorization")
    let clientId: string | undefined
    let clientSecret: string | undefined

    if (authHeader) {
      const [type, credentials] = authHeader.split(" ")
      if (type === "Basic" && credentials) {
        try {
          const decoded = atob(credentials)
          const colonIndex = decoded.indexOf(":")
          if (colonIndex === -1) {
            return {
              error: c.json(
                {
                  error: "invalid_client",
                  error_description: "Invalid client credentials format",
                },
                401,
              ),
            }
          }
          clientId = decoded.substring(0, colonIndex)
          clientSecret = decoded.substring(colonIndex + 1)
        } catch (error) {
          console.error("Failed to decode Basic auth:", error)
          return {
            error: c.json(
              {
                error: "invalid_client",
                error_description: "Invalid Authorization header encoding",
              },
              401,
            ),
          }
        }
      }
    }

    // Fall back to form data if not in header
    if (!clientId || !clientSecret) {
      clientId = form.get("client_id")?.toString()
      clientSecret = form.get("client_secret")?.toString()
    }

    // Validate required credentials based on endpoint type
    if (requireSecret) {
      // Introspection: Requires both client_id and client_secret (confidential clients only)
      if (!clientId || !clientSecret) {
        return {
          error: c.json(
            {
              error: "invalid_request",
              error_description: "Client authentication required",
            },
            401,
          ),
        }
      }
    } else {
      // Revocation: Only requires client_id (public clients allowed)
      if (!clientId) {
        return {
          error: c.json(
            {
              error: "invalid_request",
              error_description: "Missing client_id parameter",
            },
            400,
          ),
        }
      }
    }

    return { clientId, clientSecret }
  }

  /**
   * Simple rate limiting using sliding window.
   * Tracks requests per client_id with configurable limits.
   */
  async function checkRateLimit(
    clientId: string,
    endpoint: string,
    limit: number = 60, // requests per minute
    window: number = 60, // seconds
  ): Promise<boolean> {
    if (!storage) return true // Skip rate limiting if no storage

    // Fixed window, atomic counter (OA-8): exact across isolates, one
    // increment per request instead of a read-modify-write of a KV array
    // (which lost increments and hit KV's 1 write/s per key)
    const now = Date.now()
    const slot = Math.floor(now / (window * 1000))
    const key = ["ratelimit", endpoint, clientId, String(slot)]
    const count = await Storage.atomic(storage).increment!(
      key,
      1,
      new Date((slot + 1) * window * 1000 + 60_000),
    )
    return count <= limit
  }

  // RFC 7662: Token Introspection Endpoint
  app.post("/token/introspect", async (c) => {
    // Client authentication is required for introspection
    if (!clientAuthenticator) {
      return c.json(
        {
          error: "unsupported_operation",
          error_description: "Token introspection is not enabled",
        },
        501,
      )
    }

    const form = await c.req.formData().catch(() => null)
    if (!form || !validFormFields(form, TOKEN_LOOKUP_LIMITS)) {
      return c.json(
        {
          error: "invalid_request",
          error_description: "Invalid token request",
        },
        400,
      )
    }
    const token = form.get("token")?.toString()

    if (!token) {
      return c.json(
        {
          error: "invalid_request",
          error_description: "Missing token parameter",
        },
        400,
      )
    }

    // Extract and validate client credentials
    const credentials = extractClientCredentials(c, form)
    if (credentials.error) {
      return credentials.error
    }

    // Authenticate the client
    // Note: Token introspection typically requires confidential clients (with secrets)
    // since it's used by resource servers to validate tokens
    const authResult = await clientAuthenticator.authenticateClient(
      credentials.clientId!,
      credentials.clientSecret,
    )
    if (!authResult.client) {
      return c.json(
        {
          error: "invalid_client",
          error_description: "Client authentication failed",
        },
        401,
      )
    }
    const client = authResult.client

    // Apply rate limiting (60 requests per minute per client)
    const allowed = await checkRateLimit(
      credentials.clientId!,
      "token_introspect",
    )
    if (!allowed) {
      return c.json(
        {
          error: "slow_down",
          error_description: "Rate limit exceeded. Please try again later.",
        },
        429,
      )
    }

    try {
      // Try to verify as JWT (access token)
      const result = await jwtVerify<{
        mode: "access"
        type: keyof SubjectSchema
        properties: v1.InferInput<SubjectSchema[keyof SubjectSchema]>
      }>(token, verifyKey, {
        issuer: issuer(c),
      })

      // Extract JTI from token for revocation check
      const tokenId = result.payload.jti as string
      if (!tokenId) {
        return c.json({ active: false })
      }

      /**
       * Authorization Policy (RFC 7662 Section 2.2):
       *
       * Only the client (audience) that the token was issued to is allowed to introspect it.
       * This follows the principle of least privilege - clients should only be able to verify
       * tokens that were issued for their use.
       *
       * Per RFC 7662, when a client attempts to introspect a token they're not authorized to see,
       * the endpoint returns { active: false } rather than an error, preventing information disclosure
       * about the existence or validity of tokens issued to other clients.
       *
       * Alternative policies could include:
       * - Allowing introspection based on client trust levels (e.g., resource servers)
       * - Implementing scope-based authorization for privileged clients
       * - Using token ownership tracking for multi-tenant scenarios
       */
      if (result.payload.aud !== credentials.clientId) {
        // Per RFC 7662, return inactive for tokens the client shouldn't see
        return c.json({ active: false })
      }

      // Check if token has been revoked
      const isRevoked = await revocationService.isAccessTokenRevoked(tokenId)
      if (isRevoked) {
        return c.json({ active: false })
      }

      // Token is active
      return c.json({
        active: true,
        scope: Array.isArray(result.payload.scope)
          ? result.payload.scope.join(" ")
          : result.payload.scope || "", // Use scope from token, or empty string if missing
        client_id: result.payload.aud,
        username: result.payload.sub,
        token_type: "Bearer",
        exp: result.payload.exp,
        iat: result.payload.iat,
        sub: result.payload.sub,
        iss: result.payload.iss,
        aud: result.payload.aud,
      })
    } catch (error) {
      // Token verification failed - could be expired, invalid, or a refresh token
      console.error("Token introspection failed:", error)

      // Return inactive for invalid tokens
      return c.json({ active: false })
    }
  })

  // RFC 7009: Token Revocation Endpoint
  app.post("/token/revoke", async (c) => {
    // Client authentication is required for revocation
    if (!clientAuthenticator) {
      return c.json(
        {
          error: "unsupported_operation",
          error_description: "Token revocation is not enabled",
        },
        501,
      )
    }

    const form = await c.req.formData().catch(() => null)
    if (!form || !validFormFields(form, TOKEN_LOOKUP_LIMITS)) {
      return c.json(
        {
          error: "invalid_request",
          error_description: "Invalid token request",
        },
        400,
      )
    }
    const token = form.get("token")?.toString()
    const tokenTypeHint = form.get("token_type_hint")?.toString()

    if (!token) {
      return c.json(
        {
          error: "invalid_request",
          error_description: "Missing token parameter",
        },
        400,
      )
    }

    // Extract and validate client credentials
    // Note: requireSecret=false allows public clients (RFC 7009)
    const credentials = extractClientCredentials(c, form, false)
    if (credentials.error) {
      return credentials.error
    }

    // ============================================
    // CLIENT AUTHENTICATION (Public vs Confidential)
    // ============================================
    // RFC 7009: "A client's request must contain a valid client_id,
    // in the case of a public client, or valid client credentials,
    // in the case of a confidential client."

    // SECURITY: clients without a stored secret (public clients) are
    // rejected; a valid client_secret is required.
    const authResult = await clientAuthenticator.authenticateClient(
      credentials.clientId!,
      credentials.clientSecret,
    )

    if (!authResult.client) {
      return c.json(
        {
          error: "invalid_client",
          error_description: "Client authentication failed",
        },
        401,
      )
    }

    const client = authResult.client

    // Apply rate limiting (60 requests per minute per client)
    const allowed = await checkRateLimit(credentials.clientId!, "token_revoke")
    if (!allowed) {
      return c.json(
        {
          error: "slow_down",
          error_description: "Rate limit exceeded. Please try again later.",
        },
        429,
      )
    }

    // Attempt to revoke the token
    try {
      // If hint is refresh_token or token looks like refresh token (has colon separator)
      if (tokenTypeHint === "refresh_token" || token.includes(":")) {
        const splits = token.split(":")
        const tokenId = splits.pop()!
        const subject = splits.join(":")

        // SECURITY: only the client the token was issued to may revoke it.
        // Per RFC 7009, the answer does not say whose token it was, or
        // whether it exists.
        const payload = await loadRefreshToken(
          storage,
          refreshKey(subject, tokenId),
        )
        if (payload?.clientID !== credentials.clientId) return c.json({})

        await revocationService.revokeRefreshToken(subject, tokenId)

        // Fire audit event if configured
        if (input.audit?.hooks?.onTokenRevoked) {
          void input.audit.service.logTokenUsage({
            token_id: tokenId,
            subject,
            event_type: "revoked",
            client_id: credentials.clientId!,
            timestamp: Date.now(),
          })
        }

        return c.json({}) // Success - return empty response per RFC 7009
      }

      // Otherwise, treat as access token (JWT)
      const result = await jwtVerify<{
        mode: "access"
        type: keyof SubjectSchema
        properties: v1.InferInput<SubjectSchema[keyof SubjectSchema]>
      }>(token, verifyKey, {
        issuer: issuer(c),
      })

      // SECURITY: Verify token belongs to requesting client
      // This prevents clients from revoking other clients' tokens
      if (result.payload.aud !== credentials.clientId) {
        // Per RFC 7009: Return success even for tokens we can't/won't revoke
        // to prevent information disclosure about token ownership
        return c.json({})
      }

      // Extract JTI from token for revocation
      const tokenId = result.payload.jti as string
      if (!tokenId) {
        // Token doesn't have JTI, can't revoke - but return success per RFC 7009
        return c.json({})
      }

      // Revoke the access token
      await revocationService.revokeAccessToken(tokenId)

      // Optionally revoke all refresh tokens for this subject
      // await revocationService.revokeAllRefreshTokens(result.payload.sub as string)

      // Fire audit event if configured
      if (input.audit?.hooks?.onTokenRevoked) {
        void input.audit.service.logTokenUsage({
          token_id: tokenId,
          subject: result.payload.sub as string,
          event_type: "revoked",
          client_id: credentials.clientId!,
          timestamp: Date.now(),
        })
      }

      return c.json({}) // Success - return empty response per RFC 7009
    } catch (error) {
      // Per RFC 7009, even if revocation fails, return success
      // to prevent information disclosure
      console.error("Token revocation error:", error)
      return c.json({})
    }
  })

  app.onError(async (err, c) => {
    console.error(err)
    if (err instanceof UnknownStateError) {
      return auth.forward(c, await error(err, c.req.raw, renderOptions(c)))
    }
    let authorization: AuthorizationState
    try {
      authorization = await getAuthorization(c)
    } catch (stateErr) {
      // No flow to report the error to: show the friendly restart page
      // instead of letting a second error escape.
      if (stateErr instanceof UnknownStateError)
        return auth.forward(
          c,
          await error(stateErr, c.req.raw, renderOptions(c)),
        )
      throw stateErr
    }
    const url = new URL(authorization.redirect_uri)
    if (!(err instanceof OauthError)) {
      try {
        input.onFlowError?.(err, c.req.raw)
      } catch (hookErr) {
        console.error("onFlowError failed", hookErr)
      }
    }
    // Never leak internal error details to the client; they are logged above.
    const oauth =
      err instanceof OauthError
        ? err
        : new OauthError("server_error", "Internal server error")
    url.searchParams.set("error", oauth.error)
    url.searchParams.set("error_description", oauth.description)
    // RFC 6749 §4.1.2.1: echo state so the client can match the error to its request
    if (authorization.state) url.searchParams.set("state", authorization.state)
    // RFC 9207: which issuer answered
    url.searchParams.set("iss", issuer(c))
    return c.redirect(url.toString())
  })

  return app
}

/**
 * The response for an unrecoverable sign-in state: a completed flow sends the
 * user back to the app (they are signed in); anything else renders the
 * friendly, localized restart page.
 */
export function unknownStateResponse(
  err: UnknownStateError,
  req: Request,
  fallbackUrl?: string,
  theme?: Theme,
): Response {
  const restartUrl = err.restartUrl || fallbackUrl
  if (err.reason === "completed" && restartUrl) {
    return new Response(null, {
      status: 302,
      headers: { Location: restartUrl, "Cache-Control": "no-store" },
    })
  }
  return RestartPage(req, { restartUrl, locale: err.locale, theme })
}

/**
 * Normalize a configured issuer URL: validates it and strips trailing slashes.
 * Returns undefined when not configured.
 */
export function normalizeIssuer(value?: string): string | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  // Throws on invalid URLs so misconfiguration fails fast
  const url = new URL(trimmed)
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`Invalid issuer URL: ${value}`)
  }
  let end = trimmed.length
  while (end > 0 && trimmed.charCodeAt(end - 1) === 47 /* "/" */) end--
  return trimmed.slice(0, end)
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * Configure OpenAuth to use [Cloudflare KV](https://developers.cloudflare.com/kv/) as a
 * storage adapter.
 *
 * ```ts
 * import { CloudflareStorage } from "@openauthjs/openauth/storage/cloudflare"
 *
 * const storage = CloudflareStorage({
 *   namespace: "my-namespace"
 * })
 *
 *
 * export default issuer({
 *   storage,
 *   // ...
 * })
 * ```
 *
 * @packageDocumentation
 */
import type { KVNamespace } from "@cloudflare/workers-types"
import { joinKey, joinKeyLegacy, splitKey, StorageAdapter } from "./storage.js"

/**
 * KV's window for writes to one key (https://developers.cloudflare.com/kv/platform/limits/:
 * one write per second to the same key), with a margin for clock skew.
 */
const SAME_KEY_WRITE_MS = 1100

/**
 * Configure the Cloudflare KV store that's created.
 */
export interface CloudflareStorageOptions {
  namespace: KVNamespace
}
/**
 * Creates a Cloudflare KV store.
 * @param options - The config for the adapter.
 */
export function CloudflareStorage(
  options: CloudflareStorageOptions,
): StorageAdapter {
  return {
    async get(key: string[]) {
      // Try new format first
      let value = await options.namespace.get(joinKey(key), "json")
      if (value) return value as Record<string, any>

      // Fall back to legacy format for migration
      value = await options.namespace.get(joinKeyLegacy(key), "json")
      if (value) return value as Record<string, any>

      return undefined
    },

    async set(key: string[], value: any, expiry?: Date) {
      const name = joinKey(key)
      const body = JSON.stringify(value)
      const put = () =>
        options.namespace.put(name, body, {
          expirationTtl: expiry
            ? Math.max(Math.floor((expiry.getTime() - Date.now()) / 1000), 60)
            : undefined,
        })
      try {
        await put()
      } catch {
        // KV takes one write per second to the same key and refuses the next
        // with 429 (a sign-in flow record is written at /authorize and again
        // when a fast sign-in completes). Wait out that second and write once
        // more; a put is idempotent, and a failure that persists still throws.
        await new Promise((resolve) => setTimeout(resolve, SAME_KEY_WRITE_MS))
        await put()
      }
    },

    async remove(key: string[]) {
      // Remove both new and legacy format keys
      await Promise.all([
        options.namespace.delete(joinKey(key)),
        options.namespace.delete(joinKeyLegacy(key)),
      ])
    },

    async *scan(
      prefix: string[],
    ): AsyncGenerator<[string[], any], void, unknown> {
      const seenKeys = new Set<string>()

      // Helper to scan with a specific key joiner
      async function* scanWithPrefix(
        keyPrefix: string,
      ): AsyncGenerator<[string[], any], void, unknown> {
        let cursor: string | undefined
        while (true) {
          const result = await options.namespace.list({
            prefix: keyPrefix,
            cursor,
          })

          for (const key of result.keys) {
            if (!seenKeys.has(key.name)) {
              seenKeys.add(key.name)
              const value = await options.namespace.get(key.name, "json")
              if (value !== null) {
                yield [splitKey(key.name), value] as [string[], any]
              }
            }
          }
          if (result.list_complete) {
            break
          }
          cursor = result.cursor
        }
      }

      // Scan with new separator format
      yield* scanWithPrefix(joinKey([...prefix, ""]))

      // Also scan with legacy separator format for migration
      yield* scanWithPrefix(joinKeyLegacy([...prefix, ""]))
    },
  }
}

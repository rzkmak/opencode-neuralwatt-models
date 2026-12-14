import type { Plugin } from "@opencode/plugin"
import type { CachedCatalogEntry, Logger, NeuralwattModel } from "./types.ts"

export const CACHE_KEY_PREFIX = "models/v1/"

export type StorageBackend = Pick<Plugin.Context["storage"], "get" | "set" | "remove">

export interface CacheReadResult {
  readonly entry: CachedCatalogEntry
  readonly fresh: boolean
}

function isValidCachedEntry(value: unknown): value is CachedCatalogEntry {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false
  }
  const record = value as Record<string, unknown>
  if (record.schemaVersion !== 1) return false
  if (typeof record.fetchedAt !== "number" || !Number.isFinite(record.fetchedAt)) return false
  if (record.scope !== "public" && record.scope !== "authenticated") return false
  if (!Array.isArray(record.data)) return false
  if (record.etag !== undefined && typeof record.etag !== "string") return false
  return true
}

export class CatalogCache {
  readonly #storage: StorageBackend
  readonly #logger: Logger
  readonly #now: () => number

  constructor(storage: StorageBackend, logger: Logger, now: () => number = () => Date.now()) {
    this.#storage = storage
    this.#logger = logger
    this.#now = now
  }

  keyFor(accountKey: string): string {
    return `${CACHE_KEY_PREFIX}${accountKey}`
  }

  async read(accountKey: string, ttlSeconds: number): Promise<CacheReadResult | undefined> {
    const key = this.keyFor(accountKey)
    let raw: unknown
    try {
      raw = await this.#storage.get(key)
    } catch (error) {
      this.#logger.warn("Failed to read NeuralWatt model cache from storage", {
        key,
        reason: error instanceof Error ? error.message : String(error),
      })
      return undefined
    }

    if (raw === undefined) {
      return undefined
    }

    if (!isValidCachedEntry(raw)) {
      this.#logger.warn("Corrupt NeuralWatt model cache entry detected; evicting", { key })
      await this.remove(accountKey)
      return undefined
    }

    const fresh = ttlSeconds > 0 && this.#now() - raw.fetchedAt < ttlSeconds * 1000
    return { entry: raw, fresh }
  }

  async write(accountKey: string, entry: CachedCatalogEntry): Promise<void> {
    const key = this.keyFor(accountKey)
    try {
      // CachedCatalogEntry is plain JSON-serializable data
      await this.#storage.set(key, entry as unknown as Parameters<StorageBackend["set"]>[1])
    } catch (error) {
      this.#logger.warn("Failed to write NeuralWatt model cache to storage", {
        key,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  async touch(
    accountKey: string,
    existing: CachedCatalogEntry,
    etag?: string,
  ): Promise<CachedCatalogEntry> {
    const resolvedEtag = etag ?? existing.etag
    const updated: CachedCatalogEntry = {
      schemaVersion: 1,
      fetchedAt: this.#now(),
      scope: existing.scope,
      data: existing.data as readonly NeuralwattModel[],
      ...(resolvedEtag !== undefined ? { etag: resolvedEtag } : {}),
    }
    await this.write(accountKey, updated)
    return updated
  }

  async remove(accountKey: string): Promise<void> {
    const key = this.keyFor(accountKey)
    try {
      await this.#storage.remove(key)
    } catch (error) {
      this.#logger.warn("Failed to remove NeuralWatt model cache entry", {
        key,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

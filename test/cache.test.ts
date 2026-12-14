import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { CACHE_KEY_PREFIX, CatalogCache, type StorageBackend } from "../src/cache.ts"
import type { CachedCatalogEntry, Logger } from "../src/types.ts"

function createMemoryStorage(): {
  storage: StorageBackend
  map: Map<string, unknown>
  removed: string[]
} {
  const map = new Map<string, unknown>()
  const removed: string[] = []
  return {
    map,
    removed,
    storage: {
      async get(key) {
        return map.get(key) as Awaited<ReturnType<StorageBackend["get"]>>
      },
      async set(key, value) {
        map.set(key, value)
      },
      async remove(key) {
        removed.push(key)
        map.delete(key)
      },
    },
  }
}

function createMockLogger(): {
  logger: Logger
  warnings: Array<{ message: string; meta?: Record<string, unknown> }>
} {
  const warnings: Array<{ message: string; meta?: Record<string, unknown> }> = []
  return {
    warnings,
    logger: {
      warn(message, meta) {
        warnings.push({ message, meta })
      },
    },
  }
}

describe("CatalogCache", () => {
  it("writes and reads entries with TTL freshness check using injectable clock", async () => {
    let currentTime = 1_000_000
    const { storage } = createMemoryStorage()
    const { logger, warnings } = createMockLogger()
    const cache = new CatalogCache(storage, logger, () => currentTime)

    const entry: CachedCatalogEntry = {
      schemaVersion: 1,
      fetchedAt: currentTime,
      scope: "authenticated",
      etag: '"abc"',
      data: [{ id: "qwen-3.8-27b", object: "model" }],
    }

    await cache.write("cred:1", entry)
    assert.equal(cache.keyFor("cred:1"), `${CACHE_KEY_PREFIX}cred:1`)

    const freshRead = await cache.read("cred:1", 60)
    assert.ok(freshRead)
    assert.equal(freshRead.fresh, true)
    assert.deepEqual(freshRead.entry, entry)

    // Advance past 60s TTL
    currentTime += 60_000
    const staleRead = await cache.read("cred:1", 60)
    assert.ok(staleRead)
    assert.equal(staleRead.fresh, false)
    assert.equal(warnings.length, 0)
  })

  it("treats ttlSeconds: 0 as always stale", async () => {
    const now = 5_000
    const { storage } = createMemoryStorage()
    const { logger } = createMockLogger()
    const cache = new CatalogCache(storage, logger, () => now)

    await cache.write("public", {
      schemaVersion: 1,
      fetchedAt: now,
      scope: "public",
      data: [],
    })

    const read = await cache.read("public", 0)
    assert.ok(read)
    assert.equal(read.fresh, false)
  })

  it("touches fetchedAt and updates etag while preserving data", async () => {
    let currentTime = 10_000
    const { storage } = createMemoryStorage()
    const { logger } = createMockLogger()
    const cache = new CatalogCache(storage, logger, () => currentTime)

    const initial: CachedCatalogEntry = {
      schemaVersion: 1,
      fetchedAt: currentTime,
      scope: "authenticated",
      etag: '"v1"',
      data: [{ id: "m1", object: "model" }],
    }
    await cache.write("cred:1", initial)

    currentTime = 50_000
    const touched = await cache.touch("cred:1", initial, '"v2"')
    assert.equal(touched.fetchedAt, 50_000)
    assert.equal(touched.etag, '"v2"')
    assert.deepEqual(touched.data, initial.data)

    const reread = await cache.read("cred:1", 60)
    assert.ok(reread)
    assert.equal(reread.fresh, true)
    assert.equal(reread.entry.etag, '"v2"')
  })

  it("evicts corrupt or wrong-version cache entries and warns", async () => {
    const { storage, map, removed } = createMemoryStorage()
    const { logger, warnings } = createMockLogger()
    const cache = new CatalogCache(storage, logger)

    map.set(cache.keyFor("cred:bad1"), { schemaVersion: 99, fetchedAt: 1, scope: "public", data: [] })
    map.set(cache.keyFor("cred:bad2"), "not-an-object")
    map.set(cache.keyFor("cred:bad3"), { schemaVersion: 1, fetchedAt: 1, scope: "public", data: "not-array" })

    assert.equal(await cache.read("cred:bad1", 3600), undefined)
    assert.equal(await cache.read("cred:bad2", 3600), undefined)
    assert.equal(await cache.read("cred:bad3", 3600), undefined)

    assert.equal(warnings.length, 3)
    assert.deepEqual(removed, [
      cache.keyFor("cred:bad1"),
      cache.keyFor("cred:bad2"),
      cache.keyFor("cred:bad3"),
    ])
  })

  it("fails open without throwing when storage methods throw", async () => {
    const failingStorage: StorageBackend = {
      async get() {
        throw new Error("disk full")
      },
      async set() {
        throw new Error("disk full")
      },
      async remove() {
        throw new Error("disk full")
      },
    }
    const { logger, warnings } = createMockLogger()
    const cache = new CatalogCache(failingStorage, logger)

    assert.equal(await cache.read("public", 3600), undefined)
    await cache.write("public", { schemaVersion: 1, fetchedAt: 0, scope: "public", data: [] })
    await cache.remove("public")
    assert.equal(warnings.length, 3)
  })
})

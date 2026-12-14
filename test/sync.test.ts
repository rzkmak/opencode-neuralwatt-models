import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { ResolvedAuth } from "../src/auth.ts"
import { CatalogCache, type StorageBackend } from "../src/cache.ts"
import type { FetchModelsInput, FetchModelsResult } from "../src/client.ts"
import { DEFAULT_OPTIONS } from "../src/config.ts"
import { CatalogSyncEngine, type SyncSnapshot } from "../src/sync.ts"
import type { Logger, NeuralwattModel } from "../src/types.ts"

function createMemoryStorage(): StorageBackend {
  const map = new Map<string, unknown>()
  return {
    async get(key) {
      return map.get(key) as Awaited<ReturnType<StorageBackend["get"]>>
    },
    async set(key, value) {
      map.set(key, value)
    },
    async remove(key) {
      map.delete(key)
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

const sampleModels: NeuralwattModel[] = [
  { id: "qwen-3.8-27b", object: "model" },
  { id: "qwen-3.8-27b-flex", object: "model" },
]

describe("CatalogSyncEngine", () => {
  it("serves fresh cache on startup with zero HTTP requests", async () => {
    const now = 100_000
    const { logger } = createMockLogger()
    const cache = new CatalogCache(createMemoryStorage(), logger, () => now)
    await cache.write("cred:1", {
      schemaVersion: 1,
      fetchedAt: now,
      scope: "authenticated",
      etag: '"v1"',
      data: sampleModels,
    })

    let fetchCount = 0
    const engine = new CatalogSyncEngine({
      options: DEFAULT_OPTIONS,
      cache,
      resolveAuth: async () => ({ token: "t1", accountKey: "cred:1", scope: "authenticated" }),
      fetchModels: async () => {
        fetchCount++
        return { status: "ok", models: [], scope: "authenticated" }
      },
      onSnapshotUpdated: () => {},
      logger,
      now: () => now,
    })

    const snap = await engine.initialize()
    assert.equal(fetchCount, 0)
    assert.equal(snap.source, "cache-fresh")
    assert.equal(snap.models.length, 2)
  })

  it("supports stale-while-revalidate startup and notifies when background refresh completes", async () => {
    let now = 100_000
    const { logger } = createMockLogger()
    const cache = new CatalogCache(createMemoryStorage(), logger, () => now)
    await cache.write("cred:1", {
      schemaVersion: 1,
      fetchedAt: now - 4_000_000, // expired (> 1h)
      scope: "authenticated",
      etag: '"old"',
      data: [{ id: "old-model", object: "model" }],
    })

    let releaseFetch!: () => void
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve
    })
    let updatedPromiseResolve!: (snap: SyncSnapshot) => void
    const updatedPromise = new Promise<SyncSnapshot>((resolve) => {
      updatedPromiseResolve = resolve
    })

    const engine = new CatalogSyncEngine({
      options: { ...DEFAULT_OPTIONS, staleWhileRevalidate: true },
      cache,
      resolveAuth: async () => ({ token: "t1", accountKey: "cred:1", scope: "authenticated" }),
      fetchModels: async () => {
        await fetchGate
        return {
          status: "ok",
          models: sampleModels,
          scope: "authenticated",
          etag: '"new"',
        }
      },
      onSnapshotUpdated: (snap) => {
        updatedPromiseResolve(snap)
      },
      logger,
      now: () => now,
    })

    // Returns stale immediately without waiting for network
    const initial = await engine.initialize()
    assert.equal(initial.source, "cache-stale")
    assert.equal(initial.models[0]?.id, "old-model")

    // Unblock background fetch and assert callback fires with fresh models
    releaseFetch()
    const refreshed = await updatedPromise
    assert.equal(refreshed.source, "network")
    assert.equal(refreshed.models.length, 2)
    assert.equal(refreshed.etag, '"new"')
  })

  it("handles cold miss with 200 OK and persists to cache", async () => {
    const now = 200_000
    const { logger } = createMockLogger()
    const cache = new CatalogCache(createMemoryStorage(), logger, () => now)

    const engine = new CatalogSyncEngine({
      options: DEFAULT_OPTIONS,
      cache,
      resolveAuth: async () => ({ token: "t1", accountKey: "cred:1", scope: "authenticated" }),
      fetchModels: async () => ({
        status: "ok",
        models: sampleModels,
        scope: "authenticated",
        etag: '"e1"',
      }),
      onSnapshotUpdated: () => {},
      logger,
      now: () => now,
    })

    const snap = await engine.initialize()
    assert.equal(snap.source, "network")
    assert.equal(snap.models.length, 2)

    const stored = await cache.read("cred:1", 3600)
    assert.ok(stored?.fresh)
    assert.equal(stored.entry.etag, '"e1"')
  })

  it("sends cached etag on expired cache and bumps fetchedAt on 304 Not Modified", async () => {
    let now = 10_000_000
    const { logger } = createMockLogger()
    const cache = new CatalogCache(createMemoryStorage(), logger, () => now)
    await cache.write("cred:1", {
      schemaVersion: 1,
      fetchedAt: now - 5_000_000,
      scope: "authenticated",
      etag: '"etag-1"',
      data: sampleModels,
    })

    let receivedEtag: string | undefined
    const engine = new CatalogSyncEngine({
      options: { ...DEFAULT_OPTIONS, staleWhileRevalidate: false },
      cache,
      resolveAuth: async () => ({ token: "t1", accountKey: "cred:1", scope: "authenticated" }),
      fetchModels: async (input) => {
        receivedEtag = input.etag
        return { status: "not_modified", etag: '"etag-1"' }
      },
      onSnapshotUpdated: () => {},
      logger,
      now: () => now,
    })

    const snap = await engine.initialize()
    assert.equal(receivedEtag, '"etag-1"')
    assert.equal(snap.source, "cache-fresh")
    assert.equal(snap.models.length, 2)

    const stored = await cache.read("cred:1", 3600)
    assert.equal(stored?.fresh, true)
    assert.equal(stored?.entry.fetchedAt, now)
  })

  it("falls back to stale cache or fails open on HTTP/timeout errors", async () => {
    const now = 10_000_000
    const { logger, warnings } = createMockLogger()
    const cache = new CatalogCache(createMemoryStorage(), logger, () => now)
    await cache.write("cred:1", {
      schemaVersion: 1,
      fetchedAt: now - 5_000_000,
      scope: "authenticated",
      data: sampleModels,
    })

    const engineWithStale = new CatalogSyncEngine({
      options: { ...DEFAULT_OPTIONS, staleWhileRevalidate: false },
      cache,
      resolveAuth: async () => ({ token: "t1", accountKey: "cred:1", scope: "authenticated" }),
      fetchModels: async () => ({
        status: "error",
        reason: "timeout",
        message: "timed out",
      }),
      onSnapshotUpdated: () => {},
      logger,
      now: () => now,
    })

    const staleSnap = await engineWithStale.initialize()
    assert.equal(staleSnap.source, "cache-stale")
    assert.equal(staleSnap.models.length, 2)
    assert.equal(warnings.length, 1)

    // Cold miss with 503 fails open with empty snapshot
    const engineCold = new CatalogSyncEngine({
      options: DEFAULT_OPTIONS,
      cache,
      resolveAuth: async () => ({ token: "t2", accountKey: "cred:2", scope: "authenticated" }),
      fetchModels: async () => ({
        status: "error",
        reason: "http",
        httpStatus: 503,
        message: "HTTP 503",
      }),
      onSnapshotUpdated: () => {},
      logger,
      now: () => now,
    })

    const emptySnap = await engineCold.initialize()
    assert.equal(emptySnap.source, "empty")
    assert.deepEqual(emptySnap.models, [])
    assert.equal(warnings.length, 2)
  })

  it("does not reuse public cache when upgrading to an authenticated credential", async () => {
    const now = 500_000
    const { logger } = createMockLogger()
    const cache = new CatalogCache(createMemoryStorage(), logger, () => now)
    await cache.write("public", {
      schemaVersion: 1,
      fetchedAt: now,
      scope: "public",
      data: [{ id: "public-only", object: "model" }],
    })

    let fetchCount = 0
    const engine = new CatalogSyncEngine({
      options: DEFAULT_OPTIONS,
      cache,
      resolveAuth: async () => ({ token: "t1", accountKey: "cred:1", scope: "authenticated" }),
      fetchModels: async () => {
        fetchCount++
        return {
          status: "ok",
          models: [{ id: "private-preview", object: "model" }],
          scope: "authenticated",
        }
      },
      onSnapshotUpdated: () => {},
      logger,
      now: () => now,
    })

    const snap = await engine.initialize()
    assert.equal(fetchCount, 1)
    assert.equal(snap.accountKey, "cred:1")
    assert.equal(snap.models[0]?.id, "private-preview")
  })

  it("coalesces simultaneous same-account refreshes into 1 HTTP call and aborts stale account on mid-flight switch", async () => {
    const { logger } = createMockLogger()
    const cache = new CatalogCache(createMemoryStorage(), logger)

    // Part A: 3 simultaneous same-account refreshes -> 1 HTTP call
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let sameAccountCalls = 0

    const engineA = new CatalogSyncEngine({
      options: DEFAULT_OPTIONS,
      cache,
      resolveAuth: async () => ({ token: "t1", accountKey: "cred:1", scope: "authenticated" }),
      fetchModels: async () => {
        sameAccountCalls++
        await firstGate
        return { status: "ok", models: sampleModels, scope: "authenticated" }
      },
      onSnapshotUpdated: () => {},
      logger,
    })

    const p1 = engineA.refresh({ force: true })
    const p2 = engineA.refresh({ force: true })
    const p3 = engineA.refresh({ force: true })
    releaseFirst()
    await Promise.all([p1, p2, p3])
    assert.equal(sameAccountCalls, 1)

    // Part B: account switches mid-flight -> stale request aborted, newer account wins
    let activeAuth: ResolvedAuth = { token: "t1", accountKey: "cred:1", scope: "authenticated" }
    const seenTokens: string[] = []
    let firstStartedResolve!: () => void
    const firstStarted = new Promise<void>((resolve) => {
      firstStartedResolve = resolve
    })
    const updates: SyncSnapshot[] = []

    const engineB = new CatalogSyncEngine({
      options: DEFAULT_OPTIONS,
      cache: new CatalogCache(createMemoryStorage(), logger),
      resolveAuth: async () => activeAuth,
      fetchModels: async (input: FetchModelsInput): Promise<FetchModelsResult> => {
        seenTokens.push(input.token ?? "")
        if (input.token === "t1") {
          firstStartedResolve()
          return new Promise<FetchModelsResult>((resolve) => {
            input.signal?.addEventListener("abort", () => {
              resolve({ status: "error", reason: "aborted", message: "aborted" })
            })
          })
        }
        return {
          status: "ok",
          models: [{ id: "account-2-preview", object: "model" }],
          scope: "authenticated",
        }
      },
      onSnapshotUpdated: (snap) => {
        updates.push(snap)
      },
      logger,
    })

    const r1 = engineB.refresh({ force: true })
    await firstStarted
    activeAuth = { token: "t2", accountKey: "cred:2", scope: "authenticated" }
    const r2 = engineB.refresh({ force: true })
    await Promise.all([r1, r2])

    assert.deepEqual(seenTokens, ["t1", "t2"])
    assert.equal(engineB.getSnapshot().accountKey, "cred:2")
    assert.equal(engineB.getSnapshot().models[0]?.id, "account-2-preview")
    assert.equal(updates.length, 1)
    assert.equal(updates[0]?.accountKey, "cred:2")
  })

  it("cancels in-flight refresh and suppresses callbacks when shutdownSignal aborts", async () => {
    const { logger } = createMockLogger()
    const shutdown = new AbortController()
    let callbackCount = 0
    let fetchStartedResolve!: () => void
    const fetchStarted = new Promise<void>((resolve) => {
      fetchStartedResolve = resolve
    })

    const engine = new CatalogSyncEngine({
      options: DEFAULT_OPTIONS,
      cache: new CatalogCache(createMemoryStorage(), logger),
      resolveAuth: async () => ({ token: "t1", accountKey: "cred:1", scope: "authenticated" }),
      fetchModels: async (input) => {
        fetchStartedResolve()
        return new Promise<FetchModelsResult>((resolve) => {
          input.signal?.addEventListener("abort", () => {
            resolve({ status: "error", reason: "aborted", message: "aborted" })
          })
        })
      },
      onSnapshotUpdated: () => {
        callbackCount++
      },
      logger,
    })

    const initPromise = engine.initialize(shutdown.signal)
    await fetchStarted
    shutdown.abort()
    await initPromise

    assert.equal(callbackCount, 0)
  })

  it("aborts and re-fetches when same-account token rotates in place or force: true arrives during force: false", async () => {
    const { logger } = createMockLogger()

    // Part A: same accountKey ("cred:1"), token rotates mid-flight
    let activeAuth: ResolvedAuth = { token: "t1-old", accountKey: "cred:1", scope: "authenticated" }
    const seenTokens: string[] = []
    let firstStartedResolve!: () => void
    const firstStarted = new Promise<void>((resolve) => {
      firstStartedResolve = resolve
    })

    const engineA = new CatalogSyncEngine({
      options: DEFAULT_OPTIONS,
      cache: new CatalogCache(createMemoryStorage(), logger),
      resolveAuth: async () => activeAuth,
      fetchModels: async (input) => {
        seenTokens.push(input.token ?? "")
        if (input.token === "t1-old") {
          firstStartedResolve()
          return new Promise<FetchModelsResult>((resolve) => {
            input.signal?.addEventListener("abort", () => {
              resolve({ status: "error", reason: "aborted", message: "aborted" })
            })
          })
        }
        return {
          status: "ok",
          models: [{ id: "rotated-preview", object: "model" }],
          scope: "authenticated",
        }
      },
      onSnapshotUpdated: () => {},
      logger,
    })

    const r1 = engineA.refresh({ force: true })
    await firstStarted
    activeAuth = { token: "t1-new", accountKey: "cred:1", scope: "authenticated" }
    const r2 = engineA.refresh({ force: true })
    await Promise.all([r1, r2])

    assert.deepEqual(seenTokens, ["t1-old", "t1-new"])
    assert.equal(engineA.getSnapshot().models[0]?.id, "rotated-preview")

    // Part B: force: true arrives while force: false (fresh cache read) is in flight
    const now = 1_000_000
    let releaseRead!: () => void
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve
    })
    let readStartedResolve!: () => void
    const readStarted = new Promise<void>((resolve) => {
      readStartedResolve = resolve
    })
    const baseStorage = createMemoryStorage()
    const baseCache = new CatalogCache(baseStorage, logger, () => now)
    await baseCache.write("cred:1", {
      schemaVersion: 1,
      fetchedAt: now,
      scope: "authenticated",
      data: [{ id: "cached-model", object: "model" }],
    })

    let readCount = 0
    const gatedStorage: StorageBackend = {
      async get(key) {
        readCount++
        if (readCount === 1) {
          readStartedResolve()
          await readGate
        }
        return baseStorage.get(key)
      },
      set: (key, value) => baseStorage.set(key, value),
      remove: (key) => baseStorage.remove(key),
    }

    let fetchCount = 0
    const engineB = new CatalogSyncEngine({
      options: DEFAULT_OPTIONS,
      cache: new CatalogCache(gatedStorage, logger, () => now),
      resolveAuth: async () => ({ token: "t1", accountKey: "cred:1", scope: "authenticated" }),
      fetchModels: async () => {
        fetchCount++
        return {
          status: "ok",
          models: [{ id: "forced-fresh-model", object: "model" }],
          scope: "authenticated",
        }
      },
      onSnapshotUpdated: () => {},
      logger,
      now: () => now,
    })

    const nonForced = engineB.refresh({ force: false })
    await readStarted
    const forced = engineB.refresh({ force: true })
    releaseRead()
    await Promise.all([nonForced, forced])

    assert.equal(fetchCount, 1)
    assert.equal(engineB.getSnapshot().models[0]?.id, "forced-fresh-model")
  })
})

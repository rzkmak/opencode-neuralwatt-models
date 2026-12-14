import type { ResolvedAuth } from "./auth.ts"
import type { CatalogCache } from "./cache.ts"
import type { fetchNeuralwattModels } from "./client.ts"
import type { CachedCatalogEntry, Logger, NeuralwattModel, ResolvedPluginOptions } from "./types.ts"

export interface SyncSnapshot {
  readonly accountKey: string
  readonly scope: "public" | "authenticated"
  readonly models: readonly NeuralwattModel[]
  readonly etag?: string
  readonly source: "cache-fresh" | "cache-stale" | "network" | "empty"
}

export interface CatalogSyncDeps {
  readonly options: ResolvedPluginOptions
  readonly cache: CatalogCache
  readonly resolveAuth: () => Promise<ResolvedAuth>
  readonly fetchModels: typeof fetchNeuralwattModels
  readonly onSnapshotUpdated: (snapshot: SyncSnapshot) => Promise<void> | void
  readonly logger: Logger
  readonly now?: () => number
}

function emptySnapshot(auth: Pick<ResolvedAuth, "accountKey" | "scope">): SyncSnapshot {
  return {
    accountKey: auth.accountKey,
    scope: auth.scope,
    models: [],
    source: "empty",
  }
}

export class CatalogSyncEngine {
  readonly #deps: CatalogSyncDeps
  readonly #now: () => number
  #snapshot: SyncSnapshot = {
    accountKey: "public",
    scope: "public",
    models: [],
    source: "empty",
  }
  #shutdownSignal?: AbortSignal
  #inFlight?: Promise<void>
  #inFlightController?: AbortController
  #inFlightAccountKey?: string
  #inFlightToken?: string
  #inFlightForce = false
  #pendingRefresh = false
  #pendingForce = false

  constructor(deps: CatalogSyncDeps) {
    this.#deps = deps
    this.#now = deps.now ?? (() => Date.now())
  }

  getSnapshot(): SyncSnapshot {
    return this.#snapshot
  }

  async initialize(
    shutdownSignal?: AbortSignal,
    opts: { readonly deferBackgroundRefresh?: boolean } = {},
  ): Promise<SyncSnapshot> {
    this.#shutdownSignal = shutdownSignal
    if (shutdownSignal?.aborted) {
      return this.#snapshot
    }

    const auth = await this.#deps.resolveAuth()
    const cached = await this.#deps.cache.read(auth.accountKey, this.#deps.options.cacheTtlSeconds)

    if (cached?.fresh) {
      this.#snapshot = {
        accountKey: auth.accountKey,
        scope: cached.entry.scope,
        models: cached.entry.data,
        ...(cached.entry.etag ? { etag: cached.entry.etag } : {}),
        source: "cache-fresh",
      }
      return this.#snapshot
    }

    if (cached && this.#deps.options.staleWhileRevalidate) {
      this.#snapshot = {
        accountKey: auth.accountKey,
        scope: cached.entry.scope,
        models: cached.entry.data,
        ...(cached.entry.etag ? { etag: cached.entry.etag } : {}),
        source: "cache-stale",
      }
      if (!opts.deferBackgroundRefresh) {
        // Trigger non-blocking background refresh
        void this.refresh({ force: true }).catch(() => {
          // Errors are already logged inside refresh
        })
      }
      return this.#snapshot
    }

    // Cold miss or stale hit with SWR disabled: bounded blocking fetch
    const next = await this.#fetchAndResolve(auth, cached?.entry, shutdownSignal)
    if (!shutdownSignal?.aborted) {
      this.#snapshot = next
    }
    return this.#snapshot
  }

  async refresh(opts: { readonly force?: boolean } = {}): Promise<void> {
    if (this.#shutdownSignal?.aborted) {
      return
    }

    const force = opts.force === true
    const auth = await this.#deps.resolveAuth()

    if (this.#inFlight) {
      const credentialsChanged =
        auth.accountKey !== this.#inFlightAccountKey || auth.token !== this.#inFlightToken
      if (credentialsChanged) {
        // Account switched or token rotated mid-flight: cancel stale request and schedule follow-up
        this.#pendingRefresh = true
        this.#pendingForce = this.#pendingForce || force
        this.#inFlightController?.abort()
      } else if (force && !this.#inFlightForce) {
        // A forced refresh arrived while a non-forced refresh is in flight: ensure one follow-up runs
        this.#pendingRefresh = true
        this.#pendingForce = true
      }
      return this.#inFlight
    }

    this.#inFlight = this.#runRefreshLoop(auth, force).finally(() => {
      this.#inFlight = undefined
      this.#inFlightController = undefined
      this.#inFlightAccountKey = undefined
      this.#inFlightToken = undefined
      this.#inFlightForce = false
    })

    return this.#inFlight
  }

  async #runRefreshLoop(initialAuth: ResolvedAuth, initialForce: boolean): Promise<void> {
    let auth: ResolvedAuth | undefined = initialAuth
    let force = initialForce

    while (auth && !this.#shutdownSignal?.aborted) {
      const controller = new AbortController()
      this.#inFlightController = controller
      this.#inFlightAccountKey = auth.accountKey
      this.#inFlightToken = auth.token
      this.#inFlightForce = force

      const combinedSignal = this.#shutdownSignal
        ? AbortSignal.any([this.#shutdownSignal, controller.signal])
        : controller.signal

      const cached = await this.#deps.cache.read(
        auth.accountKey,
        this.#deps.options.cacheTtlSeconds,
      )

      if (!force && cached?.fresh) {
        if (!combinedSignal.aborted) {
          const next: SyncSnapshot = {
            accountKey: auth.accountKey,
            scope: cached.entry.scope,
            models: cached.entry.data,
            ...(cached.entry.etag ? { etag: cached.entry.etag } : {}),
            source: "cache-fresh",
          }
          await this.#commitSnapshot(next)
        }
      } else {
        const next = await this.#fetchAndResolve(auth, cached?.entry, combinedSignal)
        if (!combinedSignal.aborted) {
          await this.#commitSnapshot(next)
        }
      }

      if (this.#pendingRefresh && !this.#shutdownSignal?.aborted) {
        this.#pendingRefresh = false
        force = this.#pendingForce
        this.#pendingForce = false
        auth = await this.#deps.resolveAuth()
      } else {
        auth = undefined
      }
    }
  }

  async #fetchAndResolve(
    auth: ResolvedAuth,
    cachedEntry: CachedCatalogEntry | undefined,
    signal?: AbortSignal,
  ): Promise<SyncSnapshot> {
    const result = await this.#deps.fetchModels({
      baseUrl: this.#deps.options.baseUrl,
      ...(auth.token ? { token: auth.token } : {}),
      ...(cachedEntry?.etag ? { etag: cachedEntry.etag } : {}),
      timeoutMs: this.#deps.options.timeoutMs,
      ...(signal ? { signal } : {}),
    })

    if (result.status === "ok") {
      const entry: CachedCatalogEntry = {
        schemaVersion: 1,
        fetchedAt: this.#now(),
        scope: result.scope,
        data: result.models,
        ...(result.etag ? { etag: result.etag } : {}),
      }
      await this.#deps.cache.write(auth.accountKey, entry)
      return {
        accountKey: auth.accountKey,
        scope: result.scope,
        models: result.models,
        ...(result.etag ? { etag: result.etag } : {}),
        source: "network",
      }
    }

    if (result.status === "not_modified" && cachedEntry) {
      const touched = await this.#deps.cache.touch(auth.accountKey, cachedEntry, result.etag)
      return {
        accountKey: auth.accountKey,
        scope: touched.scope,
        models: touched.data,
        ...(touched.etag ? { etag: touched.etag } : {}),
        source: "cache-fresh",
      }
    }

    if (result.status === "error" && result.reason !== "aborted") {
      this.#deps.logger.warn(result.message, {
        reason: result.reason,
        ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
        accountKey: auth.accountKey,
      })
    }

    if (cachedEntry) {
      return {
        accountKey: auth.accountKey,
        scope: cachedEntry.scope,
        models: cachedEntry.data,
        ...(cachedEntry.etag ? { etag: cachedEntry.etag } : {}),
        source: "cache-stale",
      }
    }

    return emptySnapshot(auth)
  }

  async #commitSnapshot(next: SyncSnapshot): Promise<void> {
    if (this.#shutdownSignal?.aborted) return

    const prev = this.#snapshot
    const changed =
      prev.accountKey !== next.accountKey ||
      prev.scope !== next.scope ||
      prev.source !== next.source ||
      prev.etag !== next.etag ||
      prev.models !== next.models

    this.#snapshot = next
    if (changed) {
      await this.#deps.onSnapshotUpdated(next)
    }
  }
}

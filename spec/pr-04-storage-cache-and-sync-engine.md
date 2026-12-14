# PR 4: `ctx.storage` Cache Layer & Refresh Coalescing Engine

- **Depends on:** PR 3
- **Blocks:** PR 5
- **Estimated Size:** ~280 LOC + resilience tests

---

## 1. Objective

Implement OpenCode 2's plugin-scoped `ctx.storage` cache layer (`src/cache.ts`) and the catalog synchronization engine (`src/sync.ts`) that orchestrates fresh hits, stale-while-revalidate startup, `304 Not Modified`, stale-on-error fallback, corrupt cache eviction, and in-flight refresh coalescing.

---

## 2. Scope & Deliverables

### 2.1 Files to Add

| File | Responsibility |
| --- | --- |
| `src/cache.ts` | `CatalogCache` wrapping `ctx.storage` (`read`, `write`, `touch`, `remove`, schema validation, TTL check). |
| `src/sync.ts` | `CatalogSyncEngine` orchestrating startup load (`initialize`) and live refreshes (`refresh`), with in-flight deduplication and account-switch cancellation. |
| `test/cache.test.ts` | Unit tests for storage key isolation, TTL expiry, corrupt entry eviction, and storage error fail-open. |
| `test/sync.test.ts` | Unit & resilience tests for fresh hit, SWR, cold miss, `304`, stale-on-error, timeout fallback, and refresh coalescing. |

### 2.2 Out of Scope

- `Model.Info` mapping (PR 2) or `ctx.provider.transform` / `Plugin.define` (PR 5).

---

## 3. Detailed Specification

### 3.1 `src/cache.ts`

```ts
import type { Plugin } from "@opencode/plugin"
import type { CachedCatalogEntry, Logger } from "./types.js"

export const CACHE_KEY_PREFIX = "models/v1/"

export interface CacheReadResult {
  readonly entry: CachedCatalogEntry
  readonly fresh: boolean
}

export class CatalogCache {
  constructor(
    private readonly storage: Pick<Plugin.Context["storage"], "get" | "set" | "remove">,
    private readonly logger: Logger,
    private readonly now: () => number = () => Date.now(),
  ) {}

  keyFor(accountKey: string): string // `${CACHE_KEY_PREFIX}${accountKey}`
  async read(accountKey: string, ttlSeconds: number): Promise<CacheReadResult | undefined>
  async write(accountKey: string, entry: CachedCatalogEntry): Promise<void>
  async touch(accountKey: string, existing: CachedCatalogEntry, etag?: string): Promise<CachedCatalogEntry>
  async remove(accountKey: string): Promise<void>
}
```

**Validation & Resilience Rules:**
- **Schema Validation:** On `read()`, verify the stored value is an object with `schemaVersion === 1`, finite `fetchedAt`, `scope === "public" | "authenticated"`, `Array.isArray(data)`, and optional string `etag`.
- **Corrupt Cache Recovery:** If the stored value fails validation, log one warning, call `storage.remove(key)` (best-effort), and return `undefined`.
- **Freshness:** `ttlSeconds > 0 && now() - entry.fetchedAt < ttlSeconds * 1000`.
- **Storage Errors:** Any exception thrown by `storage.get`, `storage.set`, or `storage.remove` is caught and logged; never throws out of `CatalogCache`.
- **No Secrets:** `CachedCatalogEntry` stores only catalog metadata (`schemaVersion`, `fetchedAt`, `scope`, `etag`, `data`).

### 3.2 `src/sync.ts`

```ts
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
```

**Startup (`initialize(shutdownSignal)`):**
1. Resolve auth via `resolveAuth()`. If `auth.scope === "public"`, log a single warning once per unauthenticated state noting gated Preview models will not be unlocked.
2. Read `cache.read(auth.accountKey, options.cacheTtlSeconds)`.
3. Branch cleanly:
   - **Fresh hit:** Store snapshot (`source: "cache-fresh"`) and return immediately (**0ms network I/O**).
   - **Stale hit & `options.staleWhileRevalidate === true`:** Store stale snapshot (`source: "cache-stale"`), schedule non-blocking `void refresh({ force: true })`, and return immediately.
   - **Cold miss OR stale hit with `staleWhileRevalidate === false`:** Execute bounded `fetchModels` (passing cached `etag` if present, `timeoutMs`, and `shutdownSignal`):
     - `ok`: write to cache, store snapshot (`source: "network"`).
     - `not_modified`: `cache.touch(...)`, store cached models (`source: "cache-fresh"`).
     - `error`: log warning once; if stale cache exists for the same `accountKey`, retain stale snapshot (`source: "cache-stale"`), else set empty snapshot (`source: "empty"`).

**Live Refresh (`refresh({ force?: boolean })`) & Coalescing:**
- Track `inFlight: Promise<void> | undefined`, `inFlightController: AbortController | undefined`, `inFlightAccountKey: string | undefined`, and `pendingRefresh: boolean`.
- If `refresh()` is called while `inFlight` is running:
  - Resolve the latest auth (or mark `pendingRefresh = true`); if the active `accountKey` changed mid-flight, abort `inFlightController` so the stale account's request cannot overwrite the new account's snapshot.
  - Return the active promise (coalescing bursty calls).
- When a refresh completes and produces a changed snapshot (different `accountKey` or updated `models`), update the current snapshot and invoke `await onSnapshotUpdated(snapshot)`.
- If `shutdownSignal.aborted`, stop immediately and do not invoke `onSnapshotUpdated`.

---

## 4. Test Plan & Acceptance Criteria

### Unit Tests (`test/cache.test.ts`)
1. Round-trip `write` → `read` returns `fresh: true` within TTL and `fresh: false` after TTL expires (using injectable `now()`).
2. `ttlSeconds: 0` always returns `fresh: false`.
3. `touch` updates `fetchedAt` and preserves `data` + updated `etag`.
4. Corrupt JSON / wrong `schemaVersion` / missing `data` array triggers `storage.remove`, logs warning, and returns `undefined`.
5. Throwing `storage.get` / `storage.set` fails open without throwing.

### Resilience & Concurrency Tests (`test/sync.test.ts`)
1. **Fresh hit:** 0 `fetchModels` calls on `initialize()`; snapshot populated from cache.
2. **SWR startup:** Stale cache returns immediately with `source: "cache-stale"`, then background refresh completes and calls `onSnapshotUpdated` with fresh models.
3. **Cold miss + `200 OK`:** Writes cache and returns `source: "network"`.
4. **Expired cache + `304 Not Modified`:** Sends `If-None-Match`, updates `fetchedAt`, retains models, avoids unnecessary empty state.
5. **Timeout / `503` / `401` on refresh:** Falls back to stale cache if present, or fails open with `source: "empty"` on cold miss; logs a single warning.
6. **Scope upgrade (`public` → `cred:123`):** Cached `"public"` entry is not reused; triggers fresh authenticated fetch.
7. **Coalescing:** 3 simultaneous `refresh()` calls trigger only 1 HTTP call (or 2 if `accountKey` switches mid-flight, with the newer account winning).
8. **Shutdown abort:** Aborting `shutdownSignal` cancels in-flight refresh and suppresses `onSnapshotUpdated`.

### Definition of Done
- `bun run typecheck` and `bun test` pass with deterministic fake clocks and zero real network I/O.

# PR 5: Provider Transform, Event Subscriptions & Plugin Entrypoint

- **Depends on:** PR 2, PR 4
- **Blocks:** PR 6
- **Estimated Size:** ~250 LOC + integration tests

---

## 1. Objective

Implement the synchronous, replayable `ctx.provider.transform` merge logic (`src/transform.ts`) and wire all modules into the OpenCode 2 `Plugin.define` server entrypoint (`src/index.ts`) with live event subscriptions, optional periodic refresh timer, and deterministic cleanup.

---

## 2. Scope & Deliverables

### 2.1 Files to Add

| File | Responsibility |
| --- | --- |
| `src/transform.ts` | `applyNeuralwattProviderTransform(editor, models, options)` implementing Local-Wins merge and provider bootstrap fallback. |
| `src/index.ts` | Default export `Plugin.define({ id: "neuralwatt.models", async setup(ctx) { ... } })` wiring config, auth, cache, sync engine, provider transform, event loop, refresh timer, and cleanup. |
| `test/transform.test.ts` | Unit tests for Local-Wins merge, `overrideLocal: true`, empty snapshot no-op, and provider bootstrap. |
| `test/plugin.test.ts` | End-to-end mock-`Context` integration tests covering startup, event-triggered refresh (`credential.switched`, `credential.updated`, `integration.updated`, `models-dev.refreshed`), timer refresh, and cleanup disposal. |

### 2.2 Out of Scope

- Publishing verification, final README, and live OpenCode 2 CLI manual E2E checks (PR 6).

---

## 3. Detailed Specification

### 3.1 `src/transform.ts`

```ts
import { Integration, type Model, type Plugin, Provider } from "@opencode/plugin"
import type { ResolvedPluginOptions } from "./types.ts"

type ProviderEditor = Parameters<Parameters<Plugin.Context["provider"]["transform"]>[0]>[0]

export function applyNeuralwattProviderTransform(
  editor: ProviderEditor,
  discoveredModels: readonly Model.Info[],
  options: Pick<ResolvedPluginOptions, "providerBaseUrl" | "overrideLocal">,
): void
```

**Behavior:**
1. If `discoveredModels.length === 0`, return immediately (fail-open; never mutate or wipe `neuralwatt` when discovery is empty).
2. Look up `const providerID = Provider.ID.make("neuralwatt")` and `const existing = editor.get(providerID)`.
3. **Provider bootstrap (`!existing`):**
   - Call `editor.add(...)`:
     ```ts
     editor.add({
       info: {
         ...Provider.Info.empty(providerID),
         name: "Neuralwatt",
         activation: "auto",
         integrationID: Integration.ID.make("neuralwatt"),
         package: "@opencode/ai/providers/openai-compatible",
         settings: { baseURL: options.providerBaseUrl },
       },
       models: discoveredModels,
     })
     ```
4. **Existing provider merge (`existing` present):**
   - Copy `const merged = new Map<string, Model.Info>(existing.models)`.
   - For each `model` in `discoveredModels`:
     - If `!options.overrideLocal && merged.has(model.id)` → `continue` (**Local-Wins**).
     - Otherwise `merged.set(model.id, model)`.
   - Call `editor.models.set(providerID, Array.from(merged.values()))`.
5. Must remain 100% synchronous, pure with respect to inputs, and safe to replay arbitrarily many times.

### 3.2 `src/index.ts` (`Plugin.define`)

```ts
import { Plugin, Provider } from "@opencode/plugin"
```

**`setup(ctx)` Sequence:**
1. Parse `const options = parseOptions(ctx.options, logger)`.
2. Create `const shutdownController = new AbortController()`.
3. Create mutable in-memory snapshot `{ models: [] as Model.Info[] }` captured by the transform callback.
4. Instantiate `CatalogCache(ctx.storage, logger)` and `CatalogSyncEngine`:
   - `onSnapshotUpdated(snapshot)` maps `snapshot.models` via `mapNeuralwattCatalog(snapshot.models, options, providerID)`, updates `state.models`, and calls `await ctx.provider.reload()` (guarding against `shutdownController.signal.aborted`).
5. Run `await syncEngine.initialize(shutdownController.signal)` and populate initial `state.models = mapNeuralwattCatalog(...)` (wrapped in `try/catch` for fail-open startup).
6. Register the provider transform:
   ```ts
   await ctx.provider.transform((editor) => {
     applyNeuralwattProviderTransform(editor, state.models, options)
   })
   ```
7. Start the OpenCode 2 event listener loop (fire-and-forget async IIFE bound to `shutdownController.signal`):
   - Subscribe to `["credential.updated", "credential.switched", "integration.updated", "models-dev.refreshed"]`.
   - For `credential.updated` / `credential.switched`: ignore events where `event.data.integrationID !== "neuralwatt"`; otherwise call `await syncEngine.refresh({ force: true })`.
   - For `integration.updated`: call `await syncEngine.refresh({ force: false })`.
   - For `models-dev.refreshed`: call `await ctx.provider.reload()`.
   - Swallow `AbortError` when `shutdownController.signal.aborted`; log unexpected stream errors once without crashing.
8. If `options.refreshIntervalSeconds > 0`, schedule `setInterval(() => void syncEngine.refresh({ force: true }), options.refreshIntervalSeconds * 1000)` (calling `.unref?.()` so tests/processes don't hang).
9. Return cleanup function:
   ```ts
   return () => {
     if (timer) clearInterval(timer)
     shutdownController.abort()
   }
   ```

> **Note on Dependency Injection for Testing:** Export a `createNeuralwattPlugin(deps?)` factory alongside `export default Plugin.define(...)` so `test/plugin.test.ts` can inject a custom `fetchImpl` and fake clock without monkey-patching globals.

---

## 4. Test Plan & Acceptance Criteria

### Transform Unit Tests (`test/transform.test.ts`)
1. **Local-Wins (`overrideLocal: false`):** Existing `qwen-3.8-27b` sentinel object in `editor.get("neuralwatt").models` is preserved by reference while `qwen-3.8-27b-flex` is added.
2. **Override mode (`overrideLocal: true`):** Live `qwen-3.8-27b` replaces existing entry while unrelated local-only models remain preserved.
3. **Empty discovered list:** `editor.models.set` and `editor.add` are not called.
4. **Provider bootstrap:** When `editor.get("neuralwatt")` is `undefined`, `editor.add` is called with `@opencode/ai/providers/openai-compatible` and `options.providerBaseUrl`.
5. **Replayability:** Invoking the transform twice against fresh editors yields identical results.

### Integration Tests (`test/plugin.test.ts`)
1. **Cold startup:** `setup(ctx)` resolves credential, fetches fixture, writes `ctx.storage`, and registers transform exposing `-flex` and `-speed` models while preserving pre-existing `models.dev` entries.
2. **Warm startup:** With fresh `ctx.storage`, `setup(ctx)` makes 0 HTTP requests and immediately populates models.
3. **Credential switch event:** Pushing `{ type: "credential.switched", data: { integrationID: "neuralwatt", credentialID: "cred_2" } }` into the mock `ctx.event.subscribe` stream triggers an authenticated fetch with the new key and calls `ctx.provider.reload()`.
4. **Unrelated credential event ignored:** Pushing `{ type: "credential.switched", data: { integrationID: "openai", credentialID: "cred_x" } }` triggers 0 fetches and 0 reloads.
5. **`models-dev.refreshed` event:** Triggers `ctx.provider.reload()` without refetching NeuralWatt HTTP.
6. **Cleanup:** Calling the returned cleanup function aborts `ctx.event.subscribe`'s `AbortSignal` and clears the refresh interval.
7. **Fail-open startup:** Network rejection + empty cache still completes `setup(ctx)` cleanly without throwing.

### Definition of Done
- `npm run typecheck` and `npm test` pass with 100% green unit & integration suites.
- Default export matches `Plugin.define({ id: "neuralwatt.models", setup })` from `@opencode/plugin`.

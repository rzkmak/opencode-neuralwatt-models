# Implementation Plan & PR Breakdown: `opencode-neuralwatt-models`

This directory breaks down [neuralwatt_opencode_plugin_specification.md](../neuralwatt_opencode_plugin_specification.md) into **6 granular, independently reviewable Pull Requests**. Each PR is scoped to ~150–350 lines of production code plus tests, maintains a green build/test suite at every step, and builds cleanly on the previous PR's interfaces.

---

## PR Roadmap & Dependency Graph

```mermaid
flowchart LR
    PR1["PR 1: Scaffold, Types & Config"] --> PR2["PR 2: Model Filter & Mapper"]
    PR1 --> PR3["PR 3: Auth Resolver & HTTP Client"]
    PR3 --> PR4["PR 4: ctx.storage Cache & Sync Engine"]
    PR2 --> PR5["PR 5: Provider Transform & Plugin Entrypoint"]
    PR4 --> PR5
    PR5 --> PR6["PR 6: Packaging, Docs & E2E Verification"]
```

> **Parallelization Note:** After PR 1 merges, **PR 2** (pure model mapper) and **PR 3** (auth + HTTP client) have zero file overlap and can be developed and reviewed in parallel.

---

## PR Summary Matrix

| PR | Spec Document | Scope | Primary Files | Verification |
| --- | --- | --- | --- | --- |
| **PR 1** | [pr-01-project-scaffold-and-config.md](./pr-01-project-scaffold-and-config.md) | Package scaffold, NeuralWatt/cache TypeScript types, `ctx.options` parser, live API fixture | `package.json`, `tsconfig.json`, `src/types.ts`, `src/config.ts`, `test/fixtures/neuralwatt-models.json`, `test/config.test.ts` | `npm test`, `npm run typecheck` |
| **PR 2** | [pr-02-model-mapper-and-filters.md](./pr-02-model-mapper-and-filters.md) | Exclusion filters, `Model.Info` field mapping, reasoning `variants`/`settings`, optional `experimental.speed` | `src/mapper.ts`, `test/mapper.test.ts` | Fixture-driven unit tests |
| **PR 3** | [pr-03-auth-and-http-client.md](./pr-03-auth-and-http-client.md) | OpenCode 2 `ctx.integration.connection` token resolution, account cache key hashing, bounded `/v1/models` HTTP client | `src/auth.ts`, `src/client.ts`, `test/auth.test.ts`, `test/client.test.ts` | Mock integration & stubbed `fetch` tests |
| **PR 4** | [pr-04-storage-cache-and-sync-engine.md](./pr-04-storage-cache-and-sync-engine.md) | `ctx.storage` durable cache, SWR startup, `304 Not Modified`, stale-on-error, corrupt recovery, refresh coalescing | `src/cache.ts`, `src/sync.ts`, `test/cache.test.ts`, `test/sync.test.ts` | Resilience & concurrency unit tests |
| **PR 5** | [pr-05-provider-transform-and-plugin-lifecycle.md](./pr-05-provider-transform-and-plugin-lifecycle.md) | Local-Wins `ctx.provider.transform`, provider bootstrap, `Plugin.define` entrypoint, event subscriptions, cleanup | `src/transform.ts`, `src/index.ts`, `test/transform.test.ts`, `test/plugin.test.ts` | Mock OpenCode 2 `Context` integration tests |
| **PR 6** | [pr-06-e2e-verification-and-packaging.md](./pr-06-e2e-verification-and-packaging.md) | Tarball packaging verification, user documentation (`README.md`), OpenCode 2 live E2E verification | `README.md`, `package.json` polish, `scripts/verify-pack.ts` | `npm pack` smoke test + OpenCode 2 live checks |

---

## Cross-Cutting Architectural Invariants

Reviewers should enforce these invariants across every PR:

1. **OpenCode 2 Native APIs Only:** Use `@opencode/plugin` (`Plugin.define`, `ctx.provider.transform`, `ctx.integration.connection`, `ctx.storage`, `ctx.event.subscribe`). Never reference removed APIs (`ctx.catalog`), V1 `@opencode-ai/plugin`, or `~/.local/share/opencode/auth.json`.
2. **Synchronous, Replayable Transforms:** `ctx.provider.transform` callbacks perform zero I/O; all async operations update in-memory state and call `await ctx.provider.reload()`.
3. **Zero Secret Leakage:** Bearer tokens and raw `Credential.Value` objects must never appear in logs, thrown error messages, or `ctx.storage` keys/values.
4. **Fail-Open Startup:** No network timeout, non-2xx response, corrupt cache, or invalid plugin option may throw an unhandled error out of `setup(ctx)` or block startup beyond `timeoutMs`.
5. **No Bundled Host Modules:** `@opencode/plugin` and `effect` are supplied by the OpenCode 2 host runtime and must never be bundled into published artifacts.

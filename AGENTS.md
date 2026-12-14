# AGENTS.md — `opencode-neuralwatt-models`

Working guide for AI agents and contributors developing the `opencode-neuralwatt-models` **OpenCode 2** server plugin.

---

## 1. Project Overview & Source of Truth

This repository implements an OpenCode 2 server plugin (`id: "neuralwatt.models"`) that syncs NeuralWatt's live `/v1/models` catalog (standard, preview, `-flex`, `-speed`, limits, pricing, and reasoning effort variants) into OpenCode 2's `neuralwatt` provider with Local-Wins merge semantics.

Always read the relevant specification before writing code:

- **Master technical specification:** `neuralwatt_opencode_plugin_specification.md`
- **PR roadmap & dependency graph:** `spec/README.md`
- **Granular PR specs:** `spec/pr-01-*.md` through `spec/pr-06-*.md`

Do not invent requirements outside the active PR spec. If a change spans beyond the current PR's scope, defer it to the appropriate follow-up PR.

---

## 2. OpenCode 2 Plugin Platform Rules (Strict)

Target runtime: **OpenCode 2.x** (`@opencode/plugin` >= `2.5.1`), ESM (`"type": "module"`), Promise API (`Plugin.define`).

### Required OpenCode 2 Patterns

- **Entrypoint:** Default-export `Plugin.define({ id: "neuralwatt.models", async setup(ctx) { ... return cleanup } })` from `@opencode/plugin`.
- **Catalog injection:** Use `ctx.provider.transform((editor) => ...)` to register/merge source models on the `neuralwatt` provider.
  - Transform callbacks **must be synchronous, cheap, and replayable** (zero I/O inside the callback).
  - Perform async work (`fetch`, `ctx.storage`, `ctx.integration`) outside the transform, update an in-memory snapshot, and call `await ctx.provider.reload()`.
- **Credential resolution:** Use `ctx.integration.connection.active("neuralwatt")` + `ctx.integration.connection.resolve(connection)` (handling `Credential.Key`, `Credential.OAuth`, and `EnvInfo`), with `process.env.NEURALWATT_API_KEY` and unauthenticated `"public"` fallbacks.
- **Caching:** Use OpenCode 2's plugin-scoped durable storage `ctx.storage` (`get` / `set` / `remove`) under `models/v1/<accountKey>`.
- **Live reactivity:** Use `ctx.event.subscribe({ types: ["credential.updated", "credential.switched", "integration.updated", "models-dev.refreshed"], signal })` and abort its `AbortController` in the cleanup callback returned by `setup(ctx)`.
- **Schema constructors:** Import `Model`, `Provider`, `Integration`, `Plugin` from `@opencode/plugin` and use branded helpers (`Model.ID.make`, `Model.VariantID.make`, `Model.Cost.fields.input.make`, `Provider.ID.make`, `Integration.ID.make`).
- **`Model.Info` shape:**
  - `limit`: `{ context, input?, output }` (`max_prompt_tokens` → `limit.input`; null `max_output_tokens` → `defaultMaxOutputTokens`).
  - `capabilities`: `{ tools, input, output }`.
  - `cost`: `Model.Cost[]` array (never a flat object; emit `[]` when `pricing_tbd === true`).
  - `variants`: `Model.Variant[]` array built strictly from `metadata.reasoning.supported_efforts` (excluding `"none"` when `mandatory === true`), each setting `settings: { reasoningEffort: effort }`.
  - Default effort: `model.settings = { reasoningEffort: default_effort }` (verified to lower to `reasoning_effort` in `@opencode/ai/providers/openai-compatible`).

### Forbidden V1 / Legacy Anti-Patterns

- **Never** import `@opencode-ai/plugin` (OpenCode V1).
- **Never** call `ctx.catalog.transform` (removed in OpenCode 2; fails to load).
- **Never** read `~/.local/share/opencode/auth.json` directly or bypass `ctx.integration.connection`.
- **Never** manage custom disk cache files in `~/.cache/opencode/` when `ctx.storage` is available.
- **Never** map to flat V1/`models.dev` keys (`tool_call`, `cost.input`, `modalities.input`) on `Model.Info`.
- **Never** configure single-file local paths (e.g. `.../index.ts`) in `opencode.json(c)` `plugins` — OpenCode 2 requires directory paths.
- **Never** bundle `@opencode/plugin` or `effect` into published artifacts; the OpenCode host provides them at runtime.

---

## 3. Repository & Module Architecture

Keep pure logic cleanly separated from I/O so every module is unit-testable without real network calls or a live OpenCode server:

```text
src/
├── types.ts       # NeuralWatt API, cache, options, and logger types (pure)
├── config.ts      # ctx.options parsing, defaults, clamping, URL helpers (pure)
├── mapper.ts      # Exclusion filters & NeuralWatt -> Model.Info mapping (pure)
├── auth.ts        # ctx.integration.connection + env auth & account key hashing
├── client.ts      # Bounded GET /v1/models fetch (timeout, ETag, AbortSignal)
├── cache.ts       # ctx.storage read/write/touch/remove & corrupt-entry recovery
├── sync.ts        # Startup (fresh/SWR/cold) & coalesced refresh state machine
├── transform.ts   # Synchronous Local-Wins ProviderEditor merge & bootstrap (pure)
└── index.ts       # Plugin.define entrypoint, event loop, timer, cleanup
```

Export a testable factory (`createNeuralwattPlugin(deps?)`) alongside `export default Plugin.define(...)` in `src/index.ts` so integration tests inject mock `fetch` and clocks without mutating globals.

---

## 4. Non-Negotiable Engineering Invariants

1. **Local-Wins Default:** When `overrideLocal: false` (default), never overwrite or mutate existing `models.dev` entries in `editor.get("neuralwatt").models`.
2. **Never Synthesize Tiers:** Trust NeuralWatt's `/v1/models` list; never invent `-flex` or `-speed` IDs client-side.
3. **Fail-Open Everywhere:** Invalid options, timeouts, 4xx/5xx responses, malformed JSON, corrupt `ctx.storage` entries, or integration errors must be caught and logged gracefully—`setup(ctx)` must never crash or hang OpenCode startup.
4. **Zero Secret Leakage:** Never log Bearer tokens, `Authorization` headers, or raw `Credential.Value` objects, and never write raw tokens into `ctx.storage` keys or values. Use opaque `cred:<id>` or truncated SHA-256 hashes for env keys.
5. **Deterministic Cleanup & Coalescing:** Every timer, event subscription, and in-flight HTTP request must terminate on plugin cleanup. Overlapping refreshes must coalesce and abort stale-account requests if credentials switch mid-flight.

---

## 5. Toolchain, Testing & Verification

Use **npm** and **Node.js 24+** (`node --test` with native TypeScript execution) for dependency management, typechecking, testing, and packaging checks:

```bash
npm install
npm run typecheck   # tsc --noEmit (strict: true, noUncheckedIndexedAccess: true)
npm test            # node --test (fast, deterministic unit & mock-context tests; 0 real network calls)
npm run verify:pack # PR 6: validates npm pack tarball contents & entrypoint import
```

- Use erasable TypeScript syntax (`erasableSyntaxOnly: true`) and explicit `.ts` relative imports (`allowImportingTsExtensions: true`) so files run directly in both Node 24 (`node --test`) and OpenCode 2 without a build step.

### Testing Standards

- Unit & integration tests **must not** hit the live internet; use `test/fixtures/neuralwatt-models.json`, stubbed `fetchImpl`, injectable clocks (`now`), and an in-memory OpenCode 2 `Context` mock.
- Cover all known live NeuralWatt edge cases:
  - Decision models excluded (`bison-1`, `mammoth-1`, `nw-decision`).
  - Null `max_output_tokens` fallback (`glm-5.3`, `kimi-k3.1-pro`, `nw-large`).
  - Mandatory reasoning omits `"none"` (`glm-5.3`); disabled reasoning emits `variants: []` (`qwen3.6-35b-fast`); default `"none"` preserved (`gemma-4-31b`).
  - `pricing_tbd: true` emits `cost: []`.
  - Timeout abort, `304 Not Modified`, SWR refresh, stale-on-error, corrupt cache recovery, credential-switch event reload, and cleanup disposal.

### Live OpenCode 2 Smoke Verification (PR 6 / Pre-Release)

```bash
opencode --version
opencode plugin list
opencode run --model neuralwatt/qwen-3.8-27b-flex#medium "Reply with OK"
```

---

## 6. PR Workflow & Commit Conventions

- Follow the 6-PR sequence in `spec/README.md` (PR 2 and PR 3 may be developed in parallel after PR 1).
- Create one focused branch per PR from `master` (e.g. `feat/pr-01-scaffold-and-config`).
- Keep PRs small (~150–350 LOC excluding fixtures) and strictly aligned to the PR's spec and Definition of Done.
- Use **Conventional Commits**: `<type>(<scope>): <imperative lowercase summary>` (e.g. `feat(mapper): map reasoning effort variants`), header ≤ 72 chars (prefer ≤ 50), no trailing period, and no AI attribution trailers.
- Before committing or opening a PR, verify `npm run typecheck` and `npm test` pass with a clean `git diff`.

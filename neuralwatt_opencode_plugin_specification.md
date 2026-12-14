# Technical Specification: `opencode-neuralwatt-models` (OpenCode 2 Plugin)

> **Target Runtime:** OpenCode 2.x (`@opencode/plugin` >= 2.5.x, server plugin)
> **Plugin ID:** `neuralwatt.models`
> **Package Name:** `opencode-neuralwatt-models`

---

## 1. Overview & Goals

OpenCode 2 populates built-in provider metadata from the static `models.dev` catalog. Because `models.dev` lags behind NeuralWatt's live API, newly released preview models, **flex-tier** variants (`{model}-flex`), **speed-tier** variants (`{model}-speed`), accurate prompt/output limits, pricing updates, and per-model **reasoning effort** controls are frequently missing or outdated.

This plugin is an **OpenCode 2 server plugin** (no TUI, GUI, or RPC parts required) that synchronizes NeuralWatt's live model catalog into OpenCode's `provider` domain using the official `@opencode/plugin` v2 API.

### Goals

1. **Live Catalog Sync via `ctx.provider.transform`:** Discover standard, preview, speed, and `-flex` chat models from `GET https://api.neuralwatt.com/v1/models` and register them into OpenCode 2's `neuralwatt` provider source inventory.
2. **Native OpenCode 2 Authentication:** Resolve the active `neuralwatt` credential through OpenCode 2's `ctx.integration.connection` API (with `NEURALWATT_API_KEY` env fallback) so account-granted private/preview models are unlocked without reading legacy V1 auth files.
3. **Accurate `Model.Info` & Reasoning Effort Mapping:** Transform NeuralWatt metadata into strongly typed `@opencode/schema` `Model.Info` records, including `limit.input`, null-safe `limit.output`, tiered `cost`, modalities, and `variants` mapped directly from `metadata.reasoning.supported_efforts` to `settings.reasoningEffort`.
4. **Local-Wins Merge:** Preserve existing `models.dev` entries and user `opencode.json(c)` overrides by default when a model ID already exists.
5. **Resilient, Non-Blocking Startup & Live Refresh:** Persist cached catalogs in OpenCode 2's plugin-scoped `ctx.storage`, enforce strict HTTP timeouts, support stale-while-revalidate and `ETag` conditional requests, automatically refresh on credential/integration events, and fail open on any error.

### Non-Goals

- Intercepting or rewriting inference-time HTTP requests/responses (handled natively by OpenCode 2's `@opencode/ai/providers/openai-compatible` provider).
- Supporting non-chat decision endpoints (`POST /v1/systemone`, e.g., `bison-1`, `mammoth-1`, `nw-decision`).
- Supporting OpenCode V1 (`@opencode-ai/plugin`) entrypoints or legacy `~/.local/share/opencode/auth.json` file parsing.

---

## 2. OpenCode 2 Plugin Architecture & Packaging

### 2.1 Package Layout

An OpenCode 2 plugin is an ES module package (or local plugin directory) whose server entrypoint default-exports a `Plugin.define(...)` definition from `@opencode/plugin`.

```text
opencode-neuralwatt-models/
├── package.json
├── tsconfig.json
├── src/
│   ├── index.ts          # Plugin.define entrypoint & lifecycle wiring
│   ├── config.ts         # ctx.options parsing & defaults
│   ├── auth.ts           # ctx.integration.connection + env token resolution
│   ├── client.ts         # /v1/models HTTP client (timeout, ETag, AbortSignal)
│   ├── cache.ts          # ctx.storage cache read/write/invalidation
│   ├── mapper.ts         # NeuralWattModel -> Model.Info filtering & mapping
│   └── types.ts          # NeuralWatt API & internal cache types
└── test/
    ├── fixtures/
    │   └── neuralwatt-models.json
    ├── mapper.test.ts
    ├── cache.test.ts
    └── plugin.test.ts
```

```json title="package.json"
{
  "name": "opencode-neuralwatt-models",
  "version": "0.1.0",
  "type": "module",
  "exports": {
    ".": "./src/index.ts"
  },
  "files": ["src"],
  "dependencies": {
    "@opencode/plugin": "^2.5.1"
  }
}
```

> **Runtime Module Rules:** OpenCode 2 provides `@opencode/plugin` (and `effect` / public `effect/*` subpaths) from the host runtime when loading plugins. Do **not** bundle `@opencode/plugin` or `effect` into published artifacts. This specification targets the Promise API (`@opencode/plugin`); an equivalent Effect-native implementation (`@opencode/plugin/effect`) may be substituted if desired.

### 2.2 Entrypoint & Lifecycle Contract

```ts title="src/index.ts"
import { Plugin } from "@opencode/plugin"

export default Plugin.define({
  id: "neuralwatt.models",
  async setup(ctx) {
    // 1. Parse & validate ctx.options
    // 2. Resolve active neuralwatt credential + load initial snapshot (cache / fetch)
    // 3. Register synchronous, replayable ctx.provider.transform(...)
    // 4. Subscribe to credential/integration/models-dev events + optional refresh timer
    // 5. Return cleanup function (abort event loop, cancel in-flight fetch, clear timer)
    return () => {
      // cleanup
    }
  },
})
```

**Lifecycle Guarantees:**

- Every transform registered via `ctx.provider.transform(...)` is automatically scoped to the plugin and disposed when the plugin unloads or reloads.
- The `setup` cleanup function **must** abort the `ctx.event.subscribe` `AbortController`, abort any in-flight HTTP requests, and clear any `setInterval` refresh timer.

### 2.3 Loading & Distribution Modes

OpenCode 2 supports three loading mechanisms for this plugin:

1. **Auto-discovery (zero config):** Place the plugin directory at `~/.config/opencode/plugins/neuralwatt-models/` (global) or `.opencode/plugins/neuralwatt-models/` (project).
2. **Configured local directory:** Reference the **directory** (not a `.ts` file—OpenCode 2 skips configured single-file local paths with a warning) in `opencode.json(c)`:
   ```jsonc
   {
     "plugins": [
       {
         "package": "~/.config/opencode/plugins/neuralwatt-models",
         "options": { "cacheTtlSeconds": 3600 }
       }
     ]
   }
   ```
3. **Published npm / Git package:** Install via `opencode plugin add opencode-neuralwatt-models@latest` or `opencode plugin add github:<owner>/opencode-neuralwatt-models#master`.

---

## 3. Runtime Architecture & Data Flow

### 3.1 Why `ctx.provider.transform` (and NOT `ctx.catalog` or `ctx.model.transform`)

- Earlier pre-release OpenCode builds used `ctx.catalog.transform`, which has been removed and **fails to load** in OpenCode 2.
- OpenCode 2 separates catalog state into two domains:
  - **`ctx.provider.transform`**: Contributes provider definitions and source model inventories (`ProviderRecord`: `{ provider: Provider.Info, models: ReadonlyMap<string, Model.Info>, sourceConnection?: ConnectionInfo }`).
  - **`ctx.model.transform`**: Applies policies and overrides to materialized active-provider candidate models *after* provider transforms and availability resolve.
- **Synchronous, replayable transforms:** Transform callbacks must be synchronous, cheap, and free of I/O. External async work (`ctx.integration.connection`, `ctx.storage`, `fetch`) runs **outside** the callback and updates an in-memory snapshot; calling `await ctx.provider.reload()` replays all active transforms against the updated snapshot and automatically invalidates downstream model registries.

### 3.2 Startup & Refresh Flow

```mermaid
flowchart TD
    A["OpenCode 2 Plugin setup(ctx)"] --> B["Resolve NeuralWatt Credential via ctx.integration.connection"]
    B --> C["Compute Account Cache Key (public / cred:id / sha256)"]
    C --> D{"Read ctx.storage Cache"}
    D -- "Fresh Hit (TTL valid)" --> G["Filter & Map to Model.Info[]"]
    D -- "Stale Hit & SWR enabled" --> G1["Use Stale Snapshot Immediately"]
    G1 --> BG["Schedule Non-Blocking Refresh"]
    D -- "Miss / Scope Change / SWR off" --> E["GET /v1/models (Bearer Auth, ETag, Timeout)"]
    E -- "200 OK" --> F["Write Cache to ctx.storage"]
    E -- "304 Not Modified" --> F2["Bump fetchedAt in ctx.storage"]
    F --> G
    F2 --> G
    E -- "Timeout / 4xx / 5xx / Network Error" --> H{"Stale Cache for Same Key?"}
    H -- "Yes" --> G
    H -- "No" --> Z["Fail-Open: Empty Snapshot (keep models.dev only)"]
    G --> I["Register ctx.provider.transform (Local-Wins Merge)"]
    G1 --> I
    Z --> I
    I --> J["Start Event Listener & Optional Refresh Timer"]
    BG --> K["Fetch /v1/models -> Update Snapshot -> ctx.provider.reload()"]
    J -- "credential.updated / credential.switched / integration.updated / timer" --> K
```

### 3.3 In-Flight Refresh Coalescing

Because startup SWR, periodic timers, and bursty credential/integration events can overlap, `refresh()` **must** coalesce concurrent calls:

- Maintain a single `inFlight: Promise<void> | undefined` guard and a `pendingForceRefresh` flag.
- If a refresh is triggered while one is already running (e.g., credential switched mid-fetch), record `pendingForceRefresh = true` (or abort the stale request when the account key changed) and execute one follow-up refresh after completion.

---

## 4. Authentication & Credential Resolution

Without authentication, `GET https://api.neuralwatt.com/v1/models` returns `"scope": "public"` and omits account-gated Preview models. Sending `Authorization: Bearer <token>` unlocks account-specific Preview models and returns `"scope": "authenticated"`.

### 4.1 Precedence Order

Resolve the active connection and Bearer token in strict precedence order:

1. **OpenCode 2 Integration Connection (`ctx.integration.connection`):**
   ```ts
   const connection = await ctx.integration.connection.active("neuralwatt")
   const credential = connection
     ? await ctx.integration.connection.resolve(connection)
     : undefined
   ```
   Extract the Bearer token from `Credential.Value`:
   - `credential?.type === "key"` → `credential.key`
   - `credential?.type === "oauth"` → `credential.access`
   - If `connection?.type === "env"` and `resolve(connection)` does not return a key, read `process.env[connection.name]`.
2. **Provider Config Fallback:** If no active integration credential yielded a token, check `providers.neuralwatt.settings.apiKey` via `ctx.provider.get({ providerID: "neuralwatt" })` (`provider.data?.settings?.apiKey`, trimmed, non-empty).
3. **Environment Variable Fallback:** If neither integration nor provider config yielded a token, read `process.env.NEURALWATT_API_KEY` (trimmed, non-empty).
4. **Unauthenticated Fallback:** If no token is available, log a single warning once per unauthenticated state noting that account-gated Preview models will not be unlocked, and still query `/v1/models` without an `Authorization` header (retrieves the public catalog including `-flex` models).

### 4.2 Account Cache Key Isolation

To prevent leaking private preview models between accounts and to force immediate refresh when authenticating:

| Auth Source | Cache Key Suffix | Expected Scope |
| --- | --- | --- |
| `connection.type === "credential"` | `cred:${connection.id}` | `"authenticated"` |
| `providers.neuralwatt.settings.apiKey` | `cfg:${sha256Hex(token).slice(0, 16)}` | `"authenticated"` |
| `connection.type === "env"` or `NEURALWATT_API_KEY` | `env:${sha256Hex(token).slice(0, 16)}` | `"authenticated"` |
| Unauthenticated | `public` | `"public"` |

- Switching from `"public"` to an authenticated key (or from account A to account B) produces a different cache key, automatically treating the previous cache as a miss.

### 4.3 Reactive Credential & Catalog Events

Subscribe to OpenCode 2's server event stream during `setup(ctx)` and abort on cleanup:

```ts
const controller = new AbortController()
void (async () => {
  for await (const event of ctx.event.subscribe({
    types: ["credential.updated", "credential.switched", "integration.updated", "models-dev.refreshed"],
    signal: controller.signal,
  })) {
    if (
      (event.type === "credential.updated" || event.type === "credential.switched") &&
      event.data.integrationID !== "neuralwatt"
    ) {
      continue
    }
    if (event.type === "models-dev.refreshed") {
      // Re-run provider transform so newly updated models.dev entries remain respected
      await ctx.provider.reload()
      continue
    }
    if (event.type === "integration.updated") {
      await refresh({ force: false })
      continue
    }
    await refresh({ force: true })
  }
})().catch(() => {
  // Ignore AbortError on plugin unload; log unexpected stream failures
})
```

### 4.4 Security Requirements

- **Never** log the Bearer token, `Authorization` header, or raw `Credential.Value`.
- **Never** persist the raw token in `ctx.storage` or cache keys (only opaque `connection.id` or truncated SHA-256 digests).

---

## 5. Caching & Resilience Strategy

| Pattern | Specification |
| --- | --- |
| **Storage Backend** | OpenCode 2's durable, plugin-scoped `ctx.storage` (`get` / `set` / `remove`). No manual filesystem paths (`XDG_CACHE_HOME`), temp files, or `fs.rename` lock races required. |
| **Storage Key** | `models/v1/${accountKey}` (isolated per account/scope; versioned prefix allows clean schema migrations). |
| **Cache Entry Schema** | `{ "schemaVersion": 1, "fetchedAt": number, "scope": "public" \| "authenticated", "etag"?: string, "data": NeuralwattModel[] }` |
| **TTL** | `cacheTtlSeconds`: default `3600` (1 hour). |
| **HTTP Timeout** | `timeoutMs`: default `3000` ms via `AbortSignal.any([AbortSignal.timeout(timeoutMs), shutdownController.signal])`. |
| **Conditional Requests** | Send `If-None-Match: <etag>` when an `etag` is cached for the same `accountKey`. On `304 Not Modified`, retain cached `data` and update `fetchedAt`. |
| **Stale-While-Revalidate** | When `staleWhileRevalidate: true` (default) and a same-`accountKey` cache entry exists but is expired, load it synchronously into the initial snapshot so startup has 0ms network delay, then trigger a background refresh + `ctx.provider.reload()`. |
| **Cold Miss / Scope Upgrade** | When no cache entry exists for the current `accountKey`, perform a single bounded fetch (`timeoutMs`) during `setup` so newly connected accounts immediately see Preview models. |
| **Stale-on-Error** | If `fetch()` times out or returns non-2xx (`401`, `403`, `429`, `5xx`), keep the expired same-`accountKey` cache (if present) and log one warning. On `401`/`403`, also log an actionable hint to check the `neuralwatt` API key. |
| **Corrupt Cache Recovery** | Validate cached JSON shape before use; if malformed or `schemaVersion !== 1`, delete the key via `ctx.storage.remove`, log a warning, and re-fetch. |
| **Periodic Refresh** | Optional background interval (`refreshIntervalSeconds`, default `3600`; set `0` to disable), cleared in `setup`'s cleanup callback. |
| **Fail-Open Guarantee** | Any unhandled exception during credential resolution, storage I/O, HTTP fetch, or JSON parsing is caught and logged; OpenCode proceeds normally with `models.dev`. |

---

## 6. Filtering & Data Mapping Specification

### 6.1 NeuralWatt `/v1/models` Response Shape

Verified against live `GET https://api.neuralwatt.com/v1/models`:

```ts
export interface NeuralwattModelsResponse {
  object: "list"
  scope?: "public" | "authenticated" | string
  data: NeuralwattModel[]
}

export interface NeuralwattModel {
  id: string
  object: "model"
  created?: number
  owned_by?: string
  max_model_len?: number | null
  metadata?: {
    display_name?: string | null
    description?: string | null
    provider?: string | null
    model_id?: string | null
    huggingface_id?: string | null
    priority_tier?: "standard" | "flex" | "speed" | string | null
    deprecated?: boolean | null
    deprecated_message?: string | null
    pricing?: {
      input_per_million?: number | null
      output_per_million?: number | null
      cached_input_per_million?: number | null
      cached_output_per_million?: number | null
      currency?: string | null
      pricing_tbd?: boolean | null
      service_tier?: string | null
      flex_discount_multiplier?: number | null
    } | null
    capabilities?: {
      task?: string | null
      tools?: boolean | null
      native_tools?: boolean | null
      flex?: boolean | null
      json_mode?: boolean | null
      vision?: boolean | null
      audio_input?: boolean | null
      reasoning?: boolean | null
      reasoning_effort?: boolean | null
      streaming?: boolean | null
    } | null
    reasoning?: {
      mandatory?: boolean | null
      default_enabled?: boolean | null
      supported_efforts?: string[] | null
      default_effort?: string | null
      accepted_efforts?: string[] | null
      effort_aliases?: Record<string, string> | null
    } | null
    limits?: {
      max_context_length?: number | null
      max_output_tokens?: number | null
      max_prompt_tokens?: number | null
      reserved_output_tokens?: number | null
      backend_context_limit?: number | null
    } | null
  } | null
  architecture?: {
    modality?: string | null
    input_modalities?: string[] | null
    output_modalities?: string[] | null
  } | null
}
```

### 6.2 Model Exclusion Rules

Skip any item in `response.data` that matches any of the following conditions:

1. **Invalid entry:** Missing or empty `id`.
2. **Non-chat / Decision models:**
   - `metadata?.capabilities?.task === "decision"` **OR**
   - `architecture?.output_modalities` is present and does not include `"text"` **OR**
   - `metadata?.limits?.max_output_tokens === 0`
   *(Excludes `bison-1`, `mammoth-1`, `nw-decision`, and future embedding/decision models.)*
3. **Deprecated models:** `metadata?.deprecated === true` unless `options.includeDeprecated === true`.
4. **Priority tier filters:**
   - `metadata?.priority_tier === "flex"` when `options.includeFlex === false`.
   - `metadata?.priority_tier === "speed"` when `options.includeSpeed === false`.

### 6.3 Field Mapping (NeuralWatt API → OpenCode 2 `Model.Info`)

Verified directly against `@opencode/schema@2.5.1` (`Model.Info`):

| NeuralWatt API Field | OpenCode 2 `Model.Info` Field | Mapping / Fallback Rule |
| --- | --- | --- |
| `id` | `id`, `modelID` | `Model.ID.make(nw.id)` (exact string, e.g. `qwen-3.8-27b-flex`). |
| — | `providerID` | `Provider.ID.make("neuralwatt")`. |
| `metadata.display_name` | `name` | Use trimmed `display_name`; fallback to `nw.id`. |
| — | `type` | `"chat"` (explicitly marks chat eligibility). |
| `metadata.deprecated` | `status` | `"deprecated"` if `true`, else `"active"`. |
| — | `enabled` | `true`. |
| `created` | `time.released` | `nw.created && nw.created > 0 ? nw.created * 1000 : 0`. |
| `metadata.limits.max_context_length` | `limit.context` | Positive integer fallback chain: `max_context_length` → `nw.max_model_len` → `200_000`. |
| `metadata.limits.max_prompt_tokens` | `limit.input` | Map when positive integer (used by OpenCode 2's automatic compaction window); omit otherwise. |
| `metadata.limits.max_output_tokens` | `limit.output` | **Null-safe fallback:** Several models (`glm-5.3`, `glm-5.3-flash`, `kimi-k3.1-pro`, `nw-large`) return `null`. When `null`/`undefined`, default to `options.defaultMaxOutputTokens` (`65536`), clamped to `limit.context`. |
| `metadata.capabilities.tools` | `capabilities.tools` | `Boolean(nw.metadata?.capabilities?.tools)`. |
| `architecture.input_modalities` | `capabilities.input` | Non-empty string array pass-through (e.g. `["text", "image", "audio"]`); fallback `["text"]`. |
| `architecture.output_modalities` | `capabilities.output` | Non-empty string array pass-through (`["text"]`); fallback `["text"]`. |
| `metadata.pricing.*` | `cost` (`Model.Cost[]`) | OpenCode 2 models `cost` as an **array of cost tiers**. If `pricing` is present, `pricing.pricing_tbd !== true`, and both `input_per_million` & `output_per_million` are finite numbers, emit a single-element array: `[{ input: USD(in), output: USD(out), cache: { read: USD(cached_in ?? 0), write: USD.zero } }]` using `Model.Cost.fields.input.make(...)`. Otherwise emit `[]`. |
| `metadata.reasoning.*` | `variants` (`Model.Variant[]`) & `settings` | See Section 6.4 below. |
| `metadata.priority_tier` | `experimental.speed` | Optional; populated only when `options.groupSpeedTiers === true` (see Section 6.5). |

### 6.4 Reasoning / Thinking Effort Mapping (Verified for OpenCode 2.5.x)

Verified directly against `@opencode/schema@2.5.1` (`Model.Variant`, `Model.Settings`) and `@opencode/ai@2.5.1` (`protocols/openai-chat.js`):

- OpenCode 2's `@opencode/ai/providers/openai-compatible` provider routes chat completions through `protocols/openai-chat.js`, which directly lowers `settings.reasoningEffort` to `"reasoning_effort"` in the JSON request body.
- `@opencode/ai` defines `ReasoningEfforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]` (as an `OpenString`), so every NeuralWatt effort string (`max`, `xhigh`, `high`, `medium`, `low`, `minimal`, `none`) is natively supported without custom HTTP hooks.
- In `Model.Info`, `variants` is an **array** of `{ id: Model.VariantID, settings?: Record<string, unknown>, headers?, body? }`, and model-level default settings live in `model.settings`.

**Mapping Rules:**

1. **Reasoning disabled or unsupported:** If `metadata?.capabilities?.reasoning !== true` **OR** `metadata?.capabilities?.reasoning_effort !== true` **OR** `!metadata?.reasoning` **OR** `!metadata.reasoning.supported_efforts?.length`:
   - Set `variants: []`.
   - Omit `settings.reasoningEffort`.
   - *(Correctly disables reasoning variants on models like `qwen3.6-35b-fast`, which reports `capabilities.reasoning: false`, `capabilities.reasoning_effort: true`, `supported_efforts: ["none"]`.)*
2. **Reasoning effort enabled:**
   - Start from `metadata.reasoning.supported_efforts` (never `accepted_efforts`, which includes aliases that collapse to identical backend behavior).
   - Deduplicate while preserving order.
   - If `metadata.reasoning.mandatory === true`, filter out `"none"`.
   - Build `variants`:
     ```ts
     const variants: Model.Variant[] = efforts.map((effort) => ({
       id: Model.VariantID.make(effort),
       settings: { reasoningEffort: effort },
     }))
     ```
   - Set model default effort: if `metadata.reasoning.default_effort` is a non-empty string and (if `mandatory === true`) not `"none"`, set `settings: { reasoningEffort: metadata.reasoning.default_effort }`.

**Verified Live Examples:**

| Model ID | `mandatory` | `supported_efforts` | `default_effort` | Resulting `variants` IDs | Resulting `settings` |
| --- | --- | --- | --- | --- | --- |
| `qwen-3.8-27b` | `false` | `["xhigh", "medium", "low", "none"]` | `"xhigh"` | `["xhigh", "medium", "low", "none"]` | `{ reasoningEffort: "xhigh" }` |
| `glm-5.3` | `true` | `["max", "high", "low"]` | `"max"` | `["max", "high", "low"]` | `{ reasoningEffort: "max" }` |
| `qwen3.6-35b-fast` | `false` (`reasoning: false`) | `["none"]` | `"none"` | `[]` | *(none)* |
| `gemma-4-31b` | `false` | `["max", "none"]` | `"none"` | `["max", "none"]` | `{ reasoningEffort: "none" }` |
| `mimo-v2.6-pro` | `false` | `["high", "none"]` | `"high"` | `["high", "none"]` | `{ reasoningEffort: "high" }` |
| `nw-large` | `false` | `["max", "high", "medium", "low", "none"]` | `"max"` | `["max", "high", "medium", "low", "none"]` | `{ reasoningEffort: "max" }` |

### 6.5 Flex & Speed Tier Handling

NeuralWatt exposes flex and speed tiers as first-class model IDs (`{base}-flex`, `{base}-speed`) with `metadata.priority_tier` (`"flex"` | `"speed"`) and pre-discounted pricing (`flex_discount_multiplier: 0.65`).

- **Never synthesize** `-flex` or `-speed` IDs client-side; trust the API list so models with `capabilities.flex: false` (e.g. `gemma-4-31b`) never get broken entries.
- **Preserve tier labels** in `name` (e.g. `Qwen 3.8 27B (flex)`).
- **Optional OpenCode 2 Speed Grouping (`groupSpeedTiers`):** OpenCode 2's `Model.Info` supports `experimental.speed: { base: Model.ID, id: string, faster: boolean }`, which causes clients to fold a model into the base model's speed selector instead of listing it separately.
  - Default `groupSpeedTiers: false`: `-flex` and `-speed` models appear as explicit entries in `/models` (guaranteed discoverable across all OpenCode 2 clients).
  - When `groupSpeedTiers: true`: if `priority_tier` is `"flex"` or `"speed"` and a matching base model ID (stripping `-flex` / `-speed`) exists in the catalog, set `experimental: { speed: { base: Model.ID.make(baseId), id: priority_tier, faster: priority_tier === "speed" } }`.

---

## 7. Merge Semantics (Local-Wins Policy) & Provider Bootstrap

Inject transformed models inside `ctx.provider.transform((editor) => { ... })`:

```ts
const providerID = Provider.ID.make("neuralwatt")

await ctx.provider.transform((editor) => {
  const discovered = state.models
  if (discovered.length === 0) return

  const existing = editor.get(providerID)

  if (!existing) {
    // Bootstrap provider if models.dev did not define "neuralwatt"
    editor.add({
      info: {
        ...Provider.Info.empty(providerID),
        name: "Neuralwatt",
        activation: "auto",
        integrationID: Integration.ID.make("neuralwatt"),
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: providerBaseUrl },
      },
      models: discovered,
    })
    return
  }

  // Merge with existing provider models (ReadonlyMap<string, Model.Info>)
  const merged = new Map<string, Model.Info>(existing.models)

  for (const model of discovered) {
    if (!options.overrideLocal && merged.has(model.id)) {
      // Local-Wins: preserve existing models.dev / earlier plugin entry verbatim
      continue
    }
    merged.set(model.id, model)
  }

  editor.models.set(providerID, Array.from(merged.values()))
})
```

### Precedence Guarantees

1. **`overrideLocal: false` (default):**
   - Existing `models.dev` entries and models added by earlier plugins remain untouched.
   - Models missing from `models.dev` (new previews, `-flex`, `-speed`, newly released models) are added to `neuralwatt`.
   - User-defined overrides in `opencode.json(c)` (`providers.neuralwatt.models.<id>`) always win because OpenCode 2 applies config-layer model overrides after provider source transforms.
2. **`overrideLocal: true` (opt-in):**
   - Live NeuralWatt pricing, limits, and reasoning variants replace matching `models.dev` source entries, while non-overlapping existing entries remain preserved and user `opencode.json(c)` overrides still apply on top.

---

## 8. Plugin Configuration Schema (`opencode.json(c)`)

```jsonc title="~/.config/opencode/opencode.jsonc"
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-neuralwatt-models",
      "options": {
        "baseUrl": "https://api.neuralwatt.com/v1/models",
        "cacheTtlSeconds": 3600,
        "refreshIntervalSeconds": 3600,
        "timeoutMs": 3000,
        "staleWhileRevalidate": true,
        "includeFlex": true,
        "includeSpeed": true,
        "includeDeprecated": false,
        "groupSpeedTiers": false,
        "defaultMaxOutputTokens": 65536,
        "overrideLocal": false
      }
    }
  ]
}
```

### Option Reference

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `baseUrl` | `string` | `"https://api.neuralwatt.com/v1/models"` | Full URL for the NeuralWatt models endpoint. Provider fallback `baseURL` is derived by stripping trailing `/models`. |
| `cacheTtlSeconds` | `number` | `3600` | Cache freshness window in seconds (`>= 0`; `0` disables TTL hits). |
| `refreshIntervalSeconds` | `number` | `3600` | Background periodic refresh interval in seconds (`0` disables timer). |
| `timeoutMs` | `number` | `3000` | Per-request HTTP timeout in milliseconds (`>= 100`). |
| `staleWhileRevalidate` | `boolean` | `true` | On startup with expired same-account cache, serve stale immediately and refresh asynchronously. |
| `includeFlex` | `boolean` | `true` | Include models with `priority_tier === "flex"`. |
| `includeSpeed` | `boolean` | `true` | Include models with `priority_tier === "speed"`. |
| `includeDeprecated` | `boolean` | `false` | Include models with `metadata.deprecated === true`. |
| `groupSpeedTiers` | `boolean` | `false` | Attach `experimental.speed` metadata to `-flex` / `-speed` models when a base model exists. |
| `defaultMaxOutputTokens` | `number` | `65536` | Fallback `limit.output` when NeuralWatt returns `max_output_tokens: null`. |
| `overrideLocal` | `boolean` | `false` | When `true`, allow live NeuralWatt entries to replace matching `models.dev` source entries. |

Invalid or out-of-range option values must fall back safely to their defaults with a warning (never fail plugin startup).

---

## 9. Testing & Verification Plan

### 9.1 Unit Tests (Fixture-Driven)

Capture a real snapshot of `GET https://api.neuralwatt.com/v1/models` as a test fixture and verify:

1. **Decision / Non-Chat Exclusion:** `bison-1`, `mammoth-1`, and `nw-decision` are excluded.
2. **Tier & Deprecation Filters:** Toggling `includeFlex: false`, `includeSpeed: false`, and `includeDeprecated: true/false` filters the exact expected model IDs.
3. **Null Output Limit & Input Limit:**
   - `glm-5.3`, `glm-5.3-flash`, `kimi-k3.1-pro`, and `nw-large` (`max_output_tokens: null`) receive `limit.output === defaultMaxOutputTokens`.
   - Models with `max_prompt_tokens` populate `limit.input` accurately.
4. **Pricing Mapping:** `cost` is a 1-element `Model.Cost[]` with `input`, `output`, `cache.read`, and `cache.write = 0`; models with `pricing_tbd: true` or missing pricing emit `cost: []`.
5. **Reasoning Effort Variants:**
   - `glm-5.3` (`mandatory: true`) emits `variants` `["max", "high", "low"]` (no `"none"`) and `settings.reasoningEffort === "max"`.
   - `qwen3.6-35b-fast` (`capabilities.reasoning: false`) emits `variants: []` and no `settings.reasoningEffort`.
   - `qwen-3.8-27b` emits `["xhigh", "medium", "low", "none"]` with `settings.reasoningEffort === "xhigh"`.
   - `gemma-4-31b` emits `["max", "none"]` with `settings.reasoningEffort === "none"`.
6. **Speed Grouping:** With `groupSpeedTiers: true`, `qwen-3.8-27b-flex` gets `experimental.speed = { base: "qwen-3.8-27b", id: "flex", faster: false }`; with `false`, `experimental` is omitted.

### 9.2 Plugin Lifecycle & Mock-Context Tests

Exercise `setup(ctx)` against an in-memory mock of OpenCode 2's `Context`:

1. **Local-Wins Merge:** Pre-populate `editor.get("neuralwatt").models` with a sentinel `qwen-3.8-27b`; assert it remains identical when `overrideLocal: false`, while `qwen-3.8-27b-flex` is added. Assert replacement when `overrideLocal: true`.
2. **Provider Bootstrap:** When `editor.get("neuralwatt")` is `undefined`, assert `editor.add(...)` registers `neuralwatt` with `@opencode/ai/providers/openai-compatible`.
3. **Credential Precedence & Scope Switch:**
   - Active `ctx.integration.connection` key wins over `NEURALWATT_API_KEY`.
   - Emitting `credential.switched` for `"neuralwatt"` triggers a refresh with the new key and calls `ctx.provider.reload()`; events for other integrations (e.g. `"openai"`) are ignored.
4. **Caching & Conditional Requests:**
   - Fresh `ctx.storage` hit performs 0 HTTP requests.
   - Stale hit with `staleWhileRevalidate: true` resolves `setup(ctx)` immediately, then updates cache and calls `ctx.provider.reload()`.
   - `304 Not Modified` preserves cached models and refreshes `fetchedAt`.
5. **Cleanup:** Invoking the returned cleanup function aborts `ctx.event.subscribe` and clears the background interval timer.

### 9.3 Resilience Tests

1. **Timeout Enforcement:** Simulate a 5s hanging endpoint with `timeoutMs: 300` → assert abort within ~300ms and fallback to stale cache or fail-open.
2. **HTTP Error Handling:** Simulate `401`, `429`, and `503` responses → assert single warning, no token leaked in logs, stale cache retained or fail-open.
3. **Corrupt Storage Recovery:** Seed `ctx.storage` with malformed/wrong-version JSON → assert key is cleared, re-fetched, and overwritten cleanly.
4. **In-Flight Deduplication:** Fire 3 concurrent refreshes → assert only 1 HTTP request runs (or at most 2 if a credential switch occurs mid-flight).

### 9.4 End-to-End Verification in OpenCode 2

1. Add the plugin directory to `~/.config/opencode/opencode.jsonc` under `"plugins"`.
2. Run `opencode plugin list` and confirm `neuralwatt.models` appears as active without warnings.
3. Connect the `neuralwatt` provider in OpenCode 2 and open `/models` → confirm `-flex`, `-speed`, and account-granted preview models appear under `neuralwatt/`.
4. Run a live turn selecting a variant (e.g. `opencode run --model neuralwatt/qwen-3.8-27b-flex#medium "..."`) and verify `reasoning_effort: "medium"` succeeds end-to-end.
5. Disconnect or switch the `neuralwatt` credential and verify the catalog refreshes automatically without restarting OpenCode.

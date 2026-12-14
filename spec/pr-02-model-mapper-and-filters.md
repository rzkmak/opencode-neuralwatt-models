# PR 2: Model Filtering & OpenCode 2 `Model.Info` Mapper

- **Depends on:** PR 1
- **Blocks:** PR 5
- **Can Run in Parallel With:** PR 3, PR 4
- **Estimated Size:** ~250 LOC + unit tests

---

## 1. Objective

Implement the pure, deterministic transformation pipeline that filters NeuralWatt's `/v1/models` entries and maps eligible chat models into strongly typed `@opencode/schema` `Model.Info` objects—including limits, pricing tiers, modalities, reasoning effort variants, and optional speed-tier grouping.

---

## 2. Scope & Deliverables

### 2.1 Files to Add

| File | Responsibility |
| --- | --- |
| `src/mapper.ts` | `isEligibleChatModel`, `mapReasoning`, `mapCost`, `mapNeuralwattModel`, and `mapNeuralwattCatalog`. |
| `test/mapper.test.ts` | Comprehensive fixture-driven unit tests covering every filter and mapping edge case. |

### 2.2 Out of Scope

- Network fetching, caching, or credential handling.
- Merging into `ctx.provider.transform` (PR 5).

---

## 3. Detailed Specification

### 3.1 Public API (`src/mapper.ts`)

```ts
import type { Model, Provider } from "@opencode/plugin"
import type { NeuralwattModel, ResolvedPluginOptions } from "./types.ts"

export function isEligibleChatModel(
  model: NeuralwattModel,
  options: Pick<ResolvedPluginOptions, "includeFlex" | "includeSpeed" | "includeDeprecated">,
): boolean

export function mapNeuralwattCatalog(
  models: readonly NeuralwattModel[],
  options: Pick<
    ResolvedPluginOptions,
    "includeFlex" | "includeSpeed" | "includeDeprecated" | "groupSpeedTiers" | "defaultMaxOutputTokens"
  >,
  providerID?: Provider.ID,
): Model.Info[]
```

### 3.2 Exclusion Rules (`isEligibleChatModel`)

Return `false` if any of the following hold:
1. `!model.id || model.id.trim().length === 0`.
2. `model.metadata?.capabilities?.task === "decision"`.
3. `Array.isArray(model.architecture?.output_modalities) && !model.architecture.output_modalities.includes("text")`.
4. `model.metadata?.limits?.max_output_tokens === 0`.
5. `model.metadata?.deprecated === true && !options.includeDeprecated`.
6. `model.metadata?.priority_tier === "flex" && !options.includeFlex`.
7. `model.metadata?.priority_tier === "speed" && !options.includeSpeed`.

### 3.3 `Model.Info` Field Mapping

Construct each record using OpenCode 2's branded schema helpers from `@opencode/plugin` (`Model.ID.make`, `Model.VariantID.make`, `Model.Cost.fields.input.make`, `Provider.ID.make("neuralwatt")`):

- **`id` / `modelID`:** `Model.ID.make(model.id)`
- **`providerID`:** `providerID ?? Provider.ID.make("neuralwatt")`
- **`name`:** `model.metadata?.display_name?.trim() || model.id`
- **`type`:** `"chat"`
- **`status`:** `model.metadata?.deprecated ? "deprecated" : "active"`
- **`enabled`:** `true`
- **`time.released`:** `typeof model.created === "number" && model.created > 0 ? model.created * 1000 : 0`
- **`limit`:**
  - `context`: first positive integer among `metadata.limits.max_context_length`, `max_model_len`, fallback `200_000`.
  - `input`: `metadata.limits.max_prompt_tokens` if positive integer (omit otherwise).
  - `output`: positive integer `metadata.limits.max_output_tokens`, else `Math.min(options.defaultMaxOutputTokens, context)`.
- **`capabilities`:**
  - `tools`: `Boolean(model.metadata?.capabilities?.tools)`
  - `input`: non-empty `architecture.input_modalities` else `["text"]`
  - `output`: non-empty `architecture.output_modalities` else `["text"]`
- **`cost` (`Model.Cost[]`):**
  - If `pricing` exists, `pricing.pricing_tbd !== true`, and `input_per_million` & `output_per_million` are finite numbers `>= 0`:
    ```ts
    const usd = Model.Cost.fields.input
    const cost: Model.Cost[] = [{
      input: usd.make(pricing.input_per_million),
      output: usd.make(pricing.output_per_million),
      cache: {
        read: usd.make(
          typeof pricing.cached_input_per_million === "number" && Number.isFinite(pricing.cached_input_per_million)
            ? pricing.cached_input_per_million
            : 0,
        ),
        write: usd.zero,
      },
    }]
    ```
  - Otherwise `cost: []`.

### 3.4 Reasoning Effort Mapping

- If `capabilities.reasoning !== true` OR `capabilities.reasoning_effort !== true` OR `!metadata.reasoning` OR `!metadata.reasoning.supported_efforts?.length`:
  - `variants = []`
  - Do not set `settings.reasoningEffort`.
- Otherwise:
  - Deduplicate `metadata.reasoning.supported_efforts` (trim, ignore empty strings).
  - If `metadata.reasoning.mandatory === true`, filter out `"none"`.
  - Map each remaining effort to `{ id: Model.VariantID.make(effort), settings: { reasoningEffort: effort } }`.
  - If `default_effort` is non-empty and not excluded by `mandatory === true`, set `settings: { reasoningEffort: default_effort }`.

### 3.5 Optional Speed-Tier Grouping (`groupSpeedTiers`)

- Compute the set of eligible model IDs in the current batch before mapping.
- Only when `options.groupSpeedTiers === true`:
  - If `priority_tier === "flex"` and `id.endsWith("-flex")` and `baseId = id.slice(0, -5)` exists in the eligible set:
    attach `experimental: { speed: { base: Model.ID.make(baseId), id: "flex", faster: false } }`.
  - If `priority_tier === "speed"` and `id.endsWith("-speed")` and `baseId = id.slice(0, -6)` exists in the eligible set:
    attach `experimental: { speed: { base: Model.ID.make(baseId), id: "speed", faster: true } }`.
- Never synthesize `-flex` or `-speed` models that are not present in the API response.

---

## 4. Test Plan & Acceptance Criteria

### Unit Tests (`test/mapper.test.ts`)
1. **Decision exclusion:** Using `test/fixtures/neuralwatt-models.json`, assert `bison-1`, `mammoth-1`, and `nw-decision` are excluded.
2. **Tier & deprecation toggles:** Verify `includeFlex: false` removes all `-flex` models; `includeSpeed: false` removes `deepseek-v4.1-flash-speed`; synthetic deprecated model is excluded by default and included with `status: "deprecated"` when `includeDeprecated: true`.
3. **Limits:**
   - `glm-5.3`, `glm-5.3-flash`, `kimi-k3.1-pro`, `nw-large` receive `limit.output === 65536` (and respect custom `defaultMaxOutputTokens`).
   - `qwen-3.8-27b` gets `limit.context === 262128`, `limit.input === 258048`, `limit.output === 131072`.
4. **Pricing:** `qwen-3.8-27b-flex` gets 1-element `cost` array with discounted input/output/cache.read and `cache.write === 0`; synthetic `pricing_tbd: true` model gets `cost: []`.
5. **Reasoning variants:**
   - `glm-5.3` (`mandatory: true`) → `["max", "high", "low"]`, default `settings.reasoningEffort === "max"`.
   - `qwen3.6-35b-fast` (`capabilities.reasoning: false`) → `variants: []`, `settings === undefined`.
   - `qwen-3.8-27b` → `["xhigh", "medium", "low", "none"]`, default `"xhigh"`.
   - `gemma-4-31b` → `["max", "none"]`, default `"none"`.
6. **Speed grouping:** With `groupSpeedTiers: true`, `qwen-3.8-27b-flex` and `deepseek-v4.1-flash-speed` receive accurate `experimental.speed`; orphaned `-flex` model without base omits `experimental.speed`; with `groupSpeedTiers: false`, `experimental` is omitted.
7. **No `-flex` synthesis:** `gemma-4-31b` never produces a `gemma-4-31b-flex` entry.

### Definition of Done
- `npm run typecheck` confirms mapped objects strictly satisfy `Model.Info` from `@opencode/plugin`.
- All unit tests pass without network access.

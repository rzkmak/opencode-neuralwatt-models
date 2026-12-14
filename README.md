# `opencode-neuralwatt-models`

An **OpenCode 2** server plugin (`id: "neuralwatt.models"`) that synchronizes NeuralWatt's live `/v1/models` catalog into OpenCode's `neuralwatt` provider with **Local-Wins** merge semantics.

## Why This Plugin?

OpenCode populates built-in providers from the static `models.dev` catalog, which creates two major gaps for NeuralWatt users:

- **Delayed access to latest & preview models:** `models.dev` typically does not include NeuralWatt's **preview** models (especially account-gated previews) and lags behind new releases, leaving a delay between when models go live on NeuralWatt and when they become usable in OpenCode.
- **Generic discovery cannot differentiate NeuralWatt's model tiers:** A generic OpenAI-compatible `/v1/models` integration cannot tell apart standard models, discounted **`-flex`** and **`-speed`** tiers, account-gated **preview** models, or non-chat decision endpoints (`bison-1`, `mammoth-1`, `nw-decision`)—nor does it map NeuralWatt's per-model reasoning effort controls, prompt/output token limits, or pricing metadata.

This plugin queries NeuralWatt's live `/v1/models` API directly using your OpenCode `neuralwatt` credential so newly released, preview, `-flex`, and `-speed` models appear immediately with accurate metadata.

## What It Does

- **Live Catalog Sync:** Discovers standard, preview, `-flex`, and `-speed` chat models directly from `GET https://api.neuralwatt.com/v1/models` (excluding non-chat decision models such as `bison-1`, `mammoth-1`, and `nw-decision`).
- **Reasoning Effort Variants:** Maps NeuralWatt's `metadata.reasoning.supported_efforts` and `default_effort` directly into OpenCode 2 `Model.Variant[]` presets (`settings.reasoningEffort`), omitting `"none"` for mandatory-reasoning models and disabling variants on non-reasoning models.
- **Accurate Limits & Pricing:** Maps `max_prompt_tokens` → `limit.input` (for compaction), null-safe `max_output_tokens` → `limit.output`, modalities, and tiered `Model.Cost[]` pricing.
- **Local-Wins Merge:** Never overwrites existing `models.dev` entries or user `opencode.json(c)` overrides by default (`overrideLocal: false`).
- **Native OpenCode 2 Auth, Caching & Reactivity:** Uses `ctx.integration.connection` for credentials, `ctx.storage` for durable per-account caching (`ETag` / `304`, stale-while-revalidate), and `ctx.event.subscribe` to refresh automatically when credentials change.

## Requirements

- **OpenCode 2.x** (`>= 2.5.1`)
- **Node.js `>= 24.0.0`** (for local development & running tests)

## Installation

### Option A: Published Package or Git Repository

```bash
opencode plugin add opencode-neuralwatt-models@latest
# or directly from GitHub:
opencode plugin add github:rzkmak/opencode-neuralwatt-models#master
```

### Option B: Auto-Discovered Local Plugin Directory

Clone or copy this repository into your global or project OpenCode plugins directory:

```text
~/.config/opencode/plugins/neuralwatt-models/
# or per-project:
.opencode/plugins/neuralwatt-models/
```

### Option C: Explicit Local Directory in `opencode.jsonc`

> **Important:** In OpenCode 2, configured local plugin paths **must point to a directory**, never a single `.ts` file (e.g. `.../index.ts` is skipped with a warning).

```jsonc
// ~/.config/opencode/opencode.jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "~/.config/opencode/plugins/neuralwatt-models",
      "options": {
        "cacheTtlSeconds": 3600
      }
    }
  ]
}
```

## Configuration (`opencode.jsonc`)

```jsonc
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

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `baseUrl` | `string` | `"https://api.neuralwatt.com/v1/models"` | NeuralWatt models endpoint URL. |
| `cacheTtlSeconds` | `number` | `3600` | Cache freshness TTL in seconds (`0` disables TTL hits). |
| `refreshIntervalSeconds` | `number` | `3600` | Background refresh interval in seconds (`0` disables timer). |
| `timeoutMs` | `number` | `3000` | HTTP request timeout in milliseconds (`>= 100`). |
| `staleWhileRevalidate` | `boolean` | `true` | Serve expired same-account cache immediately on startup and refresh in background. |
| `includeFlex` | `boolean` | `true` | Include `priority_tier === "flex"` models. |
| `includeSpeed` | `boolean` | `true` | Include `priority_tier === "speed"` models. |
| `includeDeprecated` | `boolean` | `false` | Include `metadata.deprecated === true` models. |
| `groupSpeedTiers` | `boolean` | `false` | Attach `experimental.speed` metadata to `-flex`/`-speed` models when a base model exists. |
| `defaultMaxOutputTokens` | `number` | `65536` | Fallback `limit.output` when NeuralWatt returns `max_output_tokens: null`. |
| `overrideLocal` | `boolean` | `false` | When `true`, allow live NeuralWatt metadata to replace matching `models.dev` source entries. |

## Authentication & Caching

Credentials are resolved in the following precedence order:

1. **OpenCode `neuralwatt` Integration Credential** (`ctx.integration.connection.active("neuralwatt")` + `resolve()`), automatically supporting API keys, OAuth, and env connections linked in OpenCode.
2. **Provider Config Key** (`providers.neuralwatt.settings.apiKey` in `opencode.json(c)`).
3. **Environment Variable** (`NEURALWATT_API_KEY`).
4. **Unauthenticated Public Fallback** (fetches public models including `-flex`, with a warning that gated Preview models are not unlocked).

- Switching or updating your `neuralwatt` credential in OpenCode automatically triggers a live catalog refresh and `ctx.provider.reload()`—no server restart required.
- Cached catalogs are stored in OpenCode's plugin-scoped `ctx.storage` keyed by opaque credential ID or truncated SHA-256 hash; raw tokens are never logged or stored.

## Usage

Select discovered models from `/models` or pass a `#variant` directly to `opencode run`:

```bash
opencode run --model neuralwatt/qwen-3.8-27b-flex#medium "Reply with OK"
opencode run --model neuralwatt/glm-5.3#high "Review this diff"
```

## Development

```bash
npm install
npm run typecheck
npm test
npm run verify:pack
```

## Troubleshooting

- **Confirm the plugin is loaded:** Run `opencode plugin list` and verify `neuralwatt.models` appears as active.
- **Temporarily disable the plugin:** Add `"-neuralwatt.models"` to your `"plugins"` array in `opencode.jsonc`.
- **Preview models missing:** Connect your NeuralWatt API key in OpenCode (or set `NEURALWATT_API_KEY`) and check server logs for `[neuralwatt.models]` auth warnings.

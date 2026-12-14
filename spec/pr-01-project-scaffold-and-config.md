# PR 1: Project Scaffold, Types & Options Validation

- **Depends on:** None (initial PR)
- **Blocks:** PR 2, PR 3
- **Estimated Size:** ~200 LOC + test fixture

---

## 1. Objective

Establish a type-safe, Node 24 (`node --test`) TypeScript package skeleton managed with `npm` conforming to OpenCode 2's plugin package conventions, define the NeuralWatt API and cache data contracts, and implement safe `ctx.options` parsing with defaults and validation.

---

## 2. Scope & Deliverables

### 2.1 Files to Add

| File | Responsibility |
| --- | --- |
| `package.json` | ESM package metadata, `"exports": { ".": "./src/index.ts" }`, `"@opencode/plugin": "^2.5.1"`, scripts (`typecheck`, `test`). |
| `tsconfig.json` | Strict TypeScript config (`module: "NodeNext"`, `moduleResolution: "NodeNext"`, `allowImportingTsExtensions: true`, `erasableSyntaxOnly: true`, `strict: true`, `noUncheckedIndexedAccess: true`, `noEmit: true`). |
| `.gitignore` | Ignore `node_modules/`, `dist/`, `*.tgz`, `.DS_Store`. |
| `src/types.ts` | TypeScript interfaces for `NeuralwattModelsResponse`, `NeuralwattModel`, `CachedCatalogEntry`, `ResolvedPluginOptions`, and `Logger`. |
| `src/config.ts` | `DEFAULT_OPTIONS`, `parseOptions(rawOptions, logger?)`, and `deriveProviderBaseUrl(modelsUrl)`. |
| `test/fixtures/neuralwatt-models.json` | Sanitized live snapshot of `GET https://api.neuralwatt.com/v1/models` covering standard, `-flex`, `-speed`, null `max_output_tokens`, mandatory reasoning, disabled reasoning, and decision models. |
| `test/config.test.ts` | Unit tests for `parseOptions` and `deriveProviderBaseUrl`. |

### 2.2 Out of Scope

- Model mapping/filtering logic (PR 2).
- Authentication or `fetch` calls (PR 3).
- `ctx.storage` or `Plugin.define` wiring (PR 4–5).

---

## 3. Detailed Specification

### 3.1 `src/types.ts`

Define the exact NeuralWatt response contract (Section 6.1 of the master spec) plus:

```ts
export interface ResolvedPluginOptions {
  readonly baseUrl: string
  readonly providerBaseUrl: string
  readonly cacheTtlSeconds: number
  readonly refreshIntervalSeconds: number
  readonly timeoutMs: number
  readonly staleWhileRevalidate: boolean
  readonly includeFlex: boolean
  readonly includeSpeed: boolean
  readonly includeDeprecated: boolean
  readonly groupSpeedTiers: boolean
  readonly defaultMaxOutputTokens: number
  readonly overrideLocal: boolean
}

export interface CachedCatalogEntry {
  readonly schemaVersion: 1
  readonly fetchedAt: number
  readonly scope: "public" | "authenticated"
  readonly etag?: string
  readonly data: readonly NeuralwattModel[]
}

export interface Logger {
  warn(message: string, meta?: Record<string, unknown>): void
  debug?(message: string, meta?: Record<string, unknown>): void
}
```

### 3.2 `src/config.ts`

`parseOptions(raw: Record<string, unknown> | undefined, logger?: Logger): ResolvedPluginOptions`:

| Option | Default | Validation Rule |
| --- | --- | --- |
| `baseUrl` | `"https://api.neuralwatt.com/v1/models"` | Must be a valid `http:` or `https:` URL string; otherwise warn & fall back to default. |
| `cacheTtlSeconds` | `3600` | Finite number `>= 0`; otherwise warn & fall back. |
| `refreshIntervalSeconds` | `3600` | Finite number `>= 0`; otherwise warn & fall back (`0` disables timer). |
| `timeoutMs` | `3000` | Finite integer `>= 100`; otherwise warn & fall back. |
| `staleWhileRevalidate` | `true` | Boolean; otherwise warn & fall back. |
| `includeFlex` | `true` | Boolean; otherwise warn & fall back. |
| `includeSpeed` | `true` | Boolean; otherwise warn & fall back. |
| `includeDeprecated` | `false` | Boolean; otherwise warn & fall back. |
| `groupSpeedTiers` | `false` | Boolean; otherwise warn & fall back. |
| `defaultMaxOutputTokens` | `65536` | Finite positive integer `>= 1`; otherwise warn & fall back. |
| `overrideLocal` | `false` | Boolean; otherwise warn & fall back. |

**`deriveProviderBaseUrl(modelsUrl: string): string`:**
- Strips a trailing `/models` (and trailing slash) from the URL pathname (e.g. `https://api.neuralwatt.com/v1/models` → `https://api.neuralwatt.com/v1`).
- Preserves custom proxy host/prefix paths (e.g. `https://proxy.corp/nw/v1/models` → `https://proxy.corp/nw/v1`).

---

## 4. Test Plan & Acceptance Criteria

### Unit Tests (`test/config.test.ts`)
1. Calling `parseOptions(undefined)` and `parseOptions({})` returns all documented defaults.
2. Valid custom overrides are preserved accurately.
3. Invalid types or out-of-range values (`timeoutMs: 10`, `cacheTtlSeconds: -5`, `baseUrl: "not-a-url"`, `defaultMaxOutputTokens: 0`, `includeFlex: "yes"`) fall back to defaults without throwing and emit a warning via `logger.warn`.
4. `deriveProviderBaseUrl` handles standard URLs, trailing slashes, and custom proxy path prefixes.

### Definition of Done
- `npm install`, `npm run typecheck`, and `npm test` pass cleanly.
- Fixture JSON parses cleanly and matches `NeuralwattModelsResponse`.
- No runtime dependencies added beyond `@opencode/plugin`.

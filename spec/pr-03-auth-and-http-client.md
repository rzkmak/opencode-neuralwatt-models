# PR 3: Credential Resolution & Bounded HTTP Client

- **Depends on:** PR 1
- **Blocks:** PR 4
- **Can Run in Parallel With:** PR 2
- **Estimated Size:** ~220 LOC + unit tests

---

## 1. Objective

Implement OpenCode 2-native credential resolution for the `neuralwatt` integration (with environment variable and public fallbacks) and a resilient, timeout-bounded HTTP client for `GET /v1/models` supporting `Bearer` auth and `ETag` conditional requests.

---

## 2. Scope & Deliverables

### 2.1 Files to Add

| File | Responsibility |
| --- | --- |
| `src/auth.ts` | `resolveNeuralwattAuth(integration, env?)` returning `{ token?, accountKey, scope }`. |
| `src/client.ts` | `fetchNeuralwattModels(params)` wrapping `fetch` with timeout, `AbortSignal`, `Authorization`, `If-None-Match`, and payload validation. |
| `test/auth.test.ts` | Unit tests for credential precedence, account key isolation, and security guarantees. |
| `test/client.test.ts` | Unit tests for 200, 304, 401/403, 5xx, timeout abort, malformed JSON, and header redaction. |

### 2.2 Out of Scope

- `ctx.storage` caching or SWR orchestration (PR 4).
- Event subscription loop (`credential.updated` / `credential.switched`) (PR 5).

---

## 3. Detailed Specification

### 3.1 `src/auth.ts`

```ts
import type { Plugin } from "@opencode/plugin"

export interface ResolvedAuth {
  readonly token?: string
  readonly accountKey: string
  readonly scope: "public" | "authenticated"
}

export async function resolveNeuralwattAuth(
  integration: Pick<Plugin.Context["integration"], "connection">,
  env: Record<string, string | undefined> = process.env,
): Promise<ResolvedAuth>
```

**Resolution Precedence:**
1. Query `const connection = await integration.connection.active("neuralwatt")`.
2. If `connection` is present:
   - Call `const credential = await integration.connection.resolve(connection)`.
   - Extract token:
     - `credential?.type === "key"` → `credential.key.trim()`
     - `credential?.type === "oauth"` → `credential.access.trim()`
     - If still empty and `connection.type === "env"`, read `env[connection.name]?.trim()`.
   - If a non-empty token is resolved:
     - When `connection.type === "credential"` → `accountKey = "cred:" + connection.id`.
     - When `connection.type === "env"` → `accountKey = "env:" + sha256Hex(token).slice(0, 16)`.
     - Return `{ token, accountKey, scope: "authenticated" }`.
3. Fallback to `env.NEURALWATT_API_KEY?.trim()`:
   - If non-empty → return `{ token, accountKey: "env:" + sha256Hex(token).slice(0, 16), scope: "authenticated" }`.
4. Unauthenticated fallback:
   - Return `{ token: undefined, accountKey: "public", scope: "public" }`.
5. **Fail-open on integration errors:** Wrap `integration.connection.*` calls in `try/catch`; if OpenCode's connection lookup throws unexpectedly, fall through cleanly to env / public fallback without throwing.

**Security Rules:**
- Compute SHA-256 via `node:crypto` (`createHash("sha256")`) or Web Crypto; never include raw token substrings in `accountKey`.

### 3.2 `src/client.ts`

```ts
export type FetchModelsResult =
  | {
      readonly status: "ok"
      readonly models: readonly NeuralwattModel[]
      readonly scope: "public" | "authenticated"
      readonly etag?: string
    }
  | {
      readonly status: "not_modified"
      readonly etag?: string
    }
  | {
      readonly status: "error"
      readonly reason: "timeout" | "aborted" | "auth" | "http" | "network" | "invalid_payload"
      readonly httpStatus?: number
      readonly message: string
    }

export interface FetchModelsInput {
  readonly baseUrl: string
  readonly token?: string
  readonly etag?: string
  readonly timeoutMs: number
  readonly signal?: AbortSignal
  readonly fetchImpl?: typeof fetch
}

export async function fetchNeuralwattModels(input: FetchModelsInput): Promise<FetchModelsResult>
```

**Request & Response Handling:**
- Headers:
  - `Accept: application/json`
  - If `input.token`: `Authorization: Bearer ${input.token}`
  - If `input.etag`: `If-None-Match: ${input.etag}`
- Timeout & cancellation:
  - Combine `AbortSignal.timeout(input.timeoutMs)` with `input.signal` (when provided) via `AbortSignal.any(...)`.
  - Distinguish caller abort (`input.signal?.aborted`) → `reason: "aborted"` from timeout (`TimeoutError` / timeout signal aborted) → `reason: "timeout"`.
- HTTP responses:
  - `304` → `{ status: "not_modified", etag: response.headers.get("etag") ?? input.etag }`.
  - `401` / `403` → `{ status: "error", reason: "auth", httpStatus, message: "NeuralWatt authentication failed (HTTP ...). Check your neuralwatt API key." }`.
  - Other non-2xx → `{ status: "error", reason: "http", httpStatus, message: ... }`.
  - `200` → parse JSON; validate `body && Array.isArray(body.data)`. If invalid, return `reason: "invalid_payload"`.
  - Derive returned `scope`: `"authenticated"` if `body.scope === "authenticated"` or (`body.scope == null && Boolean(input.token)`), else `"public"`.
- **Never throw** out of `fetchNeuralwattModels`; all failures return `{ status: "error", ... }`.
- **Never include `input.token` or `Authorization` header** in any returned error message.

---

## 4. Test Plan & Acceptance Criteria

### Unit Tests (`test/auth.test.ts`)
1. Active `credential` connection (`type: "key"`) wins over `NEURALWATT_API_KEY` and produces `accountKey: "cred:<id>"`.
2. Active `credential` connection (`type: "oauth"`) resolves `credential.access`.
3. Active `env` connection resolves via `resolve()` or `env[connection.name]` and hashes key to `env:<16-hex>`.
4. No active connection falls back to `NEURALWATT_API_KEY`, then to `{ scope: "public", accountKey: "public" }`.
5. Changing `NEURALWATT_API_KEY` produces a different `accountKey`, and neither key contains the raw token.
6. Throwing `integration.connection.active()` falls back cleanly to `NEURALWATT_API_KEY` / public.

### Unit Tests (`test/client.test.ts`)
1. Authenticated request sends `Authorization: Bearer <token>` and `Accept: application/json`; unauthenticated omits `Authorization`.
2. `If-None-Match` is sent when `etag` is provided; `304` returns `{ status: "not_modified" }`.
3. `200 OK` returns parsed models, scope, and response `ETag`.
4. Hanging `fetch` exceeding `timeoutMs` aborts within budget and returns `reason: "timeout"`.
5. Pre-aborted / externally aborted `signal` returns `reason: "aborted"`.
6. `401`/`403` return `reason: "auth"` without leaking the token in `message`.
7. `500`, network rejection, and invalid JSON (`{}` or malformed text) return structured errors without throwing.

### Definition of Done
- `bun run typecheck` and `bun test` pass cleanly.
- Zero secrets appear in any error message or return value other than `ResolvedAuth.token`.

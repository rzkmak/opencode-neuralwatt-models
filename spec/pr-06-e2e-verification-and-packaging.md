# PR 6: Packaging, Documentation & OpenCode 2 E2E Verification

- **Depends on:** PR 5
- **Blocks:** Release / `v0.1.0` tag
- **Estimated Size:** ~150 LOC (docs + packaging smoke test)

---

## 1. Objective

Harden the package for npm/Git and local directory installation in OpenCode 2, document installation, configuration, and troubleshooting in `README.md`, add an automated `bun pm pack` tarball smoke check, and execute live End-to-End verification against OpenCode 2.

---

## 2. Scope & Deliverables

### 2.1 Files to Add / Update

| File | Responsibility |
| --- | --- |
| `package.json` | Finalize `name`, `version`, `description`, `license`, `repository`, `keywords`, `files`, `exports`, and `verify:pack` script. Verify `@opencode/plugin` and `effect` are NOT bundled. |
| `README.md` | User-facing guide: quick start (auto-discovery, local directory in `opencode.jsonc`, `opencode plugin add`), configuration options table, reasoning effort `#variant` examples, auth & caching behavior, troubleshooting. |
| `scripts/verify-pack.ts` | Automated check that runs `bun pm pack`, unpacks the tarball into a temp directory, verifies `package.json` exports & `files` list, imports the entrypoint, and asserts `default.id === "neuralwatt.models"` and `typeof default.setup === "function"`. |

### 2.2 Out of Scope

- TUI (`./tui`), GUI (`./gui-experimental`), or RPC (`./rpc`) parts (deferred to future enhancements if needed).
- OpenCode V1 compatibility shims.

---

## 3. Detailed Specification

### 3.1 `README.md` Required Sections

1. **What it does:** Live NeuralWatt catalog sync (`-flex`, `-speed`, preview models, reasoning effort variants, `limit.input`/`limit.output`) with Local-Wins merge.
2. **Requirements:** OpenCode 2.x (`>= 2.5.0`).
3. **Installation:**
   - Option A: `opencode plugin add opencode-neuralwatt-models@latest` (or `github:<owner>/opencode-neuralwatt-models#main`).
   - Option B: Local directory in `~/.config/opencode/plugins/neuralwatt-models/` (auto-discovered).
   - Option C: Explicit local directory in `opencode.jsonc` — explicitly warn that `"package"` must point to the **directory**, never `index.ts`.
4. **Configuration (`opencode.jsonc`):** Full example + options table matching Section 8 of the master spec.
5. **Authentication:** Explain that OpenCode's `neuralwatt` provider connection is automatically used (unlocking Preview models) with `NEURALWATT_API_KEY` fallback, and that switching credentials refreshes automatically.
6. **Usage Examples:**
   - Selecting models via `/models`.
   - Selecting reasoning variants via `opencode run --model neuralwatt/qwen-3.8-27b-flex#medium "..."`.
7. **Troubleshooting:** How to verify via `opencode plugin list`, check logs, or temporarily disable via `"-neuralwatt.models"` in `opencode.jsonc`.

### 3.2 Tarball Smoke Verification (`scripts/verify-pack.ts`)

Must assert:
- `bun pm pack` succeeds and produces a tarball containing `package.json` and `src/*.ts` (and does **not** include `test/`, `spec/`, `node_modules/`, or bundled copies of `effect` / `@opencode/plugin`).
- Importing the unpacked package entrypoint resolves `plugin.id === "neuralwatt.models"` and `typeof plugin.setup === "function"`.
- Cleans up its temporary directory and generated `.tgz` file on exit.

---

## 4. End-to-End Verification Checklist (OpenCode 2 Live)

Before merging PR 6, verify locally against an installed OpenCode 2 binary (`opencode --version` >= 2.5.x):

1. **Plugin Registration:** Configure the local plugin directory in `~/.config/opencode/opencode.jsonc` under `"plugins"`, run `opencode plugin list`, and confirm `neuralwatt.models` is active with zero startup warnings.
2. **Catalog Discovery (`/models`):** Open `/models` and confirm `-flex` (e.g. `qwen-3.8-27b-flex`) and `-speed` (e.g. `deepseek-v4.1-flash-speed`) models appear under `neuralwatt/`.
3. **Local-Wins Preservation:** Add a custom display name override for `neuralwatt/qwen-3.8-27b` in `opencode.jsonc` and confirm the override is preserved.
4. **Reasoning Effort Live Turn:** Run a prompt with a variant (`opencode run --model neuralwatt/qwen-3.8-27b-flex#medium "Reply with OK"`) and confirm the turn succeeds and respects the effort level.
5. **Credential Reactivity:** Connect or switch the `neuralwatt` credential in OpenCode 2 and confirm account-granted Preview models appear without restarting the server.
6. **Offline Fail-Open:** Temporarily point `options.baseUrl` at an unreachable address (`http://127.0.0.1:1/v1/models`) with `timeoutMs: 500` and confirm OpenCode 2 starts cleanly within ~500ms with default `models.dev` models intact.

---

## 5. Definition of Done

- `bun run typecheck`, `bun test`, and `bun run verify:pack` all pass cleanly.
- All 6 E2E checklist items pass against OpenCode 2 and results are recorded in the PR description.

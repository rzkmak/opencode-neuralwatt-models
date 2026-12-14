import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import { Credential, Model, type Plugin, Provider } from "@opencode/plugin"
import { createNeuralwattPlugin, PLUGIN_ID } from "../src/index.ts"
import type { ProviderEditor } from "../src/transform.ts"
import type { Logger, NeuralwattModelsResponse } from "../src/types.ts"

const fixturePath = new URL("./fixtures/neuralwatt-models.json", import.meta.url)
const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as NeuralwattModelsResponse

type MockEvent =
  | { type: "credential.updated"; data: { integrationID: string; credentialID: string } }
  | { type: "credential.switched"; data: { integrationID: string; credentialID: string | null } }
  | { type: "integration.updated"; data: Record<string, never> }
  | { type: "models-dev.refreshed"; data: Record<string, never> }

class MockEventBus {
  #queue: MockEvent[] = []
  #waiters: Array<(value: IteratorResult<MockEvent>) => void> = []
  aborted = false

  emit(event: MockEvent) {
    const waiter = this.#waiters.shift()
    if (waiter) {
      waiter({ value: event, done: false })
    } else {
      this.#queue.push(event)
    }
  }

  subscribe(signal?: AbortSignal): AsyncIterable<MockEvent> {
    signal?.addEventListener("abort", () => {
      this.aborted = true
      while (this.#waiters.length > 0) {
        this.#waiters.shift()?.({ value: undefined as unknown as MockEvent, done: true })
      }
    })

    const bus = this
    return {
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<MockEvent>> {
            if (signal?.aborted) {
              return { value: undefined as unknown as MockEvent, done: true }
            }
            const queued = bus.#queue.shift()
            if (queued) {
              return { value: queued, done: false }
            }
            return new Promise<IteratorResult<MockEvent>>((resolve) => {
              bus.#waiters.push(resolve)
            })
          },
        }
      },
    }
  }
}

function createMockContext(opts: {
  options?: Record<string, unknown>
  initialModels?: Model.Info[]
  activeCredential?: { id: string; key: string }
  providerConfigApiKey?: string
  initialStorage?: Record<string, unknown>
}) {
  const providerID = Provider.ID.make("neuralwatt")
  const storageMap = new Map<string, unknown>(Object.entries(opts.initialStorage ?? {}))
  const eventBus = new MockEventBus()
  let activeCred = opts.activeCredential
  let transformCallback: ((editor: ProviderEditor) => void) | undefined
  let reloadCount = 0
  let currentModels = new Map<string, Model.Info>()
  const lifecycleOrder: string[] = []

  const runTransform = () => {
    const records = new Map<string, { provider: Provider.Info; models: Map<string, Model.Info> }>()
    if (opts.initialModels) {
      records.set("neuralwatt", {
        provider: Provider.Info.empty(providerID),
        models: new Map(opts.initialModels.map((m) => [m.id, m])),
      })
    }

    const editor: ProviderEditor = {
      list: () => Array.from(records.values()),
      get: (id) => records.get(id),
      add: (input) => {
        records.set(input.info.id, {
          provider: input.info,
          models: new Map(input.models.map((m) => [m.id, m])),
        })
      },
      update: () => {},
      remove: (id) => {
        records.delete(id)
      },
      models: {
        set: (id, models) => {
          const rec = records.get(id)
          if (rec) rec.models = new Map(models.map((m) => [m.id, m]))
        },
        update: () => {},
        remove: () => {},
      },
    }

    transformCallback?.(editor)
    currentModels = records.get("neuralwatt")?.models ?? new Map()
  }

  const ctx = {
    options: opts.options ?? {},
    storage: {
      async get(key: string) {
        return storageMap.get(key)
      },
      async set(key: string, value: unknown) {
        storageMap.set(key, value)
      },
      async remove(key: string) {
        storageMap.delete(key)
      },
      async scan() {
        return { entries: [] }
      },
    },
    integration: {
      connection: {
        async active(integrationID: string) {
          if (integrationID !== "neuralwatt" || !activeCred) return undefined
          return {
            type: "credential" as const,
            id: Credential.ID.make(activeCred.id),
            label: "Active",
            method: "key" as const,
          }
        },
        async resolve() {
          if (!activeCred) return undefined
          return { type: "key" as const, key: activeCred.key }
        },
        async status() {},
      },
    },
    provider: {
      async get() {
        if (!opts.providerConfigApiKey) return undefined
        return {
          location: { directory: "/mock" },
          data: {
            ...Provider.Info.empty(providerID),
            settings: { apiKey: opts.providerConfigApiKey },
          },
        }
      },
      async transform(cb: (editor: ProviderEditor) => void) {
        lifecycleOrder.push("transform")
        transformCallback = cb
        runTransform()
        return { async dispose() {} }
      },
      async reload() {
        lifecycleOrder.push("reload")
        reloadCount++
        runTransform()
      },
    },
    event: {
      subscribe(subOpts?: { signal?: AbortSignal }) {
        return eventBus.subscribe(subOpts?.signal)
      },
    },
  } as unknown as Plugin.Context

  return {
    ctx,
    storageMap,
    eventBus,
    setActiveCredential(next: { id: string; key: string } | undefined) {
      activeCred = next
    },
    get reloadCount() {
      return reloadCount
    },
    get models() {
      return currentModels
    },
    get lifecycleOrder() {
      return lifecycleOrder
    },
  }
}

const silentLogger: Logger = {
  info() {},
  warn() {},
  debug() {},
}

describe("createNeuralwattPlugin lifecycle", () => {
  it("cold startup fetches fixture, caches it, and preserves local-wins sentinel models", async () => {
    const sentinel: Model.Info = {
      ...Model.Info.default(Provider.ID.make("neuralwatt"), Model.ID.make("qwen-3.8-27b")),
      name: "Local Sentinel",
    }
    const mock = createMockContext({
      options: { refreshIntervalSeconds: 0 },
      initialModels: [sentinel],
      activeCredential: { id: "cred_1", key: "nw-key-1" },
    })

    let fetchCount = 0
    const plugin = createNeuralwattPlugin({
      logger: silentLogger,
      env: {},
      fetchImpl: async () => {
        fetchCount++
        return new Response(JSON.stringify(fixture), {
          status: 200,
          headers: { "content-type": "application/json", etag: '"v1"' },
        })
      },
    })

    assert.equal(plugin.id, PLUGIN_ID)
    const cleanup = await plugin.setup(mock.ctx)

    assert.equal(fetchCount, 1)
    assert.equal(mock.models.get("qwen-3.8-27b"), sentinel)
    assert.ok(mock.models.has("qwen-3.8-27b-flex"))
    assert.ok(mock.models.has("deepseek-v4.1-flash-speed"))
    assert.equal(mock.models.has("bison-1"), false)
    assert.ok(mock.storageMap.has("models/v1/cred:cred_1"))

    await cleanup?.()
    assert.equal(mock.eventBus.aborted, true)
  })

  it("warm startup serves fresh cache with 0 HTTP requests", async () => {
    const now = 500_000
    const mock = createMockContext({
      options: { refreshIntervalSeconds: 0 },
      activeCredential: { id: "cred_1", key: "nw-key-1" },
      initialStorage: {
        "models/v1/cred:cred_1": {
          schemaVersion: 1,
          fetchedAt: now,
          scope: "authenticated",
          data: [{ id: "cached-flex-model", object: "model" }],
        },
      },
    })

    let fetchCount = 0
    const plugin = createNeuralwattPlugin({
      logger: silentLogger,
      env: {},
      now: () => now,
      fetchImpl: async () => {
        fetchCount++
        return new Response(JSON.stringify(fixture), { status: 200 })
      },
    })

    const cleanup = await plugin.setup(mock.ctx)
    assert.equal(fetchCount, 0)
    assert.ok(mock.models.has("cached-flex-model"))
    await cleanup?.()
  })

  it("reloads on neuralwatt credential.switched, ignores other integrations, and reloads on models-dev.refreshed", async () => {
    const mock = createMockContext({
      options: { refreshIntervalSeconds: 0 },
      activeCredential: { id: "cred_1", key: "nw-key-1" },
    })

    const seenAuthHeaders: string[] = []
    const plugin = createNeuralwattPlugin({
      logger: silentLogger,
      env: {},
      fetchImpl: async (_url, init) => {
        const auth = ((init?.headers ?? {}) as Record<string, string>).Authorization ?? ""
        seenAuthHeaders.push(auth)
        const modelId = auth === "Bearer nw-key-2" ? "preview-account-2" : "standard-account-1"
        return new Response(
          JSON.stringify({ object: "list", scope: "authenticated", data: [{ id: modelId, object: "model" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      },
    })

    const cleanup = await plugin.setup(mock.ctx)
    assert.ok(mock.models.has("standard-account-1"))
    assert.equal(mock.reloadCount, 0)

    // Unrelated integration event should be ignored
    mock.eventBus.emit({
      type: "credential.switched",
      data: { integrationID: "openai", credentialID: "cred_x" },
    })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(seenAuthHeaders.length, 1)
    assert.equal(mock.reloadCount, 0)

    // Switch neuralwatt credential
    mock.setActiveCredential({ id: "cred_2", key: "nw-key-2" })
    mock.eventBus.emit({
      type: "credential.switched",
      data: { integrationID: "neuralwatt", credentialID: "cred_2" },
    })
    await new Promise((r) => setTimeout(r, 30))
    assert.deepEqual(seenAuthHeaders, ["Bearer nw-key-1", "Bearer nw-key-2"])
    assert.equal(mock.reloadCount, 1)
    assert.ok(mock.models.has("preview-account-2"))

    // models-dev.refreshed triggers provider.reload() without HTTP refetch
    mock.eventBus.emit({ type: "models-dev.refreshed", data: {} })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(seenAuthHeaders.length, 2)
    assert.equal(mock.reloadCount, 2)

    await cleanup?.()
  })

  it("fails open cleanly on network failure during startup", async () => {
    const sentinel: Model.Info = {
      ...Model.Info.default(Provider.ID.make("neuralwatt"), Model.ID.make("qwen-3.8-27b")),
      name: "Existing Model",
    }
    const mock = createMockContext({
      options: { refreshIntervalSeconds: 0 },
      initialModels: [sentinel],
    })

    const plugin = createNeuralwattPlugin({
      logger: silentLogger,
      env: {},
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED")
      },
    })

    const cleanup = await plugin.setup(mock.ctx)
    assert.equal(mock.models.get("qwen-3.8-27b"), sentinel)
    await cleanup?.()
  })

  it("reads providers.neuralwatt.settings.apiKey from ProviderGetOutput.data", async () => {
    const secret = "nw-provider-config-key"
    const mock = createMockContext({
      options: { refreshIntervalSeconds: 0 },
      providerConfigApiKey: secret,
    })

    let seenAuthHeader: string | undefined
    const plugin = createNeuralwattPlugin({
      logger: silentLogger,
      env: {},
      fetchImpl: async (_url, init) => {
        seenAuthHeader = ((init?.headers ?? {}) as Record<string, string>).Authorization
        return new Response(
          JSON.stringify({
            object: "list",
            scope: "authenticated",
            data: [{ id: "config-key-preview", object: "model" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      },
    })

    const cleanup = await plugin.setup(mock.ctx)
    assert.equal(seenAuthHeader, `Bearer ${secret}`)
    assert.ok(mock.models.has("config-key-preview"))
    const cfgCacheKey = Array.from(mock.storageMap.keys()).find((k) => k.startsWith("models/v1/cfg:"))
    assert.ok(cfgCacheKey, "expected cache entry keyed under models/v1/cfg:<hash>")
    assert.equal(cfgCacheKey.includes(secret), false)
    await cleanup?.()
  })

  it("registers provider transform before running SWR background refresh and reload", async () => {
    const now = 5_000_000
    const mock = createMockContext({
      options: { refreshIntervalSeconds: 0, staleWhileRevalidate: true },
      activeCredential: { id: "cred_1", key: "nw-key-1" },
      initialStorage: {
        "models/v1/cred:cred_1": {
          schemaVersion: 1,
          fetchedAt: now - 4_000_000, // expired (> 1h)
          scope: "authenticated",
          data: [{ id: "stale-model", object: "model" }],
        },
      },
    })

    const plugin = createNeuralwattPlugin({
      logger: silentLogger,
      env: {},
      now: () => now,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            object: "list",
            scope: "authenticated",
            data: [{ id: "fresh-swr-model", object: "model" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    })

    const cleanup = await plugin.setup(mock.ctx)
    await new Promise((r) => setTimeout(r, 30))

    assert.deepEqual(mock.lifecycleOrder, ["transform", "reload"])
    assert.ok(mock.models.has("fresh-swr-model"))
    assert.equal(mock.models.has("stale-model"), false)
    await cleanup?.()
  })

  it("guards periodic refresh timer against unexpected errors and stops on cleanup", async () => {
    const warnings: Array<{ message: string; meta?: Record<string, unknown> }> = []
    const logger: Logger = {
      info() {},
      warn(message, meta) {
        warnings.push({ message, meta })
      },
      debug() {},
    }

    const mock = createMockContext({
      options: { refreshIntervalSeconds: 0.03 },
      activeCredential: { id: "cred_1", key: "nw-key-1" },
    })

    let fetchCount = 0
    const plugin = createNeuralwattPlugin({
      logger,
      env: {},
      fetchImpl: async () => {
        fetchCount++
        return new Response(
          JSON.stringify({
            object: "list",
            scope: "authenticated",
            data: [{ id: `model-v${fetchCount}`, object: "model" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      },
    })

    const cleanup = await plugin.setup(mock.ctx)
    await new Promise((r) => setTimeout(r, 80))
    assert.ok(fetchCount >= 2, `expected timer refresh to fire, got ${fetchCount} fetches`)
    assert.equal(warnings.length, 0)

    await cleanup?.()
    const countAfterCleanup = fetchCount
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(fetchCount, countAfterCleanup)
  })

  it("logs unauthenticated fallback warning once per unauthenticated state across repeated refreshes", async () => {
    const warnings: Array<{ message: string; meta?: Record<string, unknown> }> = []
    const logger: Logger = {
      info() {},
      warn(message, meta) {
        warnings.push({ message, meta })
      },
      debug() {},
    }

    const mock = createMockContext({
      options: { refreshIntervalSeconds: 0 },
    })

    const plugin = createNeuralwattPlugin({
      logger,
      env: {},
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            object: "list",
            scope: "public",
            data: [{ id: "public-model", object: "model" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    })

    const cleanup = await plugin.setup(mock.ctx)
    const publicWarnings = () => warnings.filter((w) => w.meta?.source === "public")
    assert.equal(publicWarnings().length, 1)

    // Repeated refreshes while still unauthenticated must not spam additional warnings
    mock.eventBus.emit({ type: "integration.updated", data: {} })
    mock.eventBus.emit({
      type: "credential.switched",
      data: { integrationID: "neuralwatt", credentialID: null },
    })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(publicWarnings().length, 1)

    // Connect an integration credential, then disconnect back to unauthenticated -> logs once more
    mock.setActiveCredential({ id: "cred_1", key: "nw-key-1" })
    mock.eventBus.emit({
      type: "credential.switched",
      data: { integrationID: "neuralwatt", credentialID: "cred_1" },
    })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(publicWarnings().length, 1)

    mock.setActiveCredential(undefined)
    mock.eventBus.emit({
      type: "credential.switched",
      data: { integrationID: "neuralwatt", credentialID: null },
    })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(publicWarnings().length, 2)

    await cleanup?.()
  })
})

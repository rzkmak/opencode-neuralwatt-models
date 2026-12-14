import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Model, Provider } from "@opencode/plugin"
import { applyNeuralwattProviderTransform, type ProviderEditor } from "../src/transform.ts"

const providerID = Provider.ID.make("neuralwatt")

function makeModel(id: string, name: string): Model.Info {
  return {
    ...Model.Info.default(providerID, Model.ID.make(id)),
    name,
  }
}

function createMockEditor(initial?: {
  provider: Provider.Info
  models: Model.Info[]
}): {
  editor: ProviderEditor
  records: Map<string, { provider: Provider.Info; models: Map<string, Model.Info> }>
  addCalls: number
  setCalls: number
} {
  const records = new Map<string, { provider: Provider.Info; models: Map<string, Model.Info> }>()
  if (initial) {
    records.set(initial.provider.id, {
      provider: initial.provider,
      models: new Map(initial.models.map((m) => [m.id, m])),
    })
  }

  const state = { addCalls: 0, setCalls: 0 }

  const editor: ProviderEditor = {
    list() {
      return Array.from(records.values()).map((r) => ({
        provider: r.provider,
        models: r.models,
      }))
    },
    get(id) {
      const rec = records.get(id)
      return rec ? { provider: rec.provider, models: rec.models } : undefined
    },
    add(input) {
      state.addCalls++
      records.set(input.info.id, {
        provider: input.info,
        models: new Map(input.models.map((m) => [m.id, m])),
      })
    },
    update() {},
    remove(id) {
      records.delete(id)
    },
    models: {
      set(id, models) {
        state.setCalls++
        const rec = records.get(id)
        if (!rec) return
        rec.models = new Map(models.map((m) => [m.id, m]))
      },
      update() {},
      remove() {},
    },
  }

  return {
    editor,
    records,
    get addCalls() {
      return state.addCalls
    },
    get setCalls() {
      return state.setCalls
    },
  }
}

describe("applyNeuralwattProviderTransform", () => {
  it("preserves existing models by reference when overrideLocal is false (Local-Wins)", () => {
    const sentinel = makeModel("qwen-3.8-27b", "Local Sentinel Qwen")
    const mock = createMockEditor({
      provider: Provider.Info.empty(providerID),
      models: [sentinel],
    })

    const liveQwen = makeModel("qwen-3.8-27b", "Live Qwen")
    const liveFlex = makeModel("qwen-3.8-27b-flex", "Qwen 3.8 27B (flex)")

    applyNeuralwattProviderTransform(mock.editor, [liveQwen, liveFlex], {
      providerBaseUrl: "https://api.neuralwatt.com/v1",
      overrideLocal: false,
    })

    const result = mock.records.get("neuralwatt")
    assert.ok(result)
    assert.equal(result.models.size, 2)
    assert.equal(result.models.get("qwen-3.8-27b"), sentinel)
    assert.equal(result.models.get("qwen-3.8-27b-flex"), liveFlex)
  })

  it("replaces matching models when overrideLocal is true while preserving local-only models", () => {
    const localExisting = makeModel("qwen-3.8-27b", "Local Qwen")
    const localOnly = makeModel("custom-local-model", "Custom Local")
    const mock = createMockEditor({
      provider: Provider.Info.empty(providerID),
      models: [localExisting, localOnly],
    })

    const liveQwen = makeModel("qwen-3.8-27b", "Live Qwen Updated")

    applyNeuralwattProviderTransform(mock.editor, [liveQwen], {
      providerBaseUrl: "https://api.neuralwatt.com/v1",
      overrideLocal: true,
    })

    const result = mock.records.get("neuralwatt")
    assert.ok(result)
    assert.equal(result.models.get("qwen-3.8-27b"), liveQwen)
    assert.equal(result.models.get("custom-local-model"), localOnly)
  })

  it("is a no-op when discoveredModels is empty", () => {
    const mock = createMockEditor({
      provider: Provider.Info.empty(providerID),
      models: [makeModel("qwen-3.8-27b", "Local")],
    })

    applyNeuralwattProviderTransform(mock.editor, [], {
      providerBaseUrl: "https://api.neuralwatt.com/v1",
      overrideLocal: false,
    })

    assert.equal(mock.addCalls, 0)
    assert.equal(mock.setCalls, 0)
  })

  it("bootstraps neuralwatt provider via editor.add when missing from models.dev", () => {
    const mock = createMockEditor()
    const liveFlex = makeModel("qwen-3.8-27b-flex", "Qwen 3.8 27B (flex)")

    applyNeuralwattProviderTransform(mock.editor, [liveFlex], {
      providerBaseUrl: "https://api.neuralwatt.com/v1",
      overrideLocal: false,
    })

    assert.equal(mock.addCalls, 1)
    const rec = mock.records.get("neuralwatt")
    assert.ok(rec)
    assert.equal(rec.provider.package, "@opencode/ai/providers/openai-compatible")
    assert.equal(rec.provider.integrationID, "neuralwatt")
    assert.equal(rec.provider.settings?.baseURL, "https://api.neuralwatt.com/v1")
    assert.equal(rec.models.get("qwen-3.8-27b-flex"), liveFlex)
  })

  it("is deterministic and replayable across fresh editors", () => {
    const discovered = [makeModel("qwen-3.8-27b-flex", "Qwen Flex")]
    const opts = { providerBaseUrl: "https://api.neuralwatt.com/v1", overrideLocal: false }

    const editor1 = createMockEditor()
    const editor2 = createMockEditor()
    applyNeuralwattProviderTransform(editor1.editor, discovered, opts)
    applyNeuralwattProviderTransform(editor2.editor, discovered, opts)

    assert.deepEqual(
      Array.from(editor1.records.get("neuralwatt")?.models.keys() ?? []),
      Array.from(editor2.records.get("neuralwatt")?.models.keys() ?? []),
    )
  })
})

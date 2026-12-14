import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import { DEFAULT_OPTIONS } from "../src/config.ts"
import { isEligibleChatModel, mapCost, mapNeuralwattCatalog, mapReasoning } from "../src/mapper.ts"
import type { NeuralwattModel, NeuralwattModelsResponse } from "../src/types.ts"

const fixturePath = new URL("./fixtures/neuralwatt-models.json", import.meta.url)
const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as NeuralwattModelsResponse

function byId(models: ReturnType<typeof mapNeuralwattCatalog>) {
  return new Map(models.map((m) => [m.id as string, m]))
}

describe("isEligibleChatModel & catalog filtering", () => {
  it("excludes decision and non-chat models (bison-1, mammoth-1, nw-decision)", () => {
    const mapped = mapNeuralwattCatalog(fixture.data, DEFAULT_OPTIONS)
    const map = byId(mapped)

    assert.equal(map.has("bison-1"), false)
    assert.equal(map.has("mammoth-1"), false)
    assert.equal(map.has("nw-decision"), false)
    // 26 total in fixture minus 3 decision models = 23 chat models
    assert.equal(mapped.length, 23)
  })

  it("respects includeFlex, includeSpeed, and includeDeprecated flags", () => {
    const noFlex = mapNeuralwattCatalog(fixture.data, {
      ...DEFAULT_OPTIONS,
      includeFlex: false,
    })
    assert.equal(
      noFlex.some((m) => (m.id as string).endsWith("-flex")),
      false,
    )
    assert.equal(
      noFlex.some((m) => (m.id as string) === "deepseek-v4.1-flash-speed"),
      true,
    )

    const noSpeed = mapNeuralwattCatalog(fixture.data, {
      ...DEFAULT_OPTIONS,
      includeSpeed: false,
    })
    assert.equal(
      noSpeed.some((m) => (m.id as string) === "deepseek-v4.1-flash-speed"),
      false,
    )
    assert.equal(
      noSpeed.some((m) => (m.id as string) === "qwen-3.8-27b-flex"),
      true,
    )

    const deprecatedModel: NeuralwattModel = {
      id: "legacy-model-v1",
      object: "model",
      metadata: {
        display_name: "Legacy Model V1",
        deprecated: true,
        limits: { max_context_length: 32768, max_output_tokens: 4096 },
      },
      architecture: { input_modalities: ["text"], output_modalities: ["text"] },
    }

    assert.equal(isEligibleChatModel(deprecatedModel, DEFAULT_OPTIONS), false)
    assert.equal(
      isEligibleChatModel(deprecatedModel, { ...DEFAULT_OPTIONS, includeDeprecated: true }),
      true,
    )

    const includedDeprecated = mapNeuralwattCatalog([deprecatedModel], {
      ...DEFAULT_OPTIONS,
      includeDeprecated: true,
    })
    assert.equal(includedDeprecated.length, 1)
    assert.equal(includedDeprecated[0]?.status, "deprecated")
  })

  it("never synthesizes -flex entries for models without flex support", () => {
    const mapped = mapNeuralwattCatalog(fixture.data, DEFAULT_OPTIONS)
    const map = byId(mapped)

    assert.equal(map.has("gemma-4-31b"), true)
    assert.equal(map.has("gemma-4-31b-flex"), false)
  })
})

describe("Model.Info limits, modalities, and pricing mapping", () => {
  it("applies defaultMaxOutputTokens for null max_output_tokens and maps limit.input", () => {
    const mapped = mapNeuralwattCatalog(fixture.data, DEFAULT_OPTIONS)
    const map = byId(mapped)

    for (const id of ["glm-5.3", "glm-5.3-flash", "kimi-k3.1-pro", "nw-large"]) {
      const model = map.get(id)
      assert.ok(model, `expected ${id} in mapped catalog`)
      assert.equal(model.limit.output, DEFAULT_OPTIONS.defaultMaxOutputTokens)
      assert.equal(model.limit.input, 1044480)
    }

    const customDefault = mapNeuralwattCatalog(fixture.data, {
      ...DEFAULT_OPTIONS,
      defaultMaxOutputTokens: 32768,
    })
    assert.equal(byId(customDefault).get("glm-5.3")?.limit.output, 32768)

    const qwen = map.get("qwen-3.8-27b")
    assert.ok(qwen)
    assert.equal(qwen.limit.context, 262128)
    assert.equal(qwen.limit.input, 258048)
    assert.equal(qwen.limit.output, 131072)
    assert.deepEqual(qwen.capabilities.input, ["text", "image"])
    assert.deepEqual(qwen.capabilities.output, ["text"])
    assert.equal(qwen.capabilities.tools, true)
  })

  it("maps tiered cost array and omits cost when pricing_tbd is true", () => {
    const mapped = mapNeuralwattCatalog(fixture.data, DEFAULT_OPTIONS)
    const map = byId(mapped)

    const flex = map.get("qwen-3.8-27b-flex")
    assert.ok(flex)
    assert.equal(flex.name, "Qwen 3.8 27B (flex)")
    assert.equal(flex.cost.length, 1)
    assert.equal(flex.cost[0]?.input, 0.2925)
    assert.equal(flex.cost[0]?.output, 2.08)
    assert.equal(flex.cost[0]?.cache.read, 0.1625)
    assert.equal(flex.cost[0]?.cache.write, 0)

    const tbdModel: NeuralwattModel = {
      id: "preview-tbd",
      object: "model",
      metadata: {
        pricing: {
          input_per_million: 1.0,
          output_per_million: 2.0,
          pricing_tbd: true,
        },
      },
    }
    assert.deepEqual(mapCost(tbdModel), [])
  })
})

describe("reasoning effort mapping", () => {
  it("maps supported_efforts, mandatory exclusion, disabled reasoning, and default effort", () => {
    const mapped = mapNeuralwattCatalog(fixture.data, DEFAULT_OPTIONS)
    const map = byId(mapped)

    // glm-5.3: mandatory reasoning, omits "none"
    const glm = map.get("glm-5.3")
    assert.ok(glm)
    assert.deepEqual(
      glm.variants.map((v) => v.id),
      ["max", "high", "low"],
    )
    assert.equal(glm.settings?.reasoningEffort, "max")

    // qwen3.6-35b-fast: capabilities.reasoning === false -> no variants, no default
    const fast = map.get("qwen3.6-35b-fast")
    assert.ok(fast)
    assert.deepEqual(fast.variants, [])
    assert.equal(fast.settings, undefined)

    // qwen-3.8-27b: non-mandatory with xhigh default
    const qwen = map.get("qwen-3.8-27b")
    assert.ok(qwen)
    assert.deepEqual(
      qwen.variants.map((v) => v.id),
      ["xhigh", "medium", "low", "none"],
    )
    assert.equal(qwen.variants[1]?.settings?.reasoningEffort, "medium")
    assert.equal(qwen.settings?.reasoningEffort, "xhigh")

    // gemma-4-31b: default_effort === "none" preserved
    const gemma = map.get("gemma-4-31b")
    assert.ok(gemma)
    assert.deepEqual(
      gemma.variants.map((v) => v.id),
      ["max", "none"],
    )
    assert.equal(gemma.settings?.reasoningEffort, "none")

    // Synthetic mandatory model that accidentally includes "none" in supported_efforts
    const mandatoryWithNone: NeuralwattModel = {
      id: "mandatory-test",
      object: "model",
      metadata: {
        capabilities: { reasoning: true, reasoning_effort: true },
        reasoning: {
          mandatory: true,
          supported_efforts: ["high", "low", "none", "high"],
          default_effort: "none",
        },
      },
    }
    const res = mapReasoning(mandatoryWithNone)
    assert.deepEqual(
      res.variants.map((v) => v.id),
      ["high", "low"],
    )
    assert.equal(res.settings, undefined)
  })
})

describe("groupSpeedTiers (experimental.speed)", () => {
  it("omits experimental.speed by default and populates it when enabled", () => {
    const ungrouped = byId(mapNeuralwattCatalog(fixture.data, DEFAULT_OPTIONS))
    assert.equal(ungrouped.get("qwen-3.8-27b-flex")?.experimental, undefined)
    assert.equal(ungrouped.get("deepseek-v4.1-flash-speed")?.experimental, undefined)

    const grouped = byId(
      mapNeuralwattCatalog(fixture.data, { ...DEFAULT_OPTIONS, groupSpeedTiers: true }),
    )
    assert.deepEqual(grouped.get("qwen-3.8-27b-flex")?.experimental?.speed, {
      base: "qwen-3.8-27b",
      id: "flex",
      faster: false,
    })
    assert.deepEqual(grouped.get("deepseek-v4.1-flash-speed")?.experimental?.speed, {
      base: "deepseek-v4.1-flash",
      id: "speed",
      faster: true,
    })
    assert.equal(grouped.get("qwen-3.8-27b")?.experimental, undefined)

    // Orphaned -flex without matching base model should omit experimental.speed
    const orphanFlex: NeuralwattModel = {
      id: "orphan-model-flex",
      object: "model",
      metadata: { priority_tier: "flex" },
      architecture: { input_modalities: ["text"], output_modalities: ["text"] },
    }
    const orphanMapped = mapNeuralwattCatalog([orphanFlex], {
      ...DEFAULT_OPTIONS,
      groupSpeedTiers: true,
    })
    assert.equal(orphanMapped[0]?.experimental, undefined)
  })
})

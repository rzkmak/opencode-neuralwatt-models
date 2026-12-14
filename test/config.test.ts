import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import { DEFAULT_OPTIONS, deriveProviderBaseUrl, parseOptions } from "../src/config.ts"
import type { Logger, NeuralwattModelsResponse } from "../src/types.ts"

function createMockLogger(): { logger: Logger; warnings: Array<{ message: string; meta?: Record<string, unknown> }> } {
  const warnings: Array<{ message: string; meta?: Record<string, unknown> }> = []
  return {
    warnings,
    logger: {
      warn(message, meta) {
        warnings.push({ message, meta })
      },
    },
  }
}

describe("parseOptions", () => {
  it("returns all documented defaults when input is undefined or empty", () => {
    const { logger, warnings } = createMockLogger()
    assert.deepEqual(parseOptions(undefined, logger), DEFAULT_OPTIONS)
    assert.deepEqual(parseOptions({}, logger), DEFAULT_OPTIONS)
    assert.equal(warnings.length, 0)
  })

  it("preserves valid custom overrides and derives providerBaseUrl", () => {
    const { logger, warnings } = createMockLogger()
    const parsed = parseOptions(
      {
        baseUrl: "https://proxy.example.com/nw/v1/models",
        cacheTtlSeconds: 0,
        refreshIntervalSeconds: 0,
        timeoutMs: 5000,
        staleWhileRevalidate: false,
        includeFlex: false,
        includeSpeed: false,
        includeDeprecated: true,
        groupSpeedTiers: true,
        defaultMaxOutputTokens: 32768,
        overrideLocal: true,
      },
      logger,
    )

    assert.deepEqual(parsed, {
      baseUrl: "https://proxy.example.com/nw/v1/models",
      providerBaseUrl: "https://proxy.example.com/nw/v1",
      cacheTtlSeconds: 0,
      refreshIntervalSeconds: 0,
      timeoutMs: 5000,
      staleWhileRevalidate: false,
      includeFlex: false,
      includeSpeed: false,
      includeDeprecated: true,
      groupSpeedTiers: true,
      defaultMaxOutputTokens: 32768,
      overrideLocal: true,
    })
    assert.equal(warnings.length, 0)
  })

  it("falls back to defaults and warns on invalid or out-of-range options", () => {
    const { logger, warnings } = createMockLogger()
    const parsed = parseOptions(
      {
        baseUrl: "not-a-url",
        cacheTtlSeconds: -5,
        refreshIntervalSeconds: Number.NaN,
        timeoutMs: 10,
        staleWhileRevalidate: "true",
        includeFlex: "yes",
        includeSpeed: 1,
        includeDeprecated: null,
        groupSpeedTiers: {},
        defaultMaxOutputTokens: 0,
        overrideLocal: "false",
      },
      logger,
    )

    assert.deepEqual(parsed, DEFAULT_OPTIONS)
    assert.equal(warnings.length, 11)
  })

  it("rejects non-http(s) URL protocols and non-integer timeoutMs/defaultMaxOutputTokens", () => {
    const { logger, warnings } = createMockLogger()
    const parsed = parseOptions(
      {
        baseUrl: "file:///etc/passwd",
        timeoutMs: 1500.5,
        defaultMaxOutputTokens: 1024.25,
      },
      logger,
    )

    assert.equal(parsed.baseUrl, DEFAULT_OPTIONS.baseUrl)
    assert.equal(parsed.timeoutMs, DEFAULT_OPTIONS.timeoutMs)
    assert.equal(parsed.defaultMaxOutputTokens, DEFAULT_OPTIONS.defaultMaxOutputTokens)
    assert.equal(warnings.length, 3)
  })
})

describe("deriveProviderBaseUrl", () => {
  it("strips trailing /models and trailing slashes", () => {
    assert.equal(
      deriveProviderBaseUrl("https://api.neuralwatt.com/v1/models"),
      "https://api.neuralwatt.com/v1",
    )
    assert.equal(
      deriveProviderBaseUrl("https://api.neuralwatt.com/v1/models/"),
      "https://api.neuralwatt.com/v1",
    )
    assert.equal(
      deriveProviderBaseUrl("https://proxy.corp:8443/nw/v1/models"),
      "https://proxy.corp:8443/nw/v1",
    )
    assert.equal(
      deriveProviderBaseUrl("http://127.0.0.1:8000/models"),
      "http://127.0.0.1:8000",
    )
  })

  it("leaves URLs without /models suffix clean without trailing slash", () => {
    assert.equal(
      deriveProviderBaseUrl("https://api.neuralwatt.com/v1/"),
      "https://api.neuralwatt.com/v1",
    )
  })
})

describe("neuralwatt-models fixture", () => {
  it("parses cleanly as NeuralwattModelsResponse and contains key edge-case models", () => {
    const fixtureUrl = new URL("./fixtures/neuralwatt-models.json", import.meta.url)
    const raw = JSON.parse(readFileSync(fixtureUrl, "utf8")) as NeuralwattModelsResponse

    assert.equal(raw.object, "list")
    assert.ok(Array.isArray(raw.data))
    assert.ok(raw.data.length > 0)

    const ids = new Set(raw.data.map((m) => m.id))
    assert.ok(ids.has("qwen-3.8-27b"))
    assert.ok(ids.has("qwen-3.8-27b-flex"))
    assert.ok(ids.has("deepseek-v4.1-flash-speed"))
    assert.ok(ids.has("glm-5.3"))
    assert.ok(ids.has("qwen3.6-35b-fast"))
    assert.ok(ids.has("gemma-4-31b"))
    assert.ok(ids.has("bison-1"))
  })
})

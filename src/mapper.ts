import { Model, Provider } from "@opencode/plugin"
import type { NeuralwattModel, ResolvedPluginOptions } from "./types.ts"

const FALLBACK_CONTEXT_LIMIT = 200_000

export type FilterOptions = Pick<
  ResolvedPluginOptions,
  "includeFlex" | "includeSpeed" | "includeDeprecated"
>

export type MapperOptions = Pick<
  ResolvedPluginOptions,
  "includeFlex" | "includeSpeed" | "includeDeprecated" | "groupSpeedTiers" | "defaultMaxOutputTokens"
>

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function normalizeModalities(modalities: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(modalities)) return ["text"]
  const cleaned = modalities
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  return cleaned.length > 0 ? cleaned : ["text"]
}

export function isEligibleChatModel(model: NeuralwattModel, options: FilterOptions): boolean {
  if (typeof model.id !== "string" || model.id.trim().length === 0) {
    return false
  }

  const metadata = model.metadata
  if (metadata?.capabilities?.task === "decision") {
    return false
  }

  const outputModalities = model.architecture?.output_modalities
  if (Array.isArray(outputModalities) && !outputModalities.includes("text")) {
    return false
  }

  if (metadata?.limits?.max_output_tokens === 0) {
    return false
  }

  if (metadata?.deprecated === true && !options.includeDeprecated) {
    return false
  }

  if (metadata?.priority_tier === "flex" && !options.includeFlex) {
    return false
  }

  if (metadata?.priority_tier === "speed" && !options.includeSpeed) {
    return false
  }

  return true
}

export function mapCost(model: NeuralwattModel): Model.Cost[] {
  const pricing = model.metadata?.pricing
  if (!pricing || pricing.pricing_tbd === true) {
    return []
  }

  if (
    !isNonNegativeFinite(pricing.input_per_million) ||
    !isNonNegativeFinite(pricing.output_per_million)
  ) {
    return []
  }

  const usd = Model.Cost.fields.input
  const cacheRead = isNonNegativeFinite(pricing.cached_input_per_million)
    ? usd.make(pricing.cached_input_per_million)
    : usd.zero

  return [
    {
      input: usd.make(pricing.input_per_million),
      output: usd.make(pricing.output_per_million),
      cache: {
        read: cacheRead,
        write: usd.zero,
      },
    },
  ]
}

export function mapReasoning(model: NeuralwattModel): {
  readonly variants: Model.Variant[]
  readonly settings?: Model.Settings
} {
  const capabilities = model.metadata?.capabilities
  const reasoning = model.metadata?.reasoning

  if (
    capabilities?.reasoning !== true ||
    capabilities?.reasoning_effort !== true ||
    !reasoning ||
    !Array.isArray(reasoning.supported_efforts) ||
    reasoning.supported_efforts.length === 0
  ) {
    return { variants: [] }
  }

  const mandatory = reasoning.mandatory === true
  const seen = new Set<string>()
  const efforts: string[] = []

  for (const rawEffort of reasoning.supported_efforts) {
    if (typeof rawEffort !== "string") continue
    const effort = rawEffort.trim()
    if (effort.length === 0) continue
    if (mandatory && effort === "none") continue
    if (seen.has(effort)) continue
    seen.add(effort)
    efforts.push(effort)
  }

  const variants: Model.Variant[] = efforts.map((effort) => ({
    id: Model.VariantID.make(effort),
    settings: { reasoningEffort: effort },
  }))

  const defaultEffort =
    typeof reasoning.default_effort === "string" ? reasoning.default_effort.trim() : ""
  const settings: Model.Settings | undefined =
    defaultEffort.length > 0 && !(mandatory && defaultEffort === "none")
      ? { reasoningEffort: defaultEffort }
      : undefined

  return settings ? { variants, settings } : { variants }
}

function mapSpeed(
  model: NeuralwattModel,
  groupSpeedTiers: boolean,
  eligibleIds: ReadonlySet<string>,
): Model.Speed | undefined {
  if (!groupSpeedTiers) return undefined

  const tier = model.metadata?.priority_tier
  if (tier === "flex" && model.id.endsWith("-flex")) {
    const baseId = model.id.slice(0, -"-flex".length)
    if (baseId.length > 0 && eligibleIds.has(baseId)) {
      return {
        base: Model.ID.make(baseId),
        id: "flex",
        faster: false,
      }
    }
  }

  if (tier === "speed" && model.id.endsWith("-speed")) {
    const baseId = model.id.slice(0, -"-speed".length)
    if (baseId.length > 0 && eligibleIds.has(baseId)) {
      return {
        base: Model.ID.make(baseId),
        id: "speed",
        faster: true,
      }
    }
  }

  return undefined
}

export function mapNeuralwattModel(
  model: NeuralwattModel,
  options: Pick<MapperOptions, "groupSpeedTiers" | "defaultMaxOutputTokens">,
  providerID: Provider.ID,
  eligibleIds: ReadonlySet<string>,
): Model.Info {
  const limits = model.metadata?.limits
  const context = isPositiveInteger(limits?.max_context_length)
    ? limits.max_context_length
    : isPositiveInteger(model.max_model_len)
      ? model.max_model_len
      : FALLBACK_CONTEXT_LIMIT

  const output = isPositiveInteger(limits?.max_output_tokens)
    ? limits.max_output_tokens
    : Math.min(options.defaultMaxOutputTokens, context)

  const limit: Model.Info["limit"] = isPositiveInteger(limits?.max_prompt_tokens)
    ? { context, input: limits.max_prompt_tokens, output }
    : { context, output }

  const id = Model.ID.make(model.id)
  const name = model.metadata?.display_name?.trim() || model.id
  const released =
    typeof model.created === "number" && Number.isFinite(model.created) && model.created > 0
      ? model.created * 1000
      : 0

  const { variants, settings } = mapReasoning(model)
  const speed = mapSpeed(model, options.groupSpeedTiers, eligibleIds)

  return {
    id,
    modelID: id,
    providerID,
    name,
    type: "chat",
    status: model.metadata?.deprecated === true ? "deprecated" : "active",
    enabled: true,
    time: { released },
    limit,
    capabilities: {
      tools: Boolean(model.metadata?.capabilities?.tools),
      input: normalizeModalities(model.architecture?.input_modalities),
      output: normalizeModalities(model.architecture?.output_modalities),
    },
    cost: mapCost(model),
    variants,
    ...(settings ? { settings } : {}),
    ...(speed ? { experimental: { speed } } : {}),
  }
}

export function mapNeuralwattCatalog(
  models: readonly NeuralwattModel[],
  options: MapperOptions,
  providerID: Provider.ID = Provider.ID.make("neuralwatt"),
): Model.Info[] {
  const eligible = models.filter((model) => isEligibleChatModel(model, options))
  const eligibleIds = new Set(eligible.map((model) => model.id))

  return eligible.map((model) => mapNeuralwattModel(model, options, providerID, eligibleIds))
}

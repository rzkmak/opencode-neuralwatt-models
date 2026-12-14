import { Integration, type Model, type Plugin, Provider } from "@opencode/plugin"
import type { ResolvedPluginOptions } from "./types.ts"

export type ProviderEditor = Parameters<Parameters<Plugin.Context["provider"]["transform"]>[0]>[0]

export type TransformOptions = Pick<ResolvedPluginOptions, "providerBaseUrl" | "overrideLocal">

export function applyNeuralwattProviderTransform(
  editor: ProviderEditor,
  discoveredModels: readonly Model.Info[],
  options: TransformOptions,
): void {
  if (discoveredModels.length === 0) {
    return
  }

  const providerID = Provider.ID.make("neuralwatt")
  const existing = editor.get(providerID)

  if (!existing) {
    editor.add({
      info: {
        ...Provider.Info.empty(providerID),
        name: "Neuralwatt",
        activation: "auto",
        integrationID: Integration.ID.make("neuralwatt"),
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: options.providerBaseUrl },
      },
      models: discoveredModels,
    })
    return
  }

  const merged = new Map<string, Model.Info>(existing.models)

  for (const model of discoveredModels) {
    if (!options.overrideLocal && merged.has(model.id)) {
      continue
    }
    merged.set(model.id, model)
  }

  editor.models.set(providerID, Array.from(merged.values()))
}

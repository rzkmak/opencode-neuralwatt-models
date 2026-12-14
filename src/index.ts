import { type Model, Plugin, Provider } from "@opencode/plugin"
import { resolveNeuralwattAuth } from "./auth.ts"
import { CatalogCache } from "./cache.ts"
import { fetchNeuralwattModels } from "./client.ts"
import { parseOptions } from "./config.ts"
import { mapNeuralwattCatalog } from "./mapper.ts"
import { CatalogSyncEngine } from "./sync.ts"
import { applyNeuralwattProviderTransform } from "./transform.ts"
import type { Logger } from "./types.ts"

export const PLUGIN_ID = "neuralwatt.models"

export interface NeuralwattPluginDeps {
  readonly fetchImpl?: typeof fetch
  readonly env?: Record<string, string | undefined>
  readonly now?: () => number
  readonly logger?: Logger
}

function createDefaultLogger(): Logger {
  return {
    info(message, meta) {
      if (meta) {
        console.info(`[${PLUGIN_ID}] ${message}`, meta)
      } else {
        console.info(`[${PLUGIN_ID}] ${message}`)
      }
    },
    warn(message, meta) {
      if (meta) {
        console.warn(`[${PLUGIN_ID}] ${message}`, meta)
      } else {
        console.warn(`[${PLUGIN_ID}] ${message}`)
      }
    },
    debug(message, meta) {
      if (meta) {
        console.debug(`[${PLUGIN_ID}] ${message}`, meta)
      } else {
        console.debug(`[${PLUGIN_ID}] ${message}`)
      }
    },
  }
}

async function readProviderConfigApiKey(ctx: Plugin.Context): Promise<string | undefined> {
  try {
    const provider = await ctx.provider.get({ providerID: "neuralwatt" })
    const apiKey = (provider as { settings?: { apiKey?: unknown } } | undefined)?.settings?.apiKey
    return typeof apiKey === "string" && apiKey.trim().length > 0 ? apiKey : undefined
  } catch {
    return undefined
  }
}

export function createNeuralwattPlugin(deps: NeuralwattPluginDeps = {}): Plugin.Plugin {
  return Plugin.define({
    id: PLUGIN_ID,
    async setup(ctx) {
      const logger = deps.logger ?? createDefaultLogger()
      const now = deps.now ?? (() => Date.now())
      const options = parseOptions(ctx.options, logger)
      const shutdownController = new AbortController()
      const providerID = Provider.ID.make("neuralwatt")
      const state: { models: Model.Info[] } = { models: [] }

      const cache = new CatalogCache(ctx.storage, logger, now)
      const syncEngine = new CatalogSyncEngine({
        options,
        cache,
        resolveAuth: async () =>
          resolveNeuralwattAuth(ctx.integration, {
            env: deps.env,
            providerApiKey: await readProviderConfigApiKey(ctx),
            logger,
          }),
        fetchModels: (input) =>
          fetchNeuralwattModels({
            ...input,
            ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
          }),
        onSnapshotUpdated: async (snapshot) => {
          if (shutdownController.signal.aborted) return
          state.models = mapNeuralwattCatalog(snapshot.models, options, providerID)
          try {
            await ctx.provider.reload()
          } catch (error) {
            if (!shutdownController.signal.aborted) {
              logger.warn("Failed to reload OpenCode provider registry after NeuralWatt sync", {
                reason: error instanceof Error ? error.message : String(error),
              })
            }
          }
        },
        logger,
        now,
      })

      try {
        const initial = await syncEngine.initialize(shutdownController.signal)
        state.models = mapNeuralwattCatalog(initial.models, options, providerID)
      } catch (error) {
        logger.warn("NeuralWatt catalog startup initialization failed; proceeding fail-open", {
          reason: error instanceof Error ? error.message : String(error),
        })
      }

      await ctx.provider.transform((editor) => {
        applyNeuralwattProviderTransform(editor, state.models, options)
      })

      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({
            types: [
              "credential.updated",
              "credential.switched",
              "integration.updated",
              "models-dev.refreshed",
            ],
            signal: shutdownController.signal,
          })) {
            if (shutdownController.signal.aborted) break

            if (event.type === "credential.updated" || event.type === "credential.switched") {
              if (event.data.integrationID !== "neuralwatt") continue
              await syncEngine.refresh({ force: true })
              continue
            }

            if (event.type === "integration.updated") {
              await syncEngine.refresh({ force: false })
              continue
            }

            if (event.type === "models-dev.refreshed") {
              await ctx.provider.reload()
            }
          }
        } catch (error) {
          if (!shutdownController.signal.aborted) {
            logger.warn("NeuralWatt event subscription terminated unexpectedly", {
              reason: error instanceof Error ? error.message : String(error),
            })
          }
        }
      })()

      let timer: ReturnType<typeof setInterval> | undefined
      if (options.refreshIntervalSeconds > 0) {
        timer = setInterval(() => {
          void syncEngine.refresh({ force: true })
        }, options.refreshIntervalSeconds * 1000)
        timer.unref?.()
      }

      return () => {
        if (timer) {
          clearInterval(timer)
          timer = undefined
        }
        shutdownController.abort()
      }
    },
  })
}

export default createNeuralwattPlugin()

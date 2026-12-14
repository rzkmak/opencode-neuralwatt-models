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
    const apiKey = provider?.data?.settings?.apiKey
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

      let lastFallbackLogState: string | undefined
      let loggedFallbackInCall = false
      const authLogger: Logger = {
        info(message, meta) {
          loggedFallbackInCall = true
          const stateKey = `info:${String(meta?.source ?? "")}:${String(meta?.accountKey ?? "")}`
          if (stateKey === lastFallbackLogState) return
          lastFallbackLogState = stateKey
          logger.info?.(message, meta)
        },
        warn(message, meta) {
          if (meta?.source === "public") {
            loggedFallbackInCall = true
            const stateKey = "warn:public"
            if (stateKey === lastFallbackLogState) return
            lastFallbackLogState = stateKey
          }
          logger.warn(message, meta)
        },
        debug(message, meta) {
          logger.debug?.(message, meta)
        },
      }

      const cache = new CatalogCache(ctx.storage, logger, now)
      const syncEngine = new CatalogSyncEngine({
        options,
        cache,
        resolveAuth: async () => {
          loggedFallbackInCall = false
          const auth = await resolveNeuralwattAuth(ctx.integration, {
            env: deps.env,
            providerApiKey: await readProviderConfigApiKey(ctx),
            logger: authLogger,
          })
          // Reset fallback log deduplication once an integration connection is active
          if (!loggedFallbackInCall && auth.scope === "authenticated") {
            lastFallbackLogState = undefined
          }
          return auth
        },
        fetchModels: (input) =>
          fetchNeuralwattModels({
            ...input,
            ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
          }),
        onSnapshotUpdated: async (snapshot) => {
          if (shutdownController.signal.aborted) return
          try {
            state.models = mapNeuralwattCatalog(snapshot.models, options, providerID)
            await ctx.provider.reload()
          } catch (error) {
            if (!shutdownController.signal.aborted) {
              logger.warn("Failed to update OpenCode provider registry after NeuralWatt sync", {
                reason: error instanceof Error ? error.message : String(error),
              })
            }
          }
        },
        logger,
        now,
      })

      let needsBackgroundRevalidate = false
      try {
        const initial = await syncEngine.initialize(shutdownController.signal, {
          deferBackgroundRefresh: true,
        })
        state.models = mapNeuralwattCatalog(initial.models, options, providerID)
        needsBackgroundRevalidate =
          initial.source === "cache-stale" && options.staleWhileRevalidate
      } catch (error) {
        logger.warn("NeuralWatt catalog startup initialization failed; proceeding fail-open", {
          reason: error instanceof Error ? error.message : String(error),
        })
      }

      await ctx.provider.transform((editor) => {
        applyNeuralwattProviderTransform(editor, state.models, options)
      })

      if (needsBackgroundRevalidate && !shutdownController.signal.aborted) {
        void syncEngine.refresh({ force: true }).catch((error) => {
          if (!shutdownController.signal.aborted) {
            logger.warn("Background NeuralWatt catalog revalidation failed", {
              reason: error instanceof Error ? error.message : String(error),
            })
          }
        })
      }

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
          void syncEngine.refresh({ force: true }).catch((error) => {
            if (!shutdownController.signal.aborted) {
              logger.warn("Periodic NeuralWatt catalog refresh failed", {
                reason: error instanceof Error ? error.message : String(error),
              })
            }
          })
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

import { createHash } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import type { Logger } from "./types.ts"

export interface ResolvedAuth {
  readonly token?: string
  readonly accountKey: string
  readonly scope: "public" | "authenticated"
}

export type IntegrationConnectionProvider = Pick<Plugin.Context["integration"], "connection">

export interface ResolveAuthOptions {
  readonly env?: Record<string, string | undefined>
  /** Optional `providers.neuralwatt.settings.apiKey` from opencode.json(c). */
  readonly providerApiKey?: string
  readonly logger?: Logger
}

function sha256Prefix(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16)
}

function trimNonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export async function resolveNeuralwattAuth(
  integration: IntegrationConnectionProvider,
  options: ResolveAuthOptions = {},
): Promise<ResolvedAuth> {
  const env = options.env ?? process.env

  // 1. Active credential already linked/inserted in OpenCode's neuralwatt integration
  try {
    const connection = await integration.connection.active("neuralwatt")
    if (connection) {
      const credential = await integration.connection.resolve(connection)
      let token: string | undefined

      if (credential?.type === "key") {
        token = trimNonEmpty(credential.key)
      } else if (credential?.type === "oauth") {
        token = trimNonEmpty(credential.access)
      }

      if (!token && connection.type === "env") {
        token = trimNonEmpty(env[connection.name])
      }

      if (token) {
        const accountKey =
          connection.type === "credential"
            ? `cred:${connection.id}`
            : `env:${sha256Prefix(token)}`
        return {
          token,
          accountKey,
          scope: "authenticated",
        }
      }
    }
  } catch (error) {
    // Fail open to config/env/public fallback if OpenCode's connection lookup errors
    const reason = error instanceof Error ? error.message : String(error)
    options.logger?.warn(
      "Failed to resolve OpenCode neuralwatt integration credential; falling back to config/env/public",
      { reason },
    )
  }

  // 2. Fallback to providers.neuralwatt.settings.apiKey (if configured in opencode.json(c))
  const configToken = trimNonEmpty(options.providerApiKey)
  if (configToken) {
    const accountKey = `cfg:${sha256Prefix(configToken)}`
    options.logger?.info?.(
      "No active neuralwatt integration credential; falling back to providers.neuralwatt.settings.apiKey",
      { source: "provider-config", accountKey },
    )
    return {
      token: configToken,
      accountKey,
      scope: "authenticated",
    }
  }

  // 3. Fallback to NEURALWATT_API_KEY environment variable
  const envToken = trimNonEmpty(env.NEURALWATT_API_KEY)
  if (envToken) {
    const accountKey = `env:${sha256Prefix(envToken)}`
    options.logger?.info?.(
      "No active neuralwatt integration or provider config key; falling back to NEURALWATT_API_KEY",
      { source: "env", accountKey },
    )
    return {
      token: envToken,
      accountKey,
      scope: "authenticated",
    }
  }

  // 4. Unauthenticated public catalog fallback
  options.logger?.warn(
    "No neuralwatt credential found; falling back to unauthenticated public catalog (gated Preview models will not be unlocked)",
    { source: "public", accountKey: "public" },
  )
  return {
    accountKey: "public",
    scope: "public",
  }
}

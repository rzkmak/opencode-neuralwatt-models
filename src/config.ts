import type { Logger, ResolvedPluginOptions } from "./types.ts"

const DEFAULT_BASE_URL = "https://api.neuralwatt.com/v1/models"

export function deriveProviderBaseUrl(modelsUrl: string): string {
  const parsed = new URL(modelsUrl)
  let pathname = parsed.pathname.replace(/\/+$/, "")
  if (pathname.endsWith("/models")) {
    pathname = pathname.slice(0, -"/models".length)
  }
  pathname = pathname.replace(/\/+$/, "")
  return `${parsed.origin}${pathname}`
}

export const DEFAULT_OPTIONS: ResolvedPluginOptions = Object.freeze({
  baseUrl: DEFAULT_BASE_URL,
  providerBaseUrl: deriveProviderBaseUrl(DEFAULT_BASE_URL),
  cacheTtlSeconds: 3600,
  refreshIntervalSeconds: 3600,
  timeoutMs: 3000,
  staleWhileRevalidate: true,
  includeFlex: true,
  includeSpeed: true,
  includeDeprecated: false,
  groupSpeedTiers: false,
  defaultMaxOutputTokens: 65536,
  overrideLocal: false,
})

function parseHttpUrl(value: unknown, fallback: string, key: string, logger?: Logger): string {
  if (value === undefined) return fallback
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (trimmed.length > 0) {
      try {
        const parsed = new URL(trimmed)
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          return parsed.toString()
        }
      } catch {
        // fall through to warning
      }
    }
  }
  logger?.warn(`Invalid option "${key}", falling back to default`, {
    option: key,
    fallback,
  })
  return fallback
}

function parseNonNegativeNumber(value: unknown, fallback: number, key: string, logger?: Logger): number {
  if (value === undefined) return fallback
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return value
  }
  logger?.warn(`Invalid option "${key}", falling back to default`, {
    option: key,
    fallback,
  })
  return fallback
}

function parseMinInteger(
  value: unknown,
  min: number,
  fallback: number,
  key: string,
  logger?: Logger,
): number {
  if (value === undefined) return fallback
  if (typeof value === "number" && Number.isInteger(value) && value >= min) {
    return value
  }
  logger?.warn(`Invalid option "${key}", falling back to default`, {
    option: key,
    fallback,
  })
  return fallback
}

function parseBoolean(value: unknown, fallback: boolean, key: string, logger?: Logger): boolean {
  if (value === undefined) return fallback
  if (typeof value === "boolean") {
    return value
  }
  logger?.warn(`Invalid option "${key}", falling back to default`, {
    option: key,
    fallback,
  })
  return fallback
}

export function parseOptions(
  raw: Record<string, unknown> | undefined,
  logger?: Logger,
): ResolvedPluginOptions {
  const input: Record<string, unknown> =
    raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw : {}

  const baseUrl = parseHttpUrl(input.baseUrl, DEFAULT_OPTIONS.baseUrl, "baseUrl", logger)

  return {
    baseUrl,
    providerBaseUrl: deriveProviderBaseUrl(baseUrl),
    cacheTtlSeconds: parseNonNegativeNumber(
      input.cacheTtlSeconds,
      DEFAULT_OPTIONS.cacheTtlSeconds,
      "cacheTtlSeconds",
      logger,
    ),
    refreshIntervalSeconds: parseNonNegativeNumber(
      input.refreshIntervalSeconds,
      DEFAULT_OPTIONS.refreshIntervalSeconds,
      "refreshIntervalSeconds",
      logger,
    ),
    timeoutMs: parseMinInteger(input.timeoutMs, 100, DEFAULT_OPTIONS.timeoutMs, "timeoutMs", logger),
    staleWhileRevalidate: parseBoolean(
      input.staleWhileRevalidate,
      DEFAULT_OPTIONS.staleWhileRevalidate,
      "staleWhileRevalidate",
      logger,
    ),
    includeFlex: parseBoolean(input.includeFlex, DEFAULT_OPTIONS.includeFlex, "includeFlex", logger),
    includeSpeed: parseBoolean(
      input.includeSpeed,
      DEFAULT_OPTIONS.includeSpeed,
      "includeSpeed",
      logger,
    ),
    includeDeprecated: parseBoolean(
      input.includeDeprecated,
      DEFAULT_OPTIONS.includeDeprecated,
      "includeDeprecated",
      logger,
    ),
    groupSpeedTiers: parseBoolean(
      input.groupSpeedTiers,
      DEFAULT_OPTIONS.groupSpeedTiers,
      "groupSpeedTiers",
      logger,
    ),
    defaultMaxOutputTokens: parseMinInteger(
      input.defaultMaxOutputTokens,
      1,
      DEFAULT_OPTIONS.defaultMaxOutputTokens,
      "defaultMaxOutputTokens",
      logger,
    ),
    overrideLocal: parseBoolean(
      input.overrideLocal,
      DEFAULT_OPTIONS.overrideLocal,
      "overrideLocal",
      logger,
    ),
  }
}

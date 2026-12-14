export interface NeuralwattPricing {
  readonly input_per_million?: number | null
  readonly output_per_million?: number | null
  readonly cached_input_per_million?: number | null
  readonly cached_output_per_million?: number | null
  readonly currency?: string | null
  readonly pricing_tbd?: boolean | null
  readonly cached_input_is_default?: boolean | null
  readonly service_tier?: string | null
  readonly flex_discount_multiplier?: number | null
}

export interface NeuralwattCapabilities {
  readonly task?: string | null
  readonly tools?: boolean | null
  readonly native_tools?: boolean | null
  readonly flex?: boolean | null
  readonly json_mode?: boolean | null
  readonly vision?: boolean | null
  readonly audio_input?: boolean | null
  readonly reasoning?: boolean | null
  readonly reasoning_effort?: boolean | null
  readonly streaming?: boolean | null
  readonly system_role?: boolean | null
  readonly developer_role?: boolean | null
  readonly hosted_tools?: boolean | null
}

export interface NeuralwattReasoning {
  readonly mandatory?: boolean | null
  readonly default_enabled?: boolean | null
  readonly supported_efforts?: readonly string[] | null
  readonly default_effort?: string | null
  readonly accepted_efforts?: readonly string[] | null
  readonly effort_aliases?: Readonly<Record<string, string>> | null
}

export interface NeuralwattLimits {
  readonly max_context_length?: number | null
  readonly max_output_tokens?: number | null
  readonly max_prompt_tokens?: number | null
  readonly reserved_output_tokens?: number | null
  readonly backend_context_limit?: number | null
  readonly advertised_context_margin?: number | null
  readonly max_images?: number | null
  readonly max_images_total?: number | null
  readonly max_audio_seconds?: number | null
  readonly max_audio_clips?: number | null
  readonly max_audio_bytes?: number | null
}

export interface NeuralwattModelMetadata {
  readonly display_name?: string | null
  readonly description?: string | null
  readonly provider?: string | null
  readonly model_id?: string | null
  readonly huggingface_id?: string | null
  readonly priority_tier?: "standard" | "flex" | "speed" | (string & {}) | null
  readonly deprecated?: boolean | null
  readonly deprecated_message?: string | null
  readonly pricing?: NeuralwattPricing | null
  readonly capabilities?: NeuralwattCapabilities | null
  readonly reasoning?: NeuralwattReasoning | null
  readonly limits?: NeuralwattLimits | null
}

export interface NeuralwattArchitecture {
  readonly modality?: string | null
  readonly input_modalities?: readonly string[] | null
  readonly output_modalities?: readonly string[] | null
}

export interface NeuralwattModel {
  readonly id: string
  readonly object: "model" | (string & {})
  readonly created?: number
  readonly owned_by?: string
  readonly max_model_len?: number | null
  readonly metadata?: NeuralwattModelMetadata | null
  readonly architecture?: NeuralwattArchitecture | null
}

export interface NeuralwattModelsResponse {
  readonly object: "list" | (string & {})
  readonly scope?: "public" | "authenticated" | (string & {})
  readonly data: readonly NeuralwattModel[]
}

export interface ResolvedPluginOptions {
  readonly baseUrl: string
  readonly providerBaseUrl: string
  readonly cacheTtlSeconds: number
  readonly refreshIntervalSeconds: number
  readonly timeoutMs: number
  readonly staleWhileRevalidate: boolean
  readonly includeFlex: boolean
  readonly includeSpeed: boolean
  readonly includeDeprecated: boolean
  readonly groupSpeedTiers: boolean
  readonly defaultMaxOutputTokens: number
  readonly overrideLocal: boolean
}

export interface CachedCatalogEntry {
  readonly schemaVersion: 1
  readonly fetchedAt: number
  readonly scope: "public" | "authenticated"
  readonly etag?: string
  readonly data: readonly NeuralwattModel[]
}

export interface Logger {
  info?(message: string, meta?: Record<string, unknown>): void
  warn(message: string, meta?: Record<string, unknown>): void
  debug?(message: string, meta?: Record<string, unknown>): void
}

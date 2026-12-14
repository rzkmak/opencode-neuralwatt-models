import type { NeuralwattModel, NeuralwattModelsResponse } from "./types.ts"

export type FetchErrorReason =
  | "timeout"
  | "aborted"
  | "auth"
  | "http"
  | "network"
  | "invalid_payload"

export type FetchModelsResult =
  | {
      readonly status: "ok"
      readonly models: readonly NeuralwattModel[]
      readonly scope: "public" | "authenticated"
      readonly etag?: string
    }
  | {
      readonly status: "not_modified"
      readonly etag?: string
    }
  | {
      readonly status: "error"
      readonly reason: FetchErrorReason
      readonly httpStatus?: number
      readonly message: string
    }

export interface FetchModelsInput {
  readonly baseUrl: string
  readonly token?: string
  readonly etag?: string
  readonly timeoutMs: number
  readonly signal?: AbortSignal
  readonly fetchImpl?: typeof fetch
}

function sanitizeMessage(raw: string, token?: string): string {
  if (!token) return raw
  return raw.replaceAll(token, "[REDACTED]")
}

export async function fetchNeuralwattModels(input: FetchModelsInput): Promise<FetchModelsResult> {
  if (input.signal?.aborted) {
    return {
      status: "error",
      reason: "aborted",
      message: "NeuralWatt models request aborted",
    }
  }

  const fetchImpl = input.fetchImpl ?? globalThis.fetch
  const headers: Record<string, string> = {
    Accept: "application/json",
  }

  if (input.token) {
    headers.Authorization = `Bearer ${input.token}`
  }

  if (input.etag) {
    headers["If-None-Match"] = input.etag
  }

  const timeoutSignal = AbortSignal.timeout(input.timeoutMs)
  const combinedSignal = input.signal
    ? AbortSignal.any([timeoutSignal, input.signal])
    : timeoutSignal

  let response: Response
  try {
    response = await fetchImpl(input.baseUrl, {
      method: "GET",
      headers,
      signal: combinedSignal,
    })
  } catch (error) {
    if (input.signal?.aborted) {
      return {
        status: "error",
        reason: "aborted",
        message: "NeuralWatt models request aborted",
      }
    }
    if (
      timeoutSignal.aborted ||
      (error instanceof DOMException && error.name === "TimeoutError") ||
      (error instanceof Error && error.name === "TimeoutError")
    ) {
      return {
        status: "error",
        reason: "timeout",
        message: `NeuralWatt models request timed out after ${input.timeoutMs}ms`,
      }
    }
    const detail = error instanceof Error ? error.message : String(error)
    return {
      status: "error",
      reason: "network",
      message: sanitizeMessage(`NeuralWatt models network error: ${detail}`, input.token),
    }
  }

  const responseEtag = response.headers.get("etag") ?? undefined

  if (response.status === 304) {
    return {
      status: "not_modified",
      ...(responseEtag ?? input.etag ? { etag: responseEtag ?? input.etag } : {}),
    }
  }

  if (response.status === 401 || response.status === 403) {
    return {
      status: "error",
      reason: "auth",
      httpStatus: response.status,
      message: `NeuralWatt authentication failed (HTTP ${response.status}). Check your neuralwatt API key.`,
    }
  }

  if (!response.ok) {
    return {
      status: "error",
      reason: "http",
      httpStatus: response.status,
      message: `NeuralWatt models request failed with HTTP ${response.status}`,
    }
  }

  let parsed: unknown
  try {
    parsed = await response.json()
  } catch (error) {
    if (input.signal?.aborted) {
      return {
        status: "error",
        reason: "aborted",
        message: "NeuralWatt models request aborted",
      }
    }
    if (
      timeoutSignal.aborted ||
      (error instanceof DOMException && error.name === "TimeoutError") ||
      (error instanceof Error && error.name === "TimeoutError")
    ) {
      return {
        status: "error",
        reason: "timeout",
        message: `NeuralWatt models request timed out after ${input.timeoutMs}ms`,
      }
    }
    return {
      status: "error",
      reason: "invalid_payload",
      httpStatus: response.status,
      message: "NeuralWatt models response was not valid JSON",
    }
  }

  if (
    parsed === null ||
    typeof parsed !== "object" ||
    !Array.isArray((parsed as Partial<NeuralwattModelsResponse>).data)
  ) {
    return {
      status: "error",
      reason: "invalid_payload",
      httpStatus: response.status,
      message: "NeuralWatt models response is missing a data array",
    }
  }

  const body = parsed as NeuralwattModelsResponse
  const scope: "public" | "authenticated" =
    body.scope === "authenticated" || (body.scope == null && Boolean(input.token))
      ? "authenticated"
      : "public"

  return {
    status: "ok",
    models: body.data,
    scope,
    ...(responseEtag ? { etag: responseEtag } : {}),
  }
}

import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { fetchNeuralwattModels } from "../src/client.ts"

describe("fetchNeuralwattModels", () => {
  it("sends Bearer auth and Accept headers when token is provided, omits Authorization when absent", async () => {
    const seenHeaders: Array<Record<string, string>> = []
    const fetchImpl: typeof fetch = async (_url, init) => {
      seenHeaders.push((init?.headers ?? {}) as Record<string, string>)
      return new Response(
        JSON.stringify({ object: "list", scope: "authenticated", data: [{ id: "m1", object: "model" }] }),
        { status: 200, headers: { "content-type": "application/json", etag: '"v1"' } },
      )
    }

    const authed = await fetchNeuralwattModels({
      baseUrl: "https://api.neuralwatt.com/v1/models",
      token: "nw-secret-xyz",
      timeoutMs: 1000,
      fetchImpl,
    })

    assert.equal(authed.status, "ok")
    assert.equal(authed.scope, "authenticated")
    assert.equal(authed.etag, '"v1"')
    assert.equal(authed.models.length, 1)
    assert.equal(seenHeaders[0]?.Authorization, "Bearer nw-secret-xyz")
    assert.equal(seenHeaders[0]?.Accept, "application/json")

    await fetchNeuralwattModels({
      baseUrl: "https://api.neuralwatt.com/v1/models",
      timeoutMs: 1000,
      fetchImpl,
    })
    assert.equal(seenHeaders[1]?.Authorization, undefined)
  })

  it("sends If-None-Match when etag is provided and handles 304 Not Modified", async () => {
    let sentIfNoneMatch: string | undefined
    const fetchImpl: typeof fetch = async (_url, init) => {
      sentIfNoneMatch = ((init?.headers ?? {}) as Record<string, string>)["If-None-Match"]
      return new Response(null, { status: 304, headers: { etag: '"v2"' } })
    }

    const res = await fetchNeuralwattModels({
      baseUrl: "https://api.neuralwatt.com/v1/models",
      etag: '"v1"',
      timeoutMs: 1000,
      fetchImpl,
    })

    assert.equal(sentIfNoneMatch, '"v1"')
    assert.deepEqual(res, { status: "not_modified", etag: '"v2"' })
  })

  it("aborts hanging requests within timeoutMs and returns reason: timeout", async () => {
    const fetchImpl: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new DOMException("Timed out", "TimeoutError"))
        })
      })

    const start = Date.now()
    const res = await fetchNeuralwattModels({
      baseUrl: "https://api.neuralwatt.com/v1/models",
      timeoutMs: 120,
      fetchImpl,
    })
    const elapsed = Date.now() - start

    assert.equal(res.status, "error")
    assert.equal(res.reason, "timeout")
    assert.ok(elapsed < 1000, `expected quick timeout, got ${elapsed}ms`)
  })

  it("distinguishes external AbortSignal cancellation as reason: aborted", async () => {
    const controller = new AbortController()
    controller.abort()

    const res = await fetchNeuralwattModels({
      baseUrl: "https://api.neuralwatt.com/v1/models",
      timeoutMs: 1000,
      signal: controller.signal,
      fetchImpl: async () => {
        throw new Error("should not be called")
      },
    })

    assert.equal(res.status, "error")
    assert.equal(res.reason, "aborted")
  })

  it("classifies 401/403 as reason: auth and never leaks the token in error messages", async () => {
    const secret = "nw-ultra-secret-token"
    const res = await fetchNeuralwattModels({
      baseUrl: "https://api.neuralwatt.com/v1/models",
      token: secret,
      timeoutMs: 1000,
      fetchImpl: async () => new Response("Unauthorized", { status: 401 }),
    })

    assert.equal(res.status, "error")
    assert.equal(res.reason, "auth")
    assert.equal(res.httpStatus, 401)
    assert.equal(res.message.includes(secret), false)
  })

  it("returns structured errors on 500, network failure, and invalid JSON without throwing", async () => {
    const secret = "nw-secret-net"
    const serverErr = await fetchNeuralwattModels({
      baseUrl: "https://api.neuralwatt.com/v1/models",
      timeoutMs: 1000,
      fetchImpl: async () => new Response("boom", { status: 503 }),
    })
    assert.equal(serverErr.status, "error")
    assert.equal(serverErr.reason, "http")
    assert.equal(serverErr.httpStatus, 503)

    const netErr = await fetchNeuralwattModels({
      baseUrl: "https://api.neuralwatt.com/v1/models",
      token: secret,
      timeoutMs: 1000,
      fetchImpl: async () => {
        throw new Error(`connect failed with ${secret}`)
      },
    })
    assert.equal(netErr.status, "error")
    assert.equal(netErr.reason, "network")
    assert.equal(netErr.message.includes(secret), false)

    const badJson = await fetchNeuralwattModels({
      baseUrl: "https://api.neuralwatt.com/v1/models",
      timeoutMs: 1000,
      fetchImpl: async () => new Response("not-json", { status: 200 }),
    })
    assert.equal(badJson.status, "error")
    assert.equal(badJson.reason, "invalid_payload")

    const missingData = await fetchNeuralwattModels({
      baseUrl: "https://api.neuralwatt.com/v1/models",
      timeoutMs: 1000,
      fetchImpl: async () => new Response(JSON.stringify({ object: "list" }), { status: 200 }),
    })
    assert.equal(missingData.status, "error")
    assert.equal(missingData.reason, "invalid_payload")
  })

  it("classifies body-read timeout and caller abort during response.json() accurately", async () => {
    const slowBodyTimeout = await fetchNeuralwattModels({
      baseUrl: "https://api.neuralwatt.com/v1/models",
      timeoutMs: 80,
      fetchImpl: async (_url, init) =>
        ({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: () =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => {
                reject(init.signal?.reason ?? new DOMException("Timed out", "TimeoutError"))
              })
            }),
        }) as unknown as Response,
    })
    assert.equal(slowBodyTimeout.status, "error")
    assert.equal(slowBodyTimeout.reason, "timeout")

    const controller = new AbortController()
    const slowBodyAbort = await fetchNeuralwattModels({
      baseUrl: "https://api.neuralwatt.com/v1/models",
      timeoutMs: 5000,
      signal: controller.signal,
      fetchImpl: async (_url, init) =>
        ({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: () =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => {
                reject(new DOMException("Aborted", "AbortError"))
              })
              controller.abort()
            }),
        }) as unknown as Response,
    })
    assert.equal(slowBodyAbort.status, "error")
    assert.equal(slowBodyAbort.reason, "aborted")
  })
})

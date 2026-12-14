import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Credential, Integration } from "@opencode/plugin"
import { type IntegrationConnectionProvider, resolveNeuralwattAuth } from "../src/auth.ts"
import type { Logger } from "../src/types.ts"

function createMockIntegration(opts: {
  active?: Parameters<IntegrationConnectionProvider["connection"]["resolve"]>[0]
  resolved?: Awaited<ReturnType<IntegrationConnectionProvider["connection"]["resolve"]>>
  throwOnActive?: boolean
}): IntegrationConnectionProvider {
  return {
    connection: {
      async active() {
        if (opts.throwOnActive) throw new Error("integration unavailable")
        return opts.active
      },
      async resolve() {
        return opts.resolved
      },
      async status() {},
    },
  }
}

describe("resolveNeuralwattAuth", () => {
  it("prefers active credential connection (key) over providerApiKey and NEURALWATT_API_KEY", async () => {
    const credId = Credential.ID.make("cred_nw_1")
    const integration = createMockIntegration({
      active: {
        type: "credential",
        id: credId,
        label: "Work",
        method: "key",
      },
      resolved: {
        type: "key",
        key: "  nw-secret-key-123  ",
      },
    })

    const result = await resolveNeuralwattAuth(integration, {
      providerApiKey: "config-fallback-key",
      env: { NEURALWATT_API_KEY: "env-fallback-key" },
    })

    assert.deepEqual(result, {
      token: "nw-secret-key-123",
      accountKey: "cred:cred_nw_1",
      scope: "authenticated",
    })
  })

  it("resolves oauth access token from active credential connection", async () => {
    const credId = Credential.ID.make("cred_oauth_1")
    const integration = createMockIntegration({
      active: {
        type: "credential",
        id: credId,
        label: "OAuth",
        method: "oauth",
      },
      resolved: {
        type: "oauth",
        methodID: Integration.MethodID.make("oauth"),
        access: "oauth-access-token",
        refresh: "oauth-refresh-token",
        expires: Date.now() + 60_000,
      },
    })

    const result = await resolveNeuralwattAuth(integration, { env: {} })
    assert.deepEqual(result, {
      token: "oauth-access-token",
      accountKey: "cred:cred_oauth_1",
      scope: "authenticated",
    })
  })

  it("resolves env connection via env map and hashes accountKey without leaking raw token", async () => {
    const integration = createMockIntegration({
      active: {
        type: "env",
        name: "CUSTOM_NW_KEY",
      },
      resolved: undefined,
    })

    const secret = "nw_live_super_secret_token_abc"
    const result = await resolveNeuralwattAuth(integration, {
      env: { CUSTOM_NW_KEY: secret },
    })

    assert.equal(result.token, secret)
    assert.equal(result.scope, "authenticated")
    assert.match(result.accountKey, /^env:[0-9a-f]{16}$/)
    assert.equal(result.accountKey.includes(secret), false)
  })

  it("falls back to providerApiKey before NEURALWATT_API_KEY, logs info, and hashes as cfg:<hex>", async () => {
    const integration = createMockIntegration({ active: undefined })
    const secret = "nw-config-api-key"
    const infos: Array<{ message: string; meta?: Record<string, unknown> }> = []
    const logger: Logger = {
      warn() {},
      info(message, meta) {
        infos.push({ message, meta })
      },
    }

    const result = await resolveNeuralwattAuth(integration, {
      providerApiKey: `  ${secret}  `,
      env: { NEURALWATT_API_KEY: "env-fallback-key" },
      logger,
    })

    assert.equal(result.token, secret)
    assert.equal(result.scope, "authenticated")
    assert.match(result.accountKey, /^cfg:[0-9a-f]{16}$/)
    assert.equal(result.accountKey.includes(secret), false)
    assert.equal(infos.length, 1)
    assert.equal(infos[0]?.meta?.source, "provider-config")
    assert.equal(JSON.stringify(infos).includes(secret), false)
  })

  it("falls back to NEURALWATT_API_KEY, logs info, and differentiates keys by hash", async () => {
    const integration = createMockIntegration({ active: undefined })
    const infos: Array<{ message: string; meta?: Record<string, unknown> }> = []
    const logger: Logger = {
      warn() {},
      info(message, meta) {
        infos.push({ message, meta })
      },
    }

    const resA = await resolveNeuralwattAuth(integration, {
      env: { NEURALWATT_API_KEY: "token-alpha" },
      logger,
    })
    const resB = await resolveNeuralwattAuth(integration, {
      env: { NEURALWATT_API_KEY: "token-beta" },
      logger,
    })

    assert.equal(resA.scope, "authenticated")
    assert.equal(resB.scope, "authenticated")
    assert.notEqual(resA.accountKey, resB.accountKey)
    assert.match(resA.accountKey, /^env:[0-9a-f]{16}$/)
    assert.equal(resA.accountKey.includes("token-alpha"), false)
    assert.equal(infos.length, 2)
    assert.equal(infos[0]?.meta?.source, "env")
    assert.equal(JSON.stringify(infos).includes("token-alpha"), false)
  })

  it("falls back to public scope and logs a warning when no credentials, config key, or env var exist", async () => {
    const integration = createMockIntegration({ active: undefined })
    const warnings: Array<{ message: string; meta?: Record<string, unknown> }> = []
    const logger: Logger = {
      warn(message, meta) {
        warnings.push({ message, meta })
      },
    }
    const result = await resolveNeuralwattAuth(integration, { env: {}, logger })

    assert.deepEqual(result, {
      accountKey: "public",
      scope: "public",
    })
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0]?.meta?.source, "public")
  })

  it("logs warnings and fails open to env/public when integration.connection.active throws", async () => {
    const integration = createMockIntegration({ throwOnActive: true })
    const warnings: Array<{ message: string; meta?: Record<string, unknown> }> = []
    const logger: Logger = {
      warn(message, meta) {
        warnings.push({ message, meta })
      },
    }

    const withEnv = await resolveNeuralwattAuth(integration, {
      env: { NEURALWATT_API_KEY: "env-key" },
      logger,
    })
    assert.equal(withEnv.token, "env-key")
    assert.equal(withEnv.scope, "authenticated")
    assert.equal(warnings.length, 1)
    assert.match(warnings[0]?.message ?? "", /Failed to resolve OpenCode neuralwatt integration credential/)

    const withoutEnv = await resolveNeuralwattAuth(integration, { env: {}, logger })
    assert.deepEqual(withoutEnv, { accountKey: "public", scope: "public" })
    // 1 warning from connection lookup error + 1 warning from unauthenticated public fallback
    assert.equal(warnings.length, 3)
  })
})

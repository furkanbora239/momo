import { describe, expect, it } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { NativeCatalogContext } from "./types"
import { createNativeCatalogAdapter } from "./adapter"
import { isAutomaticResearchExecutor } from "./research-discovery"
import { createNativeCatalogKnowledgeStore } from "./knowledge-store"
import { createNativeModelPolicyHealth } from "./model-policy-health"

const pool = { version: 1 as const, allowed: [], updatedAt: "test" }

function contextFixture(input: { providers: unknown[]; models: unknown[] }): NativeCatalogContext {
  const fixture = {
    provider: { list: async () => ({ location: { directory: "/fixture" }, data: input.providers }) },
    model: { list: async () => ({ location: { directory: "/fixture" }, data: input.models }) },
    integration: {
      connection: {
        active: async (integrationID: string) => integrationID === "connected" ? { type: "credential", id: "credential-1", label: "fixture key", method: "key" } : undefined,
        resolve: async () => ({ type: "key", key: "fixture-secret" }),
      },
    },
  }
  return fixture as unknown as NativeCatalogContext
}

function provider(id: string, extras: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, name: id, activation: "enabled", package: "@ai-sdk/openai-compatible", integrationID: "connected", settings: { baseURL: "https://provider.test/v1" }, ...extras }
}

function model(providerID: string, id: string, extras: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id, modelID: id, providerID, name: id, package: "@ai-sdk/openai-compatible",
    capabilities: { tools: true, input: ["text"], output: ["text"] }, variants: [], time: { released: 1 },
    cost: [{ input: 0.2, output: 1.1, cache: { read: 0, write: 0 } }], status: "active", enabled: true,
    limit: { context: 32000, output: 4096 }, ...extras,
  }
}

describe("native catalog adapter", () => {
  it("admits only independently verified anonymous Zen models without shared prices", async () => {
    const known = "mimo-v2.6-flash-free"
    const zero = [{ input: 0, output: 0 }]
    const sdk = "@opencode/ai/providers/openai-compatible"
    const exact = { cost: zero, package: sdk, canonical: `opencode/${known}` }
    const models = [model("opencode", known, exact), model("opencode", "unverified-free", exact)]
    const endpoint = { baseURL: "https://opencode.ai/inference/openai/v1" }
    const binding = { integrationID: "opencode", package: sdk, settings: endpoint }
    const providers = [provider("opencode", binding)]
    const adapter = createNativeCatalogAdapter({
      context: contextFixture({ providers, models }), readSharedCatalog: async () => undefined, readHealth: () => ({}),
      readToggles: () => ({ version: 1, disabled: [], updatedAt: "test" }),
    })
    expect((await adapter.refresh()).models).toMatchObject([{ id: known, anonymousAccess: true, inputPricePerMillion: 0, outputPricePerMillion: 0 }])
    for (const override of [
      { canonical: "anthropic" }, { integrationID: "unrelated" }, { package: "aisdk:@ai-sdk/openai-compatible" }, { settings: {} },
      { settings: { baseURL: "https://opencode.ai/zen/v1" } }, { settings: { ...endpoint, transport: "websocket" } },
      { settings: { ...endpoint, baseUrl: "https://custom.example.test" } }, { headers: { "x-proxy": "custom" } },
    ]) {
      providers[0] = provider("opencode", { ...binding, ...override })
      expect((await adapter.refresh()).models).toEqual([])
    }
    providers[0] = provider("opencode", binding)
    for (const override of [
      { canonical: `anthropic/${known}` }, { canonical: "opencode/unverified-free" }, { id: "alias" },
      { modelID: "unverified-free" }, { package: "aisdk:@ai-sdk/anthropic" }, { enabled: false }, { status: "deprecated" },
      { settings: { baseURL: "https://opencode.ai/zen/v1" } }, { settings: { transport: "websocket" } },
      { cost: [{ input: 0, output: 1 }] }, { cost: [] },
    ]) {
      models[0] = model("opencode", known, { ...exact, ...override })
      expect((await adapter.refresh()).models).toEqual([])
    }
  })

  it("rechecks each anonymous model after refresh even when another exact model keeps the provider connected", async () => {
    const names = ["mimo-v2.6-flash-free", "nemotron-3.5-lightning-free"]
    const sdk = "@opencode/ai/providers/openai-compatible"
    const settings = { baseURL: "https://opencode.ai/inference/openai/v1" }
    const providers = [provider("opencode", { integrationID: "opencode", package: sdk, settings })]
    const models = names.map(id => model("opencode", id, { package: sdk, cost: [{ input: 0, output: 0 }] }))
    const fixture = contextFixture({ providers, models })
    let latest = false
    const context: NativeCatalogContext = { ...fixture, model: { list: async () => {
      const response = await fixture.model.list()
      return { ...response, data: response.data.map((row, index) => latest && index === 0 ? { ...row, canonical: `other/${row.id}` } : row) }
    } } }
    const adapter = createNativeCatalogAdapter({ context, readSharedCatalog: async () => { latest = true; return undefined },
      readToggles: () => ({ version: 1, disabled: [], updatedAt: "test" }), readHealth: () => ({}) })
    const result = await adapter.refresh()
    expect(result.connectedProviders).toEqual(["opencode"])
    expect(result.models.map(row => row.id)).toEqual([names[1]!])
    expect(Object.keys(result.sources)).toEqual([`opencode/${names[1]}`])
  })

  it("keeps authenticated aliases and unknown rates independent of the anonymous binding", async () => {
    const providers = [provider("opencode")]
    const models = [model("opencode", "local-alias", { modelID: "other-model", canonical: "other/other-model", cost: [] })]
    const adapter = createNativeCatalogAdapter({ context: contextFixture({ providers, models }),
      readSharedCatalog: async () => undefined, fetchImpl: async () => new Response(null, { status: 404 }),
      readToggles: () => ({ version: 1, disabled: [], updatedAt: "test" }), readHealth: () => ({}) })
    const result = await adapter.refresh()
    expect(result.models.map(row => [row.id, row.anonymousAccess, row.priceSource])).toEqual([["local-alias", undefined, "unknown"]])
    expect(result.transportModelIDs["opencode/local-alias"]).toBe("other-model")
  })
  it("retains provider prices including known zero, and never treats a public rate as OAuth billing", async () => {
    const providers = [provider("openai", { package: "@ai-sdk/openai", settings: { baseURL: "https://api.openai.com/v1" } })]
    const models = [
      model("openai", "paid", { package: "@ai-sdk/openai" }),
      model("openai", "explicit-zero", { package: "@ai-sdk/openai", cost: [{ input: 0, output: 0 }] }),
      model("openai", "missing", { package: "@ai-sdk/openai", cost: [] }),
      model("openai", "unpublished", { package: "@ai-sdk/openai", cost: [] }),
    ]
    const fixture = contextFixture({ providers, models })
    const key = { type: "credential", id: "credential-1", label: "fixture", method: "key" } as const
    let oauth = false
    const adapter = createNativeCatalogAdapter({
      context: { ...fixture, integration: { ...fixture.integration, connection: { ...fixture.integration.connection,
        active: async () => oauth ? { ...key, method: "oauth" } : key,
      } } },
      readToggles: () => ({ version: 1, disabled: [], updatedAt: "test" }),
      readHealth: () => ({}),
      readPublishedModels: async () => new Map(["paid"].map(id => [`openai/${id}`, {
        source: "https://models.dev/api.json", inputPricePerMillion: 10, outputPricePerMillion: 20,
      }])),
      readPriceRegistry: async () => ({
        asOf: "2026-01-01", checkedAt: 0, revision: "a".repeat(40),
        rates: Object.fromEntries(["paid", "explicit-zero", "missing"].map(id => [`openai/${id}`, { inputPerMillion: 0, outputPerMillion: id === "missing" ? 0 : 5 }])),
      }),
      priceProvenance: model => model.id === "explicit-zero" ? "provider" : model.id === "paid" ? "opencode.model.list" : "unknown",
    })
    const byID = async () => new Map((await adapter.refresh()).models.map(row => [row.id, row]))
    const metered = await byID()
    expect(metered.get("paid")).toMatchObject({ inputPricePerMillion: 10, outputPricePerMillion: 20, priceSource: "models.dev" })
    expect(metered.get("explicit-zero")).toMatchObject({ inputPricePerMillion: 0, outputPricePerMillion: 0 })
    expect(metered.get("explicit-zero")?.referencePrice?.outputPerMillion).toBe(5)
    expect(metered.get("missing")).toMatchObject({ priceSource: "unknown", referencePrice: { kind: "public-api-reference", inputPerMillion: 0, outputPerMillion: 0 } })
    expect(metered.get("missing")?.inputPricePerMillion).toBeUndefined()
    expect(isAutomaticResearchExecutor(metered.get("missing")!)).toBe(false)
    expect(metered.get("unpublished")?.referencePrice).toBeUndefined()
    oauth = true
    const subscription = await byID()
    for (const row of subscription.values()) {
      expect(row.priceSource).toBe("unknown")
      expect(row.inputPricePerMillion).toBeUndefined()
      expect(row.outputPricePerMillion).toBeUndefined()
    }
    expect(subscription.get("paid")?.published?.inputPricePerMillion).toBeUndefined()
    expect(subscription.get("paid")?.referencePrice?.outputPerMillion).toBe(5)
  })
  for (const status of [404, 405]) it(`recovers persisted unsupported discovery health (${status}) without ignoring other failures`, async () => {
    let reason = `live model endpoint returned HTTP ${status}`
    let statusCode = status
    const adapter = createNativeCatalogAdapter({
      context: contextFixture({ providers: [provider("opencode-go")], models: [model("opencode-go", "glm-5")] }),
      now: () => 1000,
      readHealth: () => ({ "opencode-go": { reason, statusCode, unavailableUntil: 120000 } }),
      readToggles: () => ({ version: 1, disabled: [], updatedAt: "test" }),
      fetchImpl: async () => new Response(null, { status }),
    })
    expect((await adapter.refresh()).models.map(item => item.id)).toEqual(["glm-5"])
    reason = "inference endpoint unavailable"
    expect((await adapter.refresh()).models).toEqual([])
    reason = `live model endpoint returned HTTP ${status}`
    statusCode = 429
    expect((await adapter.refresh()).models).toEqual([])
    reason = "live model endpoint returned HTTP 401"
    statusCode = 401
    expect((await adapter.refresh()).models).toEqual([])
  })

  for (const status of [404, 405]) it(`retains registered models when discovery is unsupported (${status})`, async () => {
    const marked: string[] = []
    const adapter = createNativeCatalogAdapter({
      context: contextFixture({ providers: [provider("opencode-go")], models: [model("opencode-go", "glm-5")] }),
      readHealth: () => ({}), readToggles: () => ({ version: 1, disabled: [], updatedAt: "test" }),
      markProviderUnavailable: id => { marked.push(id) },
      onError: () => undefined,
      fetchImpl: async () => new Response("unsupported", { status }),
    })
    expect((await adapter.refresh()).models.map(item => item.id)).toEqual(["glm-5"])
    expect(marked).toEqual([])
  })

  it("caches sequential remote discovery while rechecking local controls and credential changes", async () => {
    let time = 1_000, calls = 0, secret = "first"
    let disabled: string[] = []
    const fixture = contextFixture({ providers: [provider("live")], models: [model("live", "x")] })
    const context = { ...fixture, integration: { ...fixture.integration, connection: { ...fixture.integration.connection,
      resolve: async () => ({ type: "key" as const, key: secret }),
    } } }
    const adapter = createNativeCatalogAdapter({
      context, now: () => time, readHealth: () => ({}),
      readToggles: () => ({ version: 1, disabled, updatedAt: "test" }),
      fetchImpl: async () => { calls++; return Response.json({ data: [{ id: "x" }] }) },
    })
    await adapter.refresh()
    await adapter.catalog.listAvailable()
    expect(calls).toBe(1)
    disabled = ["live"]
    expect(await adapter.catalog.listAvailable()).toEqual([])
    disabled = []
    secret = "second"
    expect((await adapter.catalog.listAvailable()).length).toBe(1)
    expect(calls).toBe(2)
    time += 30_000
    await adapter.refresh()
    expect(calls).toBe(3)
  })

  it("rechecks model enablement, health and pool while remote discovery is cached", async () => {
    let calls = 0, blocked = false
    let allowed = pool.allowed as { providerID: string; modelID: string }[]
    const models = [model("live", "x"), model("live", "y")]
    const adapter = createNativeCatalogAdapter({
      context: contextFixture({ providers: [provider("live")], models }),
      now: () => 1000,
      readPool: () => ({ ...pool, allowed }),
      readToggles: () => ({ version: 1, disabled: [], updatedAt: "test" }),
      readHealth: () => blocked ? { live: { reason: "quota", unavailableUntil: 5000 } } : {},
      fetchImpl: async () => { calls++; return Response.json({ data: [{ id: "x" }, { id: "y" }] }) },
    })
    expect((await adapter.catalog.listAvailable()).length).toBe(2)
    models[0]!.enabled = false
    expect((await adapter.catalog.listAvailable()).map(item => item.id)).toEqual(["y"])
    allowed = [{ providerID: "live", modelID: "x" }]
    expect(await adapter.pool.isAllowed({ providerID: "live", id: "y" })).toBe(false)
    blocked = true
    expect(await adapter.catalog.listAvailable()).toEqual([])
    expect(calls).toBe(1)
  })

  it("uses shared knowledge for an exact transport identity and retains usable local overrides", async () => {
    let local = undefined as { model: { providerID: string; id: string }; known: boolean; summary: string; source: string } | undefined
    const ref = { providerID: "new-provider", id: "my-worker" }
    const adapter = createNativeCatalogAdapter({
      context: contextFixture({ providers: [provider(ref.providerID, { settings: {} })], models: [model(ref.providerID, ref.id, { modelID: "mimo-v2.6-flash-free" })] }),
      readPool: () => pool, readToggles: () => ({ version: 1, disabled: [], updatedAt: "test" }), readHealth: () => ({}),
      readKnowledge: () => local,
    })
    await adapter.refresh()
    expect(await adapter.knowledge.get(ref)).toMatchObject({ known: true, model: ref })
    local = { model: ref, known: true, summary: "operator evidence", source: "https://local.test/model" }
    expect(await adapter.knowledge.get(ref)).toEqual(local)
    local = { ...local, source: "" }
    expect((await adapter.knowledge.get(ref)).source).toContain("huggingface.co")
    expect(adapter.snapshot().models[0].inputPricePerMillion).toBeUndefined()
  })

  it("rechecks provider toggles after a shared live refresh completes", async () => {
    let disabled: string[] = []
    let release: (() => void) | undefined
    let started: (() => void) | undefined
    const ready = new Promise<void>((resolve) => { started = resolve })
    const blocked = new Promise<void>((resolve) => { release = resolve })
    const adapter = createNativeCatalogAdapter({
      context: contextFixture({ providers: [provider("live")], models: [model("live", "x")] }),
      readPool: () => pool,
      readToggles: () => ({ version: 1, disabled, updatedAt: "test" }),
      readHealth: () => ({}),
      fetchImpl: async () => { started?.(); await blocked; return new Response(JSON.stringify({ data: [{ id: "x" }] })) },
    })
    const original = adapter.refresh()
    await ready
    disabled = ["live"]
    const joined = adapter.catalog.listAvailable()
    release?.()
    const [snapshot, models] = await Promise.all([original, joined])
    expect(snapshot.models).toEqual([])
    expect(models).toEqual([])
    expect(snapshot.connectedProviders).toEqual([])
    expect(snapshot.sources).toEqual({})
    expect(snapshot.unavailableProviders.live.reason).toBe("disabled by provider toggle")
  })

  it("uses actual V2 provider/model records and resolved integration credentials for live reconciliation", async () => {
    const adapter = createNativeCatalogAdapter({
      context: contextFixture({
        providers: [provider("live"), provider("offline", { integrationID: "missing" })],
        models: [model("live", "native-alias", { modelID: "transport-name" }), model("offline", "hidden")],
      }),
      readPool: () => pool,
      readToggles: () => ({ version: 1, disabled: [], updatedAt: "test" }),
      readHealth: () => ({}),
      fetchImpl: async (input, init) => {
        expect(String(input)).toBe("https://provider.test/v1/models")
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-secret")
        return new Response(JSON.stringify({ data: [{ id: "transport-name", context_length: 64000 }, { id: "live-only" }] }), { status: 200 })
      },
    })

    await adapter.refresh()
    const models = await adapter.catalog.listAvailable()
    expect(models.map((item) => `${item.providerID}/${item.id}`)).toEqual(["live/native-alias"])
    expect(models[0]).toMatchObject({ priceSource: "unknown", priceCurrency: "unknown", contextLength: 64000, toolCall: true, inputModalities: ["text"], outputModalities: ["text"] })
    expect(adapter.snapshot().sources["live/native-alias"]).toEqual(["opencode.provider.list", "opencode.model.list", "provider.GET /models"])
    expect(adapter.snapshot().transportModelIDs["live/native-alias"]).toBe("transport-name")
    expect(adapter.snapshot().unregisteredLiveModels.live).toEqual(["live-only"])
    expect(await adapter.knowledge.get({ providerID: "live", id: "native-alias" })).toEqual({ model: { providerID: "live", id: "native-alias" }, known: false })
    expect(adapter.snapshot().unavailableProviders.offline).toEqual({ reason: "no active OpenCode integration connection" })
  })

  it("evicts inactive and health-blocked providers, preserves unknown prices, and gates consultation pool", async () => {
    const adapter = createNativeCatalogAdapter({
      context: contextFixture({
        providers: [provider("disabled", { activation: "disabled" }), provider("limited", { settings: {} }), provider("ok", { settings: {} })],
        models: [model("disabled", "x"), model("limited", "y"), model("ok", "z", { cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }], capabilities: { tools: false, input: ["text"], output: ["text"] } })],
      }),
      readPool: () => ({ ...pool, allowed: [{ providerID: "ok", modelID: "z" }] }),
      readToggles: () => ({ version: 1, disabled: [], updatedAt: "test" }),
      readHealth: () => ({ limited: { reason: "quota_exceeded", unavailableUntil: 9_999_999_999_999 } }),
      advisorModels: [{ providerID: "ok", id: "z" }],
    })
    await adapter.refresh()
    expect((await adapter.catalog.listAvailable()).map((item) => item.providerID)).toEqual(["ok"])
    expect((await adapter.catalog.listAvailable())[0]?.inputPricePerMillion).toBeUndefined()
    expect((await adapter.catalog.listAvailable())[0]?.priceSource).toBe("unknown")
    expect((await adapter.catalog.listAvailable())[0]?.toolCall).toBe(false)
    expect(adapter.snapshot().unavailableProviders).toEqual({
      disabled: { reason: "disabled in OpenCode provider settings" },
      limited: { reason: "quota_exceeded", until: 9_999_999_999_999 },
    })
    expect(await adapter.pool.isAllowed({ providerID: "ok", id: "z" })).toBe(true)
    expect(await adapter.pool.isAllowed({ providerID: "ok", id: "other" })).toBe(false)
    expect(await adapter.pool.isConsultationAllowed?.({ providerID: "ok", id: "z" })).toBe(true)
    adapter.setAdvisorModels([])
    expect(await adapter.pool.isConsultationAllowed?.({ providerID: "ok", id: "z" })).toBe(false)
  })

  it("preserves a free price only when the provider supplies verified price provenance", async () => {
    const adapter = createNativeCatalogAdapter({
      context: contextFixture({ providers: [provider("free", { settings: {} })], models: [model("free", "zero", {
        cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
      })] }),
      readPool: () => pool,
      readToggles: () => ({ version: 1, disabled: [], updatedAt: "test" }),
      readHealth: () => ({}),
      priceProvenance: () => "configuration",
    })
    await adapter.refresh()
    expect(await adapter.catalog.listAvailable()).toMatchObject([{ inputPricePerMillion: 0, outputPricePerMillion: 0, priceSource: "configuration" }])
  })

  it("uses an identity-matched published price claim for zero-cost SDK rows while leaving unpriced zero rows unknown", async () => {
    const root = mkdtempSync(join(tmpdir(), "momo-native-price-source-"))
    try {
      const knowledgeStore = createNativeCatalogKnowledgeStore(join(root, "catalog-knowledge.json"))
      const source = "https://provider.example/pricing/free-model"
      knowledgeStore.upsert({
        providerID: "free", id: "verified-zero", sources: [source],
        price: { currency: "USD", inputPerMillion: 0, outputPerMillion: 0, source },
        researchedAt: "2026-10-12T00:00:00.000Z",
      })
      const adapter = createNativeCatalogAdapter({
        homeDirectory: root,
        knowledgeStore,
        context: contextFixture({
          providers: [provider("free", { settings: {} })],
          models: [
            model("free", "verified-zero", { cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }] }),
            model("free", "unknown-zero", { cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }] }),
            model("free", "priced", { cost: [{ input: 0.1, output: 0.3, cache: { read: 0, write: 0 } }] }),
          ],
        }),
        readPool: () => pool,
        readToggles: () => ({ version: 1, disabled: [], updatedAt: "test" }),
        readHealth: () => ({}),
      })

      await adapter.refresh()
      expect(await adapter.catalog.listAvailable()).toEqual([
        expect.objectContaining({ id: "verified-zero", inputPricePerMillion: 0, outputPricePerMillion: 0, priceCurrency: "USD", priceSource: "provider", priceOrigin: source }),
        expect.objectContaining({ id: "unknown-zero", priceSource: "unknown", priceCurrency: "unknown" }),
        expect.objectContaining({ id: "priced", inputPricePerMillion: 0.1, outputPricePerMillion: 0.3, priceSource: "opencode.model.list", priceCurrency: "USD" }),
      ])
      expect(await adapter.knowledgeStore.readPrice({ providerID: "free", id: "unknown-zero" })).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("does not mark source-less knowledge as verified", async () => {
    const adapter = createNativeCatalogAdapter({
      context: contextFixture({ providers: [provider("local", { package: "native/local", settings: {} })], models: [model("local", "model")] }),
      readPool: () => pool,
      readToggles: () => ({ version: 1, disabled: [], updatedAt: "test" }),
      readHealth: () => ({}),
      readKnowledge: (modelRef) => ({ model: modelRef, known: true, summary: "assistant-originated unverified statement", source: "   " }),
    })

    expect(await adapter.knowledge.get({ providerID: "local", id: "model" })).toMatchObject({ known: false })
  })

  it("keeps native health and knowledge writes under the injected home root", async () => {
    const home = mkdtempSync(join(tmpdir(), "momo-native-catalog-home-"))
    try {
      const errors: string[] = []
      const adapter = createNativeCatalogAdapter({
        homeDirectory: home,
        context: contextFixture({ providers: [provider("bad")], models: [model("bad", "model")] }),
        fetchImpl: async () => new Response("unavailable", { status: 503 }),
        onError: (message) => errors.push(message),
      })
      await adapter.refresh()
      const healthPath = join(home, ".omo", "native-cache", "provider-health.json")
      expect(existsSync(healthPath)).toBe(true)
      expect(JSON.parse(readFileSync(healthPath, "utf8"))).toHaveProperty("bad")
      expect(errors.some((message) => message.includes("provider bad"))).toBe(true)

      adapter.knowledgeStore.upsert({
        providerID: "bad", id: "model", sources: ["https://provider.example/model"], researchedAt: "2026-10-12T00:00:00.000Z",
      })
      expect(await adapter.knowledge.get({ providerID: "bad", id: "model" })).toMatchObject({ known: true })
      expect(existsSync(join(home, ".omo", "native", "catalog-knowledge.json"))).toBe(true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

it("reports paused maintenance and model-only policy availability until its original expiry", async () => {
  const root = mkdtempSync(join(tmpdir(), "catalog-policy-"))
  let time = 1000
  try {
    const health = createNativeModelPolicyHealth(join(root, "policy.json"), { now: () => time, ttlMs: 100 })
    const rejected = { providerID: "live", id: "blocked" }
    await health.observe(rejected, { message: "Model trains on request data. Privacy settings prohibit it.", taskID: "task", sessionID: "native", failureID: "native-message" })
    const adapter = createNativeCatalogAdapter({
      context: contextFixture({ providers: [provider("live", { settings: {} })], models: [model("live", "blocked"), model("live", "healthy")] }),
      homeDirectory: root, now: () => time, modelPolicyHealth: health,
      readMaintenance: async () => [{ model: rejected, context: { decisionId: "selected", rootSessionID: "root", parentSessionID: "root", parentRole: "orchestrator" }, status: "paused", reason: "executor_unbound", updatedAt: 1 }],
      readPool: () => pool, readToggles: () => ({ version: 1, disabled: [], updatedAt: "test" }), readHealth: () => ({}),
    })
    await adapter.refresh()
    expect(adapter.snapshot().models.map(m => [m.id, m.available])).toEqual([["blocked", false], ["healthy", true]])
    expect(adapter.snapshot().connectedProviders).toEqual(["live"])
    expect(adapter.snapshot().maintenance).toMatchObject({ paused: 1, running: 0, pauseReasons: ["executor_unbound"] })
    time = 1101
    await adapter.refresh()
    expect(adapter.snapshot().models.every(m => m.available)).toBe(true)
    expect(adapter.snapshot().unavailableModels).toEqual({})
  } finally { rmSync(root, { recursive: true, force: true }) }
})

describe("published free model admission", () => {
  it("admits only source-verified public rows without integration credentials or a live authenticated discovery request", async () => {
    const adapter = createNativeCatalogAdapter({
      context: contextFixture({
        providers: [provider("opencode", { integrationID: "missing", settings: { baseURL: "https://opencode.ai/zen/v1" } })],
        models: [model("opencode", "free"), model("opencode", "paid"), model("opencode", "unknown")],
      }),
      readPool: () => pool,
      readToggles: () => ({ version: 1, disabled: [], updatedAt: "test" }),
      readHealth: () => ({}),
      readPublishedModels: async () => new Map([
        ["opencode/free", { source: "https://models.dev/api.json", description: "Coding model", inputPricePerMillion: 0, outputPricePerMillion: 0 }],
        ["opencode/paid", { source: "https://models.dev/api.json", inputPricePerMillion: 1, outputPricePerMillion: 2 }],
      ]),
      fetchImpl: async () => { throw new Error("public discovery must not resolve or send expired credentials") },
    })
    const snapshot = await adapter.refresh()
    expect(snapshot.connectedProviders).toEqual(["opencode"])
    expect(snapshot.models).toHaveLength(1)
    expect(snapshot.models[0]).toMatchObject({ id: "free", inputPricePerMillion: 0, outputPricePerMillion: 0, priceOrigin: "https://models.dev/api.json", published: { description: "Coding model" } })
    expect(isAutomaticResearchExecutor(snapshot.models[0]!)).toBe(true)
  })

  it("keeps public free models disabled when their provider toggle is off", async () => {
    const adapter = createNativeCatalogAdapter({
      context: contextFixture({ providers: [provider("opencode", { integrationID: "missing", settings: {} })], models: [model("opencode", "free")] }),
      readPool: () => pool,
      readToggles: () => ({ version: 1, disabled: ["opencode"], updatedAt: "test" }),
      readHealth: () => ({}),
      readPublishedModels: async () => new Map([["opencode/free", { source: "https://models.dev/api.json", inputPricePerMillion: 0, outputPricePerMillion: 0 }]]),
    })
    expect((await adapter.refresh()).models).toEqual([])
  })
})

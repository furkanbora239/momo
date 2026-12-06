import { afterEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { SessionInfo } from "@opencode/client"
import { createProviderHealthStore } from "../shared/provider-health"
import { resolveNativeCatalogHealthDirectory } from "../native-catalog"
import { createNativeCatalogAdapter } from "../native-catalog"
import { createNativeControlStores } from "../native-catalog/native-control-stores"
import type { NativeCatalogContext } from "../native-catalog/types"
import type { NativeJevRequest } from "../native-routing/types"
import { createJobClassificationBatch } from "../native-catalog/job-classification-codec"
import { createJobClassDefinitions } from "../native-catalog/job-class-definitions"
import { jobClassificationInput } from "../native-catalog/job-classification-input"
import { createNativeModelAdmission } from "./model-admission"

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "momo-provider-admission-")); roots.push(home)
  const providers = ["manager", "worker"].map((id) => ({ id, name: id, activation: "enabled", package: "fixture", settings: { apiKey: "local-only" } }))
  const model = { providerID: "worker", id: "model" }
  let onList: (() => Promise<void> | void) | undefined
  const context = {
    provider: { list: async () => { await onList?.(); return { data: providers } } },
    model: { list: async () => ({ data: [{ ...model, modelID: "model", name: "Model", enabled: true, status: "active", package: "fixture", settings: {}, capabilities: { tools: true, input: ["text"], output: ["text"] }, variants: [], time: { released: 0 }, cost: [], limit: { context: 32000, output: 4096 } }] }) },
    integration: { connection: { active: async () => undefined } },
  } as unknown as NativeCatalogContext
  const controls = createNativeControlStores(home)
  const catalog = createNativeCatalogAdapter({ context, homeDirectory: home, advisorModels: [model] })
  const admission = createNativeModelAdmission({ context, homeDirectory: home, catalog, managerProviderID: "manager", reject: (message) => { throw new Error(message) } })
  const request: NativeJevRequest = {
    decisionId: "decision", input: { prompt: "work", rootSessionID: "root", parentSessionID: "root", parentRole: "orchestrator", kind: "task" },
    allowedRoles: ["worker"], candidates: [{ role: "worker", model, facts: { ...model, available: true }, knowledge: { model, known: false } }],
    knowledge: [], outcomes: [], instructions: "route",
  }
  const session = (child: boolean): SessionInfo => ({ id: child ? "child" : "root", ...(child ? { parentID: "root" } : {}), projectID: "project", agent: "momo-worker", model, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: 0, updated: 0 }, location: { directory: "/fixture" } })
  return { home, providers, controls, catalog, admission, request, session, setOnList: (callback: () => Promise<void> | void) => { onList = callback } }
}

describe("native model admission", () => {
  for (const statusCode of [404, 405]) it(`executes registered children with obsolete discovery health (${statusCode})`, async () => {
    const h = fixture()
    const health = createProviderHealthStore(() => resolveNativeCatalogHealthDirectory(h.home))
    health.markProviderUnavailable("worker", { reason: `live model endpoint returned HTTP ${statusCode}`, statusCode })
    await h.admission.beforeModelRequest(h.session(true))
    expect(health.readProviderHealth().worker?.statusCode).toBe(statusCode)
    health.markProviderUnavailable("worker", { reason: "inference endpoint unavailable", statusCode })
    await expect(h.admission.beforeModelRequest(h.session(true))).rejects.toThrow("no longer available")
    health.markProviderUnavailable("worker", { reason: `live model endpoint returned HTTP ${statusCode}`, statusCode: 429 })
    await expect(h.admission.beforeModelRequest(h.session(true))).rejects.toThrow("no longer available")
  })

  it("rejects a toggled-off manager even when its configured credential remains present", async () => {
    const h = fixture()
    h.controls.writeProviderToggles({ version: 1, disabled: ["manager"], updatedAt: "test" })
    await expect(h.admission.assertManagerProvider()).rejects.toThrow("disabled by provider toggle")
  })

  it("rejects native provider deactivation independently of local toggle state", async () => {
    const h = fixture(); h.providers[0].activation = "disabled"
    await expect(h.admission.assertManagerProvider()).rejects.toThrow("disabled in OpenCode")
  })

  it("allows the manager outside the worker pool and rejects stale worker candidates", async () => {
    const h = fixture()
    h.controls.writePool({ version: 1, allowed: [{ providerID: "worker", modelID: "model" }], updatedAt: "test" })
    await h.admission.beforeRoutingRequest(h.request)
    h.controls.writeProviderToggles({ version: 1, disabled: ["worker"], updatedAt: "test" })
    await expect(h.admission.beforeRoutingRequest(h.request)).rejects.toThrow("eligibility changed")
  })

  it("rechecks child pool at execution while preserving the selected root model", async () => {
    const h = fixture()
    await h.admission.beforeModelRequest(h.session(true))
    h.controls.writePool({ version: 1, allowed: [{ providerID: "other", modelID: "other" }], updatedAt: "test" })
    await expect(h.admission.beforeModelRequest(h.session(true))).rejects.toThrow("allowed pool")
    await h.admission.beforeModelRequest(h.session(false))
  })

  it("rechecks revoked advisor binding at execution", async () => {
    const h = fixture(); const session = { ...h.session(true), agent: "momo-advisor" }
    await h.admission.beforeModelRequest(session)
    h.catalog.setAdvisorModels([])
    await expect(h.admission.beforeModelRequest(session)).rejects.toThrow("allowed pool")
  })

  it("rechecks advisor revocation during the last native manager lookup", async () => {
    const h = fixture(); let calls = 0
    h.setOnList(() => { if (++calls === 5) h.catalog.setAdvisorModels([]) })
    const candidate = { ...h.request.candidates[0], role: "advisor" as const }
    await expect(h.admission.beforeRoutingRequest({ ...h.request, candidates: [candidate] })).rejects.toThrow("eligibility changed")
  })

  it("rechecks native activation after catalog admission and before generation", async () => {
    const h = fixture(); let calls = 0
    h.setOnList(() => { if (++calls === 5) h.providers[1].activation = "disabled" })
    await expect(h.admission.beforeModelRequest(h.session(true))).rejects.toThrow("provider is no longer available")
  })

  it("keeps the visible snapshot current when shared refresh callers finish at different times", async () => {
    const h = fixture(); let calls = 0; let release: (() => void) | undefined
    const blocked = new Promise<void>((resolve) => { release = resolve })
    h.setOnList(async () => { if (++calls === 3) await blocked })
    const first = h.catalog.refresh(); const second = h.catalog.refresh()
    try {
      expect((await first).models).toHaveLength(1)
      h.controls.writeProviderToggles({ version: 1, disabled: ["worker"], updatedAt: "test" })
      release?.()
      expect((await second).models).toEqual([])
      expect(h.catalog.snapshot().models).toEqual([])
    } finally { release?.(); await second }
  })
})


describe("classification admission", () => {
  async function classifiedFixture() {
    const h = fixture()
    const model = (await h.catalog.catalog.listAvailable())[0]
    const batch = createJobClassificationBatch(createJobClassDefinitions(), [jobClassificationInput(model, h.catalog.knowledge.get(model))])
    return { ...h, batch }
  }
  it("admits a separate manager while rejecting a disabled classifier batch provider", async () => {
    const h = await classifiedFixture()
    await h.admission.beforeClassificationRequest(h.batch)
    h.controls.writeProviderToggles({ version: 1, disabled: ["worker"], updatedAt: "test" })
    await expect(h.admission.beforeClassificationRequest(h.batch)).rejects.toThrow("eligibility changed")
  })
  it("rejects a disabled manager for classification before transport", async () => {
    const h = await classifiedFixture()
    h.providers[0].activation = "disabled"
    await expect(h.admission.beforeClassificationRequest(h.batch)).rejects.toThrow("unavailable")
  })
  it("checks the concrete hard pool after the last native manager lookup", async () => {
    const h = await classifiedFixture(); let calls = 0
    h.setOnList(() => { if (++calls === 5) h.controls.writePool({ version: 1, allowed: [{ providerID: "other", modelID: "other" }], updatedAt: "test" }) })
    await expect(h.admission.beforeClassificationRequest(h.batch)).rejects.toThrow("eligibility changed")
  })
  it("changes the maintenance revision when the pool, toggles or native snapshot change", async () => {
    const h = await classifiedFixture(), first = h.admission.revision()
    h.controls.writePool({ version: 1, allowed: [{ providerID: "other", modelID: "other" }], updatedAt: "test" })
    const second = h.admission.revision(); expect(second).not.toBe(first)
    h.controls.writeProviderToggles({ version: 1, disabled: ["worker"], updatedAt: "test" })
    const third = h.admission.revision(); expect(third).not.toBe(second)
    await h.catalog.refresh(); expect(h.admission.revision()).not.toBe(third)
  })
})

it("anonymous free manager admission ignores missing credentials but respects provider toggles", async () => {
  const h = fixture()
  h.providers[0].id = "opencode"
  Object.assign(h.providers[0], { integrationID: "zen" })
  const admission = createNativeModelAdmission({ context: {
    provider: { list: async () => ({ data: h.providers }) },
    integration: { connection: { active: async () => undefined } },
  } as unknown as NativeCatalogContext, homeDirectory: h.home, catalog: h.catalog, managerProviderID: "opencode", managerPublicModelID: "jev-1.13-free", reject: message => { throw new Error(message) } })
  expect((await admission.assertManagerProvider()).providers.map(provider => provider.id)).toContain("opencode")
  h.controls.writeProviderToggles({ version: 1, disabled: ["opencode"], updatedAt: "test" })
  await expect(admission.assertManagerProvider()).rejects.toThrow("disabled by provider toggle")
})

it("never borrows authorization from a different anonymous model at the final request boundary", async () => {
  const h = fixture()
  const packageName = "@opencode/ai/providers/openai-compatible"
  const settings = { baseURL: "https://opencode.ai/inference/openai/v1" }
  const worker = { providerID: "opencode", id: "mimo-v2.6-flash-free" }
  const sibling = { ...worker, id: "nemotron-3.5-lightning-free" }
  let modelLists = 0, mismatchAt = 3
  const context = {
    provider: { list: async () => ({ data: [...h.providers.slice(0, 1),
      { id: "opencode", activation: "enabled", integrationID: "opencode", package: packageName, settings }] }) },
    model: { list: async () => {
      modelLists++
      return { data: [worker, sibling].map((model, index) => ({ ...model, modelID: model.id, name: model.id,
        canonical: index === 0 && modelLists >= mismatchAt ? "other/model" : undefined, enabled: true, status: "active",
        capabilities: { tools: true, input: ["text"], output: ["text"] }, variants: [], time: { released: 0 },
        cost: [{ input: 0, output: 0 }], limit: { context: 32000, output: 4096 } })) }
    } },
    integration: { connection: { active: async () => undefined } },
  } as unknown as NativeCatalogContext
  const catalog = createNativeCatalogAdapter({ context, homeDirectory: h.home, readSharedCatalog: async () => undefined })
  const admit = (managerProviderID: string) => createNativeModelAdmission({ context, homeDirectory: h.home, catalog, managerProviderID,
    reject: message => { throw new Error(message) } })
  const admission = admit("manager")
  const request = { ...h.request, candidates: [{ ...h.request.candidates[0]!, model: worker, facts: { ...worker, available: true }, knowledge: { model: worker, known: false } }] }
  await expect(admission.beforeRoutingRequest(request)).rejects.toThrow("eligibility changed")
  expect(catalog.snapshot().models.map(model => model.id)).toContain(worker.id)
  modelLists = 0
  await expect(admission.beforeModelRequest({ ...h.session(true), model: worker })).rejects.toThrow("provider is no longer available")
  mismatchAt = Infinity
  await admission.beforeRoutingRequest(request)
  await admission.beforeModelRequest({ ...h.session(true), model: worker })
  await expect(admit("opencode").assertManagerProvider()).rejects.toThrow("requires an active OpenCode integration connection")
  h.controls.writePool({ version: 1, allowed: [{ providerID: sibling.providerID, modelID: sibling.id }], updatedAt: "test" })
  await expect(admission.beforeModelRequest({ ...h.session(true), model: worker })).rejects.toThrow("allowed pool")
})

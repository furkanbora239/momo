import { expect, test } from "bun:test"
import type { ModelInfo, ProviderInfo, SessionInfo } from "@opencode/client"
import { chmod, mkdir, mkdtemp, rename, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createNativeCatalogAdapter, type NativeCatalogContext } from "../native-catalog"
import type { NativeSharedCatalogReading } from "../native-catalog/shared-snapshot"
import { nativeRuntimeBinding } from "../native-catalog/runtime-transport"
import { createNativeTaskEngine } from "../native-task/engine"
import { createFileNativeTaskRepository } from "../native-task/file-repository"
import { FakeNativeTaskRuntime, MemoryNativeTaskRepository } from "../native-task/testing"
import { createNativeSessionRuntime } from "../native-runtime/session-runtime"
import { createNativeTaskTransportAdmission } from "../native-runtime/model-admission"
import type { NativeV2Client } from "../native-runtime/v2-service-client"
import { NativeAssessedTransportError, transportChanged, transportUnavailable } from "./assessed-transport"
import { createNativeJevBackend } from "./jev-adapter"
import type { JevQuestionSet } from "@oh-my-opencode/decision-core"
import { wireChoice, wireRows } from "./jev-test-wire"
import { createJsonlNativeRouterStore } from "./jsonl-store"
import { parseNativeLedgerRecord } from "./ledger-validation"
import { createNativeRouter } from "./router"
import type { NativeDecisionRecord, NativeLedgerRecord, NativeRole, NativeRouteInput } from "./types"

const alias = { providerID: "openai", id: "worker-alias" }
const request = { decisionId: "stable-decision", kind: "task", parentRole: "orchestrator", rootSessionID: "root",
  parentSessionID: "root", prompt: "Check the fixture", topology: "direct" } satisfies NativeRouteInput
const provider = { id: "openai", canonical: "openai", name: "Fixture", activation: "enabled", package: "@ai-sdk/openai",
  settings: { baseURL: "https://api.openai.com/v1", apiKey: "never-persist-fixture-key" } } satisfies ProviderInfo
const model = { ...alias, name: "Fixture alias", modelID: "release-1", canonical: "openai/release-1", enabled: true, status: "active",
  capabilities: { tools: true, input: ["text"], output: ["text"] }, variants: [], time: { released: 1 },
  cost: [{ input: 1, output: 2 }], limit: { context: 1000 } } satisfies ModelInfo
const spare = { ...model, id: "backup", modelID: "release-2", canonical: "openai/release-2" }

function fixture(ledgerPath?: string, listOwnedRoles?: () => Promise<ReadonlySet<NativeRole>>) {
  const stages: string[] = []
  const records: NativeLedgerRecord[] = []
  let current: ModelInfo = model
  let currentProvider: ProviderInfo = provider
  let afterModelList: (() => void) | undefined
  let allowed = true
  let revision = "a".repeat(64)
  let changeAt: ((stage: string) => void) | undefined
  const ledger = ledgerPath === undefined ? undefined : createJsonlNativeRouterStore(ledgerPath)
  const catalog = createNativeCatalogAdapter({
    context: {
      provider: { list: async () => { afterModelList?.(); return { data: [currentProvider] } } },
      model: { list: async () => ({ data: [current, spare] }) },
      integration: { connection: { active: async () => undefined } },
    } as unknown as NativeCatalogContext,
    readPool: () => ({ version: 1, allowed: [], updatedAt: "fixture" }),
    readToggles: () => ({ version: 1, disabled: [], updatedAt: "fixture" }),
    readHealth: () => ({}),
    readSharedCatalog: async (): Promise<NativeSharedCatalogReading> => {
      const asOf = "2026-12-06T00:00:00Z"
      return { snapshot: { asOf, producerRevision: "a".repeat(40), aliasTableSHA256: "b".repeat(64),
        sources: new Map(), runs: new Map(), offers: new Map([["openai/release-1", {
          providerID: "openai", modelID: "release-1", releaseID: null, sourceID: "models.dev", inputUSDPerMillion: null, outputUSDPerMillion: null,
        }]]) },
        manifest: { schemaVersion: 1, bytes: 1, sha256: revision, path: `snapshots/${revision}.json`, asOf },
        source: "https://fixture.test/snapshot", stale: false, checkedAt: 1 }
    },
    fetchImpl: (() => { throw new Error("Unexpected live discovery") }) as typeof fetch,
  })
  const deps = {
    ...catalog, listOwnedRoles, pool: { isAllowed: (ref: { id: string }) => allowed || ref.id !== alias.id },
    config: { disableCatalogResearch: true },
    store: { load: async () => ledger ? ledger.load() : [...records], append: async (record: NativeLedgerRecord) => {
      await ledger?.append(record)
      records.push(structuredClone(record))
    },
      exportLines: async () => records.map(row => JSON.stringify(row)) },
    jev: createNativeJevBackend({ session: "fixture", getApiKey: () => "never-persist-jev-token", maxAttempts: 1,
      async postJson(_url, _headers, body) {
        const { questions } = body as { questions: JevQuestionSet }
        const stage = Object.keys(questions)[0]!
        stages.push(stage)
        changeAt?.(stage)
        const choice = stage === "candidate" ? wireRows(questions).find(([, row]) => row.model.id === alias.id)![0] : stage === "role" ? "worker" : stage === "topology" ? "direct" : stage === "effort" ? "quick" : "adequate"
        return { status: 200, body: { answers: { [stage]: wireChoice(questions, stage, choice, 0.95) },
          usage: { input_tokens: 100, output_tokens: 1 } } }
      },
    }),
  }
  return { router: createNativeRouter(deps), restart: () => createNativeRouter(deps), catalog, stages, records,
    latest: () => records.filter((record): record is NativeDecisionRecord => record.type === "decision").at(-1)!,
    onProviderRead: (callback: () => void) => { afterModelList = callback },
    onStage: (change: (stage: string) => void) => { changeAt = change },
    changeModel: (patch: Partial<ModelInfo>) => { current = { ...current, ...patch } },
    changeProvider: (patch: Partial<ProviderInfo>) => { currentProvider = { ...currentProvider, ...patch } },
    revoke: () => { allowed = false }, refreshPublicRevision: () => { revision = "c".repeat(64) },
  }
}

const freshWorkers = expect.arrayContaining([
  expect.objectContaining({ role: "worker", model: alias }),
  expect.objectContaining({ role: "worker", model: { providerID: "openai", id: "backup" } }),
])

test("stable exact transport survives unrelated public refresh and durable reload", async () => {
  const f = fixture()
  f.onStage(stage => { if (stage === "modelAdequacy") f.refreshPublicRevision() })
  expect(await f.router.route(request)).toMatchObject({ kind: "selected", model: alias })
  const record = f.latest()
  expect(record.request.candidates[0]?.facts.sharedCatalog?.revision).toBe("a".repeat(64))
  expect(record.candidateSnapshots.at(-1)?.candidates[0]?.facts.sharedCatalog?.revision).toBe("c".repeat(64))
  expect(record.assessedTransport).toMatch(/^v1:[a-f0-9]{64}$/)
  expect(parseNativeLedgerRecord(record)).toEqual(record)
  f.changeProvider({ settings: { baseUrl: "https://API.OPENAI.COM:443/v1" } })
  expect(await f.restart().revalidateSelected(request.decisionId, "root")).toMatchObject({ kind: "selected", model: alias })
  await f.router.assertExecutionTransport(request.decisionId, "root", alias)
  await f.router.recordDispatch(request.decisionId, { model: alias, role: "worker", taskId: "task", sessionId: "session" }, "root")
  expect(f.latest().selected?.sessionId).toBe("session")
  expect(f.stages).toEqual(["role", "candidate", "modelAdequacy"])
  const serialized = JSON.stringify({ records: f.records, snapshot: f.catalog.snapshot() })
  expect(serialized).not.toContain("never-persist-")
  expect(serialized).not.toContain("api.openai.com")
  expect(JSON.stringify(f.catalog.snapshot())).not.toContain(record.assessedTransport!)
})

test.each([
  ["before assessment", "candidate", { modelID: "release-3" }, ["candidate"]],
  ["during assessment: model transport", "modelAdequacy", { modelID: "release-3" }, ["candidate", "modelAdequacy"]],
  ["during assessment: model canonical", "modelAdequacy", { canonical: "openai/release-3" }, ["candidate", "modelAdequacy"]],
  ["during assessment: model SDK", "modelAdequacy", { package: "@ai-sdk/anthropic" }, ["candidate", "modelAdequacy"]],
  ["during assessment: model endpoint", "modelAdequacy", { settings: { baseURL: "https://api.openai.com/v2" } }, ["candidate", "modelAdequacy"]],
] as const)("%s rejects old evidence for an otherwise eligible alias", async (_title, when, patch, stages) => {
  const f = fixture()
  f.onStage(stage => { if (stage === when) f.changeModel(patch) })
  expect(await f.router.route(request)).toMatchObject({ kind: "awaiting_selection", reason: transportChanged,
    candidates: freshWorkers })
  expect(f.latest().selected).toBeUndefined()
  expect(f.latest().jevUsage?.inputTokens).toBe((stages.length + 1) * 100)
  expect(f.stages).toEqual(["role", ...stages])
  expect(await f.router.select(request.decisionId, alias, "worker", "root")).toMatchObject({ kind: "selected", model: alias })
  expect(f.latest().selected?.by).toBe("caller")
  expect(f.stages).toEqual(["role", ...stages])
})

test("revoked admission stays ineligible, even with an exact transport", async () => {
  const f = fixture()
  f.onStage(stage => { if (stage === "modelAdequacy") f.revoke() })
  const routed = await f.router.route(request)
  expect(routed).toMatchObject({ kind: "awaiting_selection", reason: "jev returned an ineligible candidate" })
  if (routed.kind !== "awaiting_selection") throw new Error("Missing caller choices")
  expect(new Set(routed.candidates.map(candidate => candidate.model.id))).toEqual(new Set(["backup"]))
})

test("the native effort survives ledger reload and cannot be stripped or rebound", async () => {
  const f = fixture()
  f.changeProvider({ package: "@opencode/ai/providers/openai" })
  f.changeModel({ variants: [{ id: "quick", settings: { reasoningEffort: "high" } }, { id: "deep", settings: { reasoningEffort: "low" } }] })
  const selected = await f.router.route(request)
  const model = { ...alias, variant: "quick" }
  expect(selected).toMatchObject({ kind: "selected", model })
  expect(f.stages).toEqual(["role", "candidate", "effort", "modelAdequacy"])
  const evidence = f.latest().jevAnswer?.source as { httpAttempts: { requestBody: { state: string; questions: JevQuestionSet } }[] }
  const effortQuestion = evidence.httpAttempts[2]?.requestBody.questions.effort
  expect(effortQuestion?.type === "choice" && JSON.parse(effortQuestion.criteria.quick!)).toEqual({ control: "reasoningEffort", value: "high" })
  expect(JSON.parse(evidence.httpAttempts[3]!.requestBody.state).selectedCandidate).toMatchObject({
    targetConfiguration: { modelEnabled: true, providerActivation: "enabled", endpointScheme: "https", sdk: "@opencode/ai/providers/openai" },
    transportModelID: "release-1", variant: "quick", effectiveEffort: { control: "reasoningEffort", value: "high" },
  })
  expect(parseNativeLedgerRecord(f.latest())?.type).toBe("decision")
  const resumed = f.restart()
  expect(await resumed.revalidateSelected(request.decisionId, "root")).toMatchObject({ kind: "selected", model })
  await expect(resumed.assertExecutionTransport(request.decisionId, "root", alias, "worker")).rejects.toThrow("role, model and effort")
  await expect(resumed.assertExecutionTransport(request.decisionId, "root", model, "explore")).rejects.toThrow("role, model and effort")
  await expect(resumed.assertExecutionTransport(request.decisionId, "root", model, "worker")).resolves.toBeUndefined()
  f.changeModel({ variants: [{ id: "quick", settings: { reasoningEffort: "low" } }] })
  await expect(resumed.assertExecutionTransport(request.decisionId, "root", model, "worker")).rejects.toThrow(transportChanged)
  expect(await resumed.revalidateSelected(request.decisionId, "root")).toMatchObject({ kind: "awaiting_selection", reason: transportChanged })
})

test("publishes no inferred or conflicting effort mapping and does not reuse an official settings mapping at a mirror", async () => {
  const f = fixture()
  f.changeProvider({ package: "@opencode/ai/providers/openai" })
  const variants = [
    { id: "high" }, { id: "wrong-body", body: { reasoning_effort: "high" } },
    { id: "conflicted", settings: { reasoningEffort: "low" }, body: { reasoning_effort: "high" } },
    { id: "double", settings: { reasoningEffort: "low", reasoning_effort: "high" } },
    { id: "duplicate", settings: { reasoningEffort: "high" } }, { id: "duplicate", settings: { reasoningEffort: "low" } },
    { id: "deep", settings: { reasoningEffort: "low" } },
  ]
  f.changeModel({ variants })
  const current = async () => (await f.catalog.catalog.listAvailable()).find(row => row.id === alias.id)
  expect((await current())?.effortOptions).toEqual([{ id: "deep", effective: { control: "reasoningEffort", value: "low" } }])
  f.changeProvider({ settings: { baseURL: "https://mirror.invalid/v1" } })
  expect((await current())?.effortOptions).toEqual([])
})

test("maps an explicit compatible HTTP body only on the bound route", () => {
  const compatible = { ...provider, package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: "https://worker.invalid/v1" } }
  const offer = { ...model, variants: [{ id: "quick", body: { reasoning_effort: "high" } }, { id: "hidden", body: { reasoning_effort: "high", model: "different" } },
    { id: "strict", settings: { reasoningEffort: "high" } }] }
  expect(nativeRuntimeBinding(compatible, offer)?.efforts).toEqual([{ id: "quick", effective: { control: "reasoningEffort", value: "high" } }])
  expect(nativeRuntimeBinding(compatible, { ...offer, settings: { baseURL: "https://other-worker.invalid/v1" } })?.efforts).toEqual([])
})

test.each([
  { settings: {} },
  { settings: { baseURL: "https://user:never-persist-fixture@fixture.test/v1" } },
  { settings: { baseURL: "https://fixture.test/v1?token=never-persist-fixture" } },
  { headers: { "x-routing-key": "never-persist-fixture" } },
  { settings: { baseURL: "https://fixture.test/v1", deployment: "unverified-deployment" } },
] satisfies Partial<ProviderInfo>[])("an unprovable transport is still offered without automatic dispatch (%#)", async patch => {
  const f = fixture()
  f.changeProvider(patch)
  expect(await f.router.route(request)).toMatchObject({ kind: "awaiting_selection", reason: transportUnavailable,
    candidates: freshWorkers })
  expect(f.stages).toEqual(["role", "candidate"])
  expect(JSON.stringify(f.records)).not.toContain("never-persist-")
})

test("queued task with a rebound provider does not allocate a session or call Jev again", async () => {
  const f = fixture()
  const runtime = new FakeNativeTaskRuntime()
  const engine = createNativeTaskEngine({ router: f.router, repository: new MemoryNativeTaskRepository(), runtime, maxConcurrent: 1 })
  const work = { callerSessionID: "root", topology: "direct" as const }
  const first = await engine.create({ ...work, prompt: "occupy the slot" })
  const queued = await engine.create({ ...work, prompt: "run once the slot is free" })
  expect(queued.state).toBe("queued")
  expect(runtime.starts).toHaveLength(1)
  f.changeProvider({ settings: { baseURL: "https://api.openai.com/v2" } })
  await engine.onEvent({ id: "slot-finished", sessionID: first.sessionID!, type: "execution.succeeded", result: "done" })
  expect(await engine.status(queued.id, "root")).toMatchObject({ state: "awaiting_selection", error: transportChanged })
  expect(runtime.starts).toHaveLength(1)
  expect(f.stages).toEqual(["role", "candidate", "modelAdequacy", "role", "candidate", "modelAdequacy"])
})

test("dispatch and final execution refuse an alias rebound after queued revalidation", async () => {
  const f = fixture()
  expect((await f.router.route(request)).kind).toBe("selected")
  expect((await f.router.revalidateSelected(request.decisionId, "root")).kind).toBe("selected")
  f.changeProvider({ settings: { baseURL: "https://api.openai.com/v2" } })
  await expect(f.router.recordDispatch(request.decisionId, { model: alias, role: "worker", taskId: "task", sessionId: "session" }, "root"))
    .rejects.toBeInstanceOf(NativeAssessedTransportError)
  await expect(f.router.assertExecutionTransport(request.decisionId, "root", alias)).rejects.toThrow(transportChanged)
  expect(f.latest().selected?.sessionId).toBeUndefined()
})

test("a first launch denied at prompt admission parks the task for explicit reselection", async () => {
  const f = fixture()
  const repository = new MemoryNativeTaskRepository()
  const runtime = new FakeNativeTaskRuntime()
  const sessions: string[] = []
  let prompts = 0
  runtime.createSession = async ({ taskID, allocationGeneration }) => {
    const sessionID = `session:${taskID}:${allocationGeneration ?? 0}`
    sessions.push(sessionID)
    return { sessionID }
  }
  runtime.start = async ({ sessionID }) => {
    const task = (await repository.list()).find(item => item.sessionID === sessionID)!
    f.changeModel({ modelID: "release-3" })
    await f.router.assertExecutionTransport(task.decisionId!, task.parentSessionID, task.model!)
    prompts++
  }
  const engine = createNativeTaskEngine({ router: f.router, repository, runtime })
  const parked = await engine.create({ callerSessionID: "root", prompt: "check before sending", topology: "direct" })
  expect(parked).toMatchObject({ state: "awaiting_selection", error: transportChanged, attempts: 0 })
  expect(parked.sessionID).toBeUndefined()
  expect(prompts).toBe(0)
  const selected = await engine.select(parked.id, "root", { providerID: "openai", id: "backup" }, "worker")
  expect(selected).toMatchObject({ state: "running", model: { id: "backup" }, attempts: 1 })
  expect(sessions).toEqual([`session:${parked.id}:0`, `session:${parked.id}:1`])
  expect(prompts).toBe(1)
  expect(f.stages).toEqual(["role", "candidate", "modelAdequacy"])
})

test("historical Jev selections and future digest versions decode but do not auto-dispatch", async () => {
  for (const assessedTransport of [undefined, `v2:${"f".repeat(64)}`]) {
    const f = fixture()
    expect((await f.router.route(request)).kind).toBe("selected")
    const historic = { ...f.latest(), assessedTransport }
    expect(parseNativeLedgerRecord(historic)).toEqual(historic)
    f.records.push(historic)
    const restarted = f.restart()
    expect(await restarted.revalidateSelected(request.decisionId, "root")).toMatchObject({ kind: "awaiting_selection", reason: transportUnavailable })
    expect(f.stages).toHaveLength(3)
  }
})

test.each(["context", "capability", "ledger", "post-receipt context", "post-receipt capability", "recover context", "recover capability", "manager", "caller"] as const)(
  "native create and V2 prompt admission: %s", async scenario => {
    const directory = await mkdtemp(join(tmpdir(), "native-launch-"))
    try {
      const ledgerPath = join(directory, "routing.jsonl")
      const taskPath = join(directory, "tasks.json")
      const f = fixture(ledgerPath)
      const repository = createFileNativeTaskRepository(taskPath)
      const capable = { ...model.capabilities, input: ["text", "image"] } satisfies ModelInfo["capabilities"]
      f.changeModel({ capabilities: capable })
      const originalBinding = await f.catalog.catalog.readTransport(alias)
      expect(originalBinding).toMatch(/^v1:[a-f0-9]{64}$/)
      const forceLedgerRejection = process.platform === "win32" || process.getuid?.() === 0
      const loseContext = () => f.changeModel({ limit: { context: 500 } })
      const loseCapability = () => f.changeModel({ capabilities: model.capabilities })
      if (scenario === "caller") f.onStage(stage => { if (stage === "modelAdequacy") f.changeModel({ modelID: "release-3" }) })
      const root: SessionInfo = {
        id: "root", projectID: "fixture", agent: "momo-orchestrator", model: alias,
        location: { directory }, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 1, updated: 1 },
      }
      const sessions = new Map([[root.id, root]])
      const prompts: string[] = []
      let allocations = 0
      let starts = 0
      const client = { session: {
        get: async ({ sessionID }: { sessionID: string }) => {
          const session = sessions.get(sessionID)
          if (!session) throw Object.assign(new Error("Session not found"), { status: 404 })
          return session
        },
        create: async (args: Pick<SessionInfo, "id" | "parentID" | "agent" | "model" | "metadata">) => {
          const session = { ...root, ...args }
          sessions.set(session.id, session)
          allocations++
          if (scenario === "context") loseContext()
          if (scenario === "capability") loseCapability()
          if (scenario === "ledger") {
            // Fail the real ledger's next write, not the separate task store.
            if (forceLedgerRejection) {
              await rename(ledgerPath, `${ledgerPath}.saved`)
              await mkdir(ledgerPath)
            } else {
              await chmod(ledgerPath, 0o400)
            }
          }
          return session
        },
        prompt: async ({ sessionID }: { sessionID: string }) => {
          const saved = (await repository.list()).find(task => task.sessionID === sessionID)
          expect(saved?.dispatchStatus).toBe("recorded")
          expect(f.latest().selected).toMatchObject({ taskId: saved?.id, sessionId: sessionID })
          prompts.push(sessionID)
        },
        context: async () => [],
        active: async () => ({}),
        message: { get: async () => { throw Object.assign(new Error("Message not found"), { status: 404 }) } },
        inbox: { list: async () => [] },
        synthetic: async () => ({}),
      } } as unknown as NativeV2Client
      const runtime = createNativeSessionRuntime({
        client, repository,
        hasDispatchForSession: async () => false,
        resolveOwnedRole: session => session.agent === "momo-orchestrator" ? "orchestrator" : session.agent === "momo-worker" ? "worker" : undefined,
        resolveOwnedAgentID: role => `momo-${role}`,
        isRegisteredOwnedAgent: async id => id === "momo-orchestrator" || id === "momo-worker",
        verifySessionOwner: async session => { expect(sessions.get(session.id)).toBe(session) },
        beforeModelRequest: async session => {
          if (session.id !== root.id && scenario === "post-receipt context") loseContext()
          if (session.id !== root.id && scenario === "post-receipt capability") loseCapability()
        },
        beforeTaskTransport: createNativeTaskTransportAdmission(f.router),
      })
      const start = runtime.start
      runtime.start = async args => { starts++; await start(args) }
      const engine = createNativeTaskEngine({ repository, router: f.router, runtime })
      let task = await engine.create({ callerSessionID: root.id, prompt: "Inspect the provided image", topology: "direct", requiredContextLength: 900, requiredCapabilities: ["vision"] })
      if (scenario === "caller") {
        expect(task.state).toBe("awaiting_selection")
        expect(allocations).toBe(0)
        task = await engine.select(task.id, root.id, alias, "worker")
      }
      expect(allocations).toBe(1)
      if (scenario === "recover context" || scenario === "recover capability") {
        // Reopen both stores at the durable post-receipt/pre-send boundary.
        await new Promise(resolve => setImmediate(resolve))
        expect(prompts.splice(0)).toEqual([task.sessionID!])
        starts = 0
        await repository.save({ ...task, firstPrompt: "ready" })
        if (scenario === "recover context") loseContext()
        else loseCapability()
        const restarted = createNativeTaskEngine({ repository: createFileNativeTaskRepository(taskPath), router: f.restart(), runtime })
        await restarted.reconcile()
        expect(await restarted.status(task.id, root.id)).toMatchObject({ state: "failed", error: "no eligible available models" })
        expect(await f.catalog.catalog.readTransport(alias)).toBe(originalBinding)
        expect(starts).toBe(0)
        expect(prompts).toEqual([])
        return
      }
      if (scenario === "manager" || scenario === "caller") {
        expect(task).toMatchObject({ state: "running", dispatchStatus: "recorded", model: alias })
        expect(f.latest().selected?.by).toBe(scenario === "manager" ? "jev" : "caller")
        // Prompt requests are issued asynchronously by the real runtime.
        await new Promise(resolve => setImmediate(resolve))
        expect(starts).toBe(1)
        expect(prompts).toEqual([task.sessionID!])
      } else {
        const postReceipt = scenario.startsWith("post-receipt")
        expect(await f.catalog.catalog.readTransport(alias)).toBe(originalBinding)
        expect(task.state).toBe("failed")
        expect(task.error).toContain(scenario === "ledger" ? forceLedgerRejection ? "EISDIR" : "EACCES" : "selected candidate is no longer available")
        expect(task.dispatchStatus).toBe(postReceipt ? "recorded" : "launch_denied")
        if (!postReceipt) expect(f.latest().selected?.sessionId).toBeUndefined()
        expect(f.latest().outcome).toBeUndefined()
        if (scenario === "ledger") {
          if (forceLedgerRejection) {
            await rm(ledgerPath, { recursive: true })
            await rename(`${ledgerPath}.saved`, ledgerPath)
          } else {
            await chmod(ledgerPath, 0o600)
          }
        }
        await engine.checkWatchdogs()
        await engine.reconcile()
        expect((await createFileNativeTaskRepository(taskPath).get(task.id))?.state).toBe("failed")
        if (!postReceipt) expect(f.latest().selected?.sessionId).toBeUndefined()
        expect(starts).toBe(postReceipt ? 1 : 0)
        expect(prompts).toEqual([])
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
)

test.each(["context", "capability", "effort", "receipt", "task requirements"] as const)(
  "final continuation guard rejects %s without changing the bound decision", async scenario => {
    const f = fixture()
    const capabilities = { ...model.capabilities, input: ["text", "image"] } satisfies ModelInfo["capabilities"]
    f.changeProvider({ package: "@opencode/ai/providers/openai" })
    f.changeModel({ capabilities, variants: [{ id: "quick", settings: { reasoningEffort: "low" } }] })
    const repository = new MemoryNativeTaskRepository()
    const engine = createNativeTaskEngine({ repository, router: f.router, runtime: new FakeNativeTaskRuntime() })
    const task = await engine.create({ callerSessionID: "root", prompt: "Inspect image", topology: "direct", requiredContextLength: 900, requiredCapabilities: ["vision"] })
    expect(task).toMatchObject({ state: "running", dispatchStatus: "recorded", model: { variant: "quick" } })
    const before = f.latest()
    const admit = createNativeTaskTransportAdmission(f.restart())
    if (scenario === "context") f.changeModel({ limit: { context: 500 } })
    if (scenario === "capability") f.changeModel({ capabilities: model.capabilities })
    if (scenario === "effort") f.changeModel({ variants: [] })
    const attempted = scenario === "receipt" ? { ...task, sessionID: "foreign" } :
      scenario === "task requirements" ? { ...task, requiredCapabilities: [] } : task
    await expect(admit(attempted, task.model!, false)).rejects.toThrow(scenario === "receipt" ? "dispatch receipt" :
      scenario === "task requirements" ? "requirements" : "selected candidate is no longer available")
    expect(f.latest()).toEqual(before)
    f.changeModel({ limit: model.limit, capabilities, variants: [{ id: "quick", settings: { reasoningEffort: "low" } }] })
    await expect(admit(task, task.model!, false)).resolves.toBeUndefined()
    // Recover a decision parked by legacy revalidation without granting the
    // same exception to a first launch or a different session.
    f.records.push({ ...before, status: "awaiting_selection" })
    const restored = createNativeTaskTransportAdmission(f.restart())
    await expect(restored(task, task.model!, false)).resolves.toBeUndefined()
    await expect(restored(task, task.model!, true)).rejects.toThrow("recorded role")
  },
)

test("host wire checks the resolved endpoint, deployment, effort and a second transport sample", async () => {
  const f = fixture()
  f.changeProvider({ package: "@opencode/ai/providers/openai" })
  f.changeModel({ variants: [{ id: "quick", settings: { reasoningEffort: "low" } }] })
  const ref = { ...alias, variant: "quick" }
  const digest = await f.catalog.catalog.readTransport(ref)
  expect(digest).toMatch(/^v1:/)
  const host = (base: string, modelID: string, effort: string) => ({ request: new Request(base + "/responses", {
    method: "POST", body: JSON.stringify({ model: modelID, reasoning: { effort } }),
  }) })
  const base = "https://api.openai.com/v1"
  const read = (baseURL = base, id = "release-1", effort = "low") => f.catalog.catalog.readTransport(ref, host(baseURL, id, effort))
  expect(await read()).toBe(digest)
  expect(await read(base + "-other")).toBeUndefined()
  expect(await read(base, "release-2")).toBeUndefined()
  expect(await read(base, "release-1", "high")).toBeUndefined()
  expect(await f.catalog.catalog.readTransport(ref, { baseURL: "https://other.invalid/v1" })).toBeUndefined()
  f.onProviderRead(() => f.changeModel({ modelID: "release-2" }))
  expect(await read()).toBeUndefined()
})

test.each([true, false])("only a proved unsent receipt can reopen its lane (explicit: %s)", async explicit => {
  const roles = new Set<NativeRole>(["worker", "reviewer"])
  const f = fixture(undefined, async () => roles)
  const route = { ...request, topology: explicit ? "direct" as const : undefined }
  expect(await f.router.route(route)).toMatchObject({ kind: "selected", role: "worker", topology: "direct" })
  await f.router.recordDispatch(route.decisionId, { taskId: "task", sessionId: "original", model: alias, role: "worker" }, "root")
  const stages = [...f.stages], before = f.latest()
  roles.delete("worker")
  const router = f.restart()
  expect(await router.revalidateSelected(route.decisionId, "root")).toMatchObject({ kind: "unavailable" })
  expect(f.latest()).toEqual(before)
  const reopened = await router.revalidateSelected(route.decisionId, "root", undefined, "original")
  if (explicit) {
    expect(reopened.kind).toBe("unavailable")
    expect(f.latest().topologyDecision?.lane).toBe("direct")
  } else {
    expect(reopened.kind).toBe("awaiting_selection")
    expect(f.latest().topologyDecision).toBeUndefined()
    expect(f.latest().choiceCandidates?.map(row => row.role)).toEqual(["reviewer", "reviewer"])
    expect(await router.select(route.decisionId, alias, "reviewer", "root")).toMatchObject({ kind: "selected", topology: "department" })
  }
  expect(f.stages).toEqual(stages)
})

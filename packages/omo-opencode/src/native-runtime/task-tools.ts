import { taskDiscoveryInput, consultDiscoveryInput } from "./tool-discovery-input"
import { taskInput, consultInput } from "./tool-operation-inputs"
import { describeNativeTool } from "./tool-operation-help"
import { readNativeToolCapabilities } from "./tool-capabilities"
import { taskToolView } from "./task-tool-brief"
import { createCatalogMaintenanceRunner } from "./catalog-maintenance-runner"
import { createNativeCatalogResearchContext } from "./catalog-research-context"
import { NativeJevAdmissionError } from "@oh-my-opencode/decision-core"
import { nativeJevApiKey } from "./jev-credentials"
import { isOfficialFreeJev } from "./free-jev"
import { createCatalogJobRouting } from "./catalog-job-routing"
import { createNativeModelAdmission } from "./model-admission"
import { z } from "zod"
import { createNativeResearchMaintenance } from "../native-catalog/research-maintenance"
import { createNativeModelPolicyHealth } from "../native-catalog/model-policy-health"
import { createNativeModelPolicyObserver } from "./model-policy-observer"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { createNativeTaskEngine } from "../native-task"
import { blocksResearch } from "../native-task/guards"
import type { NativeModelRef } from "../native-routing/types"
import type { NativeTaskEngine, NativeTaskRole } from "../native-task"
import { createNativeCatalogAdapter, createNativeCatalogKnowledgeStore, createNativeResearchDiscovery, hasPublishedDescription, rankedResearchExecutors, hasUsableModelKnowledge, sharedPublishedModelReader, registerNativeCatalogKnowledgeTool } from "../native-catalog"
import { createNativePriceRegistryReader } from "../native-catalog/price-registry-reader"
import { createNativeRouter, createJsonlNativeRouterStore } from "../native-routing"
import { createFileNativeTaskRepository } from "../native-task"
import { createNativeSessionRuntime } from "./session-runtime"
import { mapV2TaskEvent } from "../native-task"
import { nativeParentQuestionAllowed, nativeToolAllowed, ownedAgentID } from "./role-policy"
import { projectNativeRoot } from "./user-data-paths"
import { homeRoot } from "./user-data-paths"
import { ManagerConfigSchema } from "../config/schema/decision-engine"
import { registerNativeAdvisorPool, registerNativeCatalog } from "./catalog-registry"
import { getAdvisorPool as getAdvisorPoolConfig } from "./advisor-pool-config"
import { discoverNativeV2Client } from "./v2-service-client"
import type { SessionInfo } from "@opencode/client"
import { loadNativeRuntimeConfig } from "./native-config"
import { compactTask, candidatePage, listTasksForCaller, objectivePage, resultPage, taskDetail, taskForCaller } from "./task-tool-output"
import { createNativeControlStores } from "../native-catalog"
import { createRoutingProfileStore, effectiveRoutingPool } from "./routing-profile"
import { createRoutingAssistant, isRoutingWorker } from "./routing-assistant"
import { registerRoutingProfileRpc } from "./routing-profile-rpc"
import { sameModel } from "../native-routing/candidate-ranking"

const roleByAgentID = new Map<string, NativeTaskRole>([
  ["momo-orchestrator", "orchestrator"], ["momo-planner", "planner"], ["momo-executor", "executor"],
  ["momo-reviewer", "reviewer"], ["momo-worker", "worker"], ["momo-explore", "explore"],
  ["momo-librarian", "librarian"], ["momo-research", "research"],
  ["momo-catalog-researcher", "catalog-researcher"], ["momo-advisor", "advisor"],
])
function response(value: unknown): { content: string } {
  return { content: JSON.stringify(value) }
}

function jsonSafe<T>(value: T): T {
  const encoded = JSON.stringify(value)
  if (encoded === undefined) throw new Error("Native RPC output is not JSON serializable")
  return JSON.parse(encoded) as T
}

function modelReference(session: Pick<SessionInfo, "model">): string {
  return session.model === undefined ? "" : `${session.model.providerID}/${session.model.id}`
}


export async function registerNativeTools(ctx: Plugin.Context, activeOwnedIDs: ReadonlySet<string>): Promise<{ engine: NativeTaskEngine; dispose: () => Promise<void> }> {
  const dataRoot = projectNativeRoot(ctx.location.directory)
  const appConfig = loadNativeRuntimeConfig(ctx.location.directory)
  const managerConfig = appConfig.manager ?? ManagerConfigSchema.parse({})
  const repository = createFileNativeTaskRepository(`${dataRoot}/tasks.json`)
  const routerStore = createJsonlNativeRouterStore(`${dataRoot}/routing-ledger.jsonl`, {
    legacyPaths: [join(homeRoot(), ".omo/decision-ledger.jsonl")],
  })
  const knowledgeStore = createNativeCatalogKnowledgeStore(`${homeRoot()}/.omo/native/catalog-knowledge.json`)
  const advisorPool = getAdvisorPoolConfig(ctx.location.directory)
  const controls = createNativeControlStores(homeRoot())
  const profiles = createRoutingProfileStore(join(dataRoot, "routing-profiles.json"), () => {
    const pool = controls.readPool()
    return {
      decision: { kind: "jev" },
      pool: { mode: pool.mode ?? (pool.allowed.length ? "allowlist" : "all"), models: pool.allowed.map(model => ({ providerID: model.providerID, id: model.modelID })) },
      advisors: [...advisorPool.read()],
      research: { kind: "inherit" },
    }
  }, isOfficialFreeJev(managerConfig.jev))
  let cachedPool: { profile: NonNullable<ReturnType<typeof profiles.current>>; pool: ReturnType<typeof effectiveRoutingPool> } | undefined
  const readPool = () => {
    const saved = profiles.current()
    if (!saved) return controls.readPool()
    if (cachedPool?.profile !== saved) cachedPool = { profile: saved, pool: effectiveRoutingPool(saved) }
    return cachedPool.pool
  }
  const readAdvisors = () => profiles.current()?.advisors ?? advisorPool.read()
  const modelPolicyHealth = createNativeModelPolicyHealth(`${dataRoot}/model-policy-health.json`)
  const autoResearch = () => {
    const research = profiles.current()?.research
    return research?.kind === "chat" || research?.kind === "cheapest" || (research?.kind !== "off" && appConfig.catalog?.auto_research !== false)
  }
  const legacyResearch = appConfig.catalog?.research_executor
  const legacyResearchExecutor = legacyResearch && { providerID: legacyResearch.providerID, id: legacyResearch.modelID }
  const explicitResearchExecutor = () => {
    const research = profiles.current()?.research
    if (research?.kind === "off" || research?.kind === "cheapest") return
    if (research?.kind === "chat") return research.model
    return legacyResearchExecutor
  }
  async function researchCandidates() {
    const models = await catalog.catalog.listAvailable()
    if (maintenanceRunner.stopping() || !autoResearch()) return []
    const binding = explicitResearchExecutor()
    const research = profiles.current()?.research
    const candidates = binding ? models.filter(item => sameModel(binding, item) && isRoutingWorker(item))
      : rankedResearchExecutors(models, research?.kind === "cheapest")
    return candidates.filter(model => catalog.pool.isAllowed(model))
  }
  const eligibleResearchExecutor = async (model: NativeModelRef) => (await researchCandidates()).some(item => sameModel(item, model))
  const maintenance = createNativeResearchMaintenance(`${dataRoot}/catalog-maintenance.json`, {
    executor: legacyResearchExecutor,
    getExecutors: researchCandidates,
    quotaCooldownUntil: modelPolicyHealth.quotaCooldownUntil,
    isTargetEligible: async (model) => (await catalog.catalog.listAvailable()).some(item => item.available && item.providerID === model.providerID && item.id === model.id) && await catalog.pool.isAllowed(model),
    isEligible: eligibleResearchExecutor,
    isBusy: async () => {
      if (maintenanceRunner.stopping()) return true
      const tasks = await repository.list()
      if (tasks.some(blocksResearch)) return true
      return researchContext.isBusy()
    },
    resume: async (taskID, context) => { if (engine) await engine.resume(taskID, context.rootSessionID) },
    inspect: async (taskID) => (await repository.get(taskID))?.state,
    failure: async (taskID, executor) => {
      const task = await repository.get(taskID)
      const quota = !!task?.sessionID && await modelPolicyHealth.observedQuota(executor, taskID, task.sessionID)
      return { quota, reason: quota ? "observed_free_quota_limit" : task?.error, pending: Boolean(task?.failureObservationError) }
    },
    isCovered: async model => hasPublishedDescription((await catalog.catalog.listAvailable()).find(item => sameModel(item, model))),
    hasKnowledge: async (model) => hasUsableModelKnowledge(await catalog.knowledge.get(model)),
    create: async ({ model, context, executor, taskID }) => {
      if (!engine) throw new Error("Native task engine is not ready for maintenance")
      const snapshot = catalog.snapshot(), key = `${model.providerID}/${model.id}`
      const facts = snapshot.models.find(item => item.providerID === model.providerID && item.id === model.id)
      const identity = { transportModelID: snapshot.transportModelIDs[key], canonical: facts?.canonical, name: facts?.displayName, family: facts?.family, description: facts?.published?.description }
      return engine.createResearch({ taskID, executor, callerSessionID: context.rootSessionID, sourceDecisionID: context.decisionId, prompt: `Research the exact model ${model.providerID}/${model.id} from official model cards and documentation. Save a concise summary, strengths and limitations with source URLs using momo_catalog_enrich. Cover coding, research, planning, analysis, writing and image understanding only when documented. Only fill missing description and capability context. Do not research or save prices. Leave unsupported claims unknown. Current model identity facts: ${JSON.stringify(identity)}.`, scope: `Origin decision ${context.decisionId}. Exact model ${model.providerID}/${model.id}. Headless maintenance: do not request caller choices or questions.`, })
    },
  })
  const priceRegistry = createNativePriceRegistryReader({
    directory: join(homeRoot(), ".omo/native/price-registry-v1"),
    network: appConfig.catalog?.enabled !== false,
  })
  const catalog = createNativeCatalogAdapter({
    context: ctx,
    modelPolicyHealth,
    readMaintenance: () => maintenance.list(),
    homeDirectory: homeRoot(),
    readAdvisorModels: readAdvisors,
    readPool,
    routerStore,
    knowledgeStore,
    readPriceRegistry: priceRegistry.read,
    readPublishedModels: sharedPublishedModelReader(join(homeRoot(), ".omo/native/published-models.json")),
    researchModel: async (model, research) => {
      if (autoResearch() && !hasPublishedDescription(catalog.snapshot().models.find(item => sameModel(item, model)))) await maintenance.enqueue(model, research)
    },
    onError: (message, error) => console.warn(message, error),
  })
  await catalog.refresh()
  const admission = createNativeModelAdmission({
    context: ctx,
    homeDirectory: homeRoot(),
    catalog,
    readPool,
    managerProviderID: managerConfig.jev.provider_id,
    managerPublicModelID: managerConfig.jev.authentication === "none" ? managerConfig.jev.model : undefined,
    reject: (message) => { throw new NativeJevAdmissionError(message) },
  })
  const unregisterCatalog = registerNativeCatalog(ctx.location.directory, catalog)
  const unregisterAdvisorPool = registerNativeAdvisorPool(ctx.location.directory, {
    read: () => advisorPool.read(),
    write(models) {
      advisorPool.write(models)
      catalog.setAdvisorModels(models)
    },
  })
  const assistant = createRoutingAssistant(async () => catalog.catalog.listAvailable(), async (model, prompt) =>
    (await ctx.generate.text({ model, prompt })).text, model => {
      const policy = profiles.current()?.decision
      return (policy?.kind === "chat" || policy?.kind === "jev") &&
        ((policy.kind === "chat" && sameModel(policy.model, model)) || (policy.fallback !== undefined && sameModel(policy.fallback, model)))
    })
  const jobRouting = createCatalogJobRouting({ directory: ctx.location.directory, catalog, routerStore, managerConfig,
    classes: appConfig.catalog?.job_classes, waitForKnowledge: appConfig.catalog?.auto_research !== false, revision: admission.revision,
    classificationEnabled: () => {
      const active = profiles.current()
      return !active || (active.decision.kind === "jev" && active.research.kind !== "off")
    },
    async beforeRoutingRequest(request) {
      await admission.beforeRoutingRequest(request)
      const policy = profiles.current()?.decision
      if (policy && policy.kind !== "jev") throw new NativeJevAdmissionError("The active profile no longer uses Jev")
    },
    beforeClassificationRequest: admission.beforeClassificationRequest,
    async getApiKey() {
      await admission.assertManagerProvider()
      try { return await nativeJevApiKey(ctx, managerConfig.jev) }
      catch (error) { throw new NativeJevAdmissionError(error instanceof Error ? error.message : String(error)) }
    },
    onError: error => console.warn("momo catalog classification failed", error),
  })
  const router = createNativeRouter({
    authorizeCatalogResearch: async input => autoResearch() && !maintenanceRunner.stopping() && input.sourceDecisionID === `catalog-discovery:${input.rootSessionID}` && await researchContext.owns(input.rootSessionID),
    decision: { current: () => profiles.current()?.decision, choose: assistant.choose },
    jev: jobRouting.jev,
    accountant: jobRouting.accountant,
    ...catalog,
    store: routerStore,
    config: {
      getAdvisorModels: readAdvisors,
      confidenceThreshold: managerConfig.jev.confidence_threshold,
      breakerFailures: managerConfig.jev.circuit_breaker.failures,
      breakerCooldownMs: managerConfig.jev.circuit_breaker.cooldown_ms,
      monthlyBudgetUsd: managerConfig.jev.budget.monthly_cap_usd,
    },
    onError: (message) => console.warn(message),
  })
  const config = loadNativeRuntimeConfig(ctx.location.directory).background_task
  const client = await discoverNativeV2Client()
  const researchContext = createNativeCatalogResearchContext({ directory: ctx.location.directory, identity: `${dataRoot}/catalog-discovery`, sessions: client.session })
  let discoveryStatus: Awaited<ReturnType<ReturnType<typeof createNativeResearchDiscovery>["discover"]>> | undefined
  let discoveryBlockReason: string | undefined
  const discovery = createNativeResearchDiscovery({
    listModels: () => catalog.catalog.listAvailable(),
    isAllowed: model => catalog.pool.isAllowed(model),
    knowledge: model => catalog.knowledge.get(model),
    enqueue: async (model, context) => { if (!maintenanceRunner.stopping()) await maintenance.enqueue(model, context) },
    context: async () => {
      const [executor] = await researchCandidates()
      const research = profiles.current()?.research
      if (!executor) discoveryBlockReason = explicitResearchExecutor() ? "configured_executor_unavailable"
        : research?.kind !== "cheapest" ? "no_eligible_verified_free_executor"
        : "no_eligible_executor_with_known_usd_rates"
      return executor && !maintenanceRunner.stopping() ? researchContext.context() : undefined
    },
  })
  const maintenanceRunner = createCatalogMaintenanceRunner({
    discover: async () => {
      discoveryBlockReason = undefined
      if (autoResearch()) discoveryStatus = await discovery.discover()
      else { discoveryStatus = undefined; discoveryBlockReason = "automatic_research_disabled" }
    },
    pump: async () => {
      await maintenance.pump()
      // A root can go idle without another child event to wake a queued assignment.
      await engine?.pump()
    },
  })
  let engine: NativeTaskEngine | undefined
  const sessionRuntime = createNativeSessionRuntime({
    client,
    repository,
    async beforeModelRequest(session, maintenance) {
      await admission.beforeModelRequest(session)
      if (maintenance && (!session.model || await researchContext.isBusy() || !await eligibleResearchExecutor(session.model))) {
        throw new Error("Background research is no longer idle or its executor is no longer permitted")
      }
    },
    resolveOwnedRole: (session) => session.agent !== undefined && activeOwnedIDs.has(session.agent) ? roleByAgentID.get(session.agent) : undefined,
    resolveOwnedAgentID: (role) => activeOwnedIDs.has(`momo-${role}`) ? `momo-${role}` : undefined,
    verifySessionOwner: async (session) => {
      const local = await ctx.session.get({ sessionID: session.id })
      if (local.id !== session.id || local.projectID !== session.projectID || local.parentID !== session.parentID || local.agent !== session.agent || local.location.directory !== session.location.directory || modelReference(local) !== modelReference(session)) {
        throw new Error("Discovered OpenCode service does not own this active plugin session")
      }
    },
    onParentAnswer: async (taskID, questionID, answer, replyingSessionID) => {
      if (engine === undefined) throw new Error("Native task engine is not ready to accept form replies")
      await engine.answer(taskID, replyingSessionID, questionID, answer)
    },
    onEvent: async (event) => {
      if (engine !== undefined) await engine.onEvent(event)
    },
  })
  const nativeEngine = createNativeTaskEngine({
    repository,
    router,
    runtime: sessionRuntime,
    onExecutionFailure: createNativeModelPolicyObserver(sessionRuntime, modelPolicyHealth),
    canRunMaintenance: async (task) => {
      if (maintenanceRunner.stopping() || await researchContext.isBusy()) return false
      return task.model !== undefined && await eligibleResearchExecutor(task.model)
    },
    defaultConcurrency: config?.defaultConcurrency ?? 5,
    providerConcurrency: config?.providerConcurrency,
    modelConcurrency: config?.modelConcurrency,
    activeToolTimeoutMs: config?.activeToolTimeoutMs ?? 3_600_000,
    silenceTimeoutMs: config?.staleTimeoutMs,
  })
  engine = nativeEngine
  const toolRegistration = await ctx.tool.transform((editor) => {
    for (const tool of editor.list()) {
      if (tool.id === "momo_ask_parent" || tool.id === "momo_task" || tool.id === "momo_consult" || tool.id.startsWith("momo_task_") || tool.id.startsWith("momo_consult_")) {
        editor.remove(tool.id)
      }
    }
    editor.add({
      name: "momo_ask_parent",
      options: { pinned: false },
      description: "Ask the parent for an essential missing fact or decision. Include enough task context for the parent to answer. The current task waits and resumes with the answer.",
      input: z.strictObject({ prompt: z.string().trim().min(1).max(2000), options: z.array(z.string().trim().min(1).max(240)).max(8).optional() }),
      execute: async (input, tool) => {
        const role = activeOwnedIDs.has(tool.agent) ? ownedAgentID(tool.agent) : undefined
        if (role === undefined || !nativeParentQuestionAllowed(role)) throw new Error("This momo role cannot ask a parent")
        return response({ answer: await sessionRuntime.askParent(tool.sessionID, input.prompt, input.options, tool.signal) })
      },
    })
    editor.add({
      name: "momo_task",
      options: { pinned: false },
      description: "Manage native tasks and the original user objective. First use help for operations. Create preserves the genuine user turn before routing; judge evidence, revise deficiencies, then accept criteria. JSON STRING results: parse once. Use view: brief and await durable notifications after a bounded wait; follow nextActions and nextOffset.",
      input: taskDiscoveryInput,
      execute: async (rawInput, tool) => {
        const role = activeOwnedIDs.has(tool.agent) ? ownedAgentID(tool.agent) : undefined
        if (role === undefined || !nativeToolAllowed(role, "momo_task")) throw new Error("This momo role cannot create tasks")
        const input = taskInput.parse(rawInput)
        if (input.action === "help" || input.action === "capabilities") {
          const session = await ctx.session.get({ sessionID: tool.sessionID })
          const managed = session.metadata?.momoNativeTask !== undefined
          if (input.action === "help") return response(describeNativeTool({ tool: "momo_task", role: roleByAgentID.get(role)!, operation: input.operation, managed }))
          return response(await readNativeToolCapabilities({ agent: role, managed, callerModel: session.model, advisors: readAdvisors(), available: await catalog.catalog.listAvailable(), isAllowed: async model => await catalog.pool.isAllowed(model) && (await catalog.pool.isConsultationAllowed?.(model) ?? true) }))
        }
        if (input.action === "list") return response(await listTasksForCaller(repository, tool.sessionID, "task", input))
        if (input.action === "create") {
          const created = await nativeEngine.create({ prompt: input.prompt, scope: input.scope, acceptance: input.acceptance, objective: input.objective, topology: input.topology, userTurn: await sessionRuntime.currentUserTurn(tool.sessionID), callerSessionID: tool.sessionID, kind: "task" })
          return response(taskToolView(input.waitMs === undefined ? created : await nativeEngine.wait(created.id, tool.sessionID, input.waitMs), input.view, tool.sessionID))
        }
        const task = await taskForCaller(repository, input.taskID, tool.sessionID, "task")
        if (input.action === "judge") return response(taskToolView(await nativeEngine.judge(task.id, tool.sessionID, input.criterionID, input.verdict, input.evidenceTaskID, input.evidence, input.deficiencies), input.view, tool.sessionID))
        if (input.action === "revise") return response(taskToolView(await nativeEngine.revise({ rootTaskID: task.id, callerSessionID: tool.sessionID, sourceTaskID: input.sourceTaskID, revisionKey: input.revisionKey, criterionIDs: input.criterionIDs, prompt: input.prompt }), input.view, tool.sessionID))
        if (input.action === "accept") return response(taskToolView(await nativeEngine.accept(task.id, tool.sessionID), input.view, tool.sessionID))
        if (input.action === "candidates") return response(candidatePage(task, input))
        if (input.action === "objective") return response(objectivePage(task, input))
        if (input.action === "result") return response(resultPage(task, input))
        if (input.action === "detail") return response(taskDetail(task))
        if (input.action === "status") return response(taskToolView(await nativeEngine.status(task.id, tool.sessionID), input.view, tool.sessionID))
        if (input.action === "wait") return response(taskToolView(await nativeEngine.wait(task.id, tool.sessionID, input.timeoutMs), input.view, tool.sessionID))
        if (input.action === "select") {
          if (task.decisionId !== input.decisionId) throw new Error("Decision ID does not match this task")
          return response(taskToolView(await nativeEngine.select(task.id, tool.sessionID, { providerID: input.providerID, id: input.modelID }, input.role as NativeTaskRole), input.view, tool.sessionID))
        }
        if (input.action === "resume") return response(taskToolView(await nativeEngine.resume(task.id, tool.sessionID), input.view, tool.sessionID))
        if (input.action === "answer") return response(taskToolView(await nativeEngine.answer(task.id, tool.sessionID, input.questionID, input.answer), input.view, tool.sessionID))
        return response(taskToolView(await nativeEngine.cancel(task.id, tool.sessionID), input.view, tool.sessionID))
      },
    })
    editor.add({
      name: "momo_consult",
      options: { pinned: false },
      description: "Consult another configured model for advice. First use action: capabilities to check availability, or help for the current contract. JSON STRING results: parse once. Use view: brief for monitoring. Workers may consult; advisors cannot. Managed tasks ask their parent for missing input through momo_ask_parent.",
      input: consultDiscoveryInput,
      execute: async (rawInput, tool) => {
        const role = activeOwnedIDs.has(tool.agent) ? ownedAgentID(tool.agent) : undefined
        if (role === undefined || !nativeToolAllowed(role, "momo_consult")) throw new Error("This momo role cannot consult an advisor")
        const input = consultInput.parse(rawInput)
        if (input.action === "help" || input.action === "capabilities") {
          const session = await ctx.session.get({ sessionID: tool.sessionID })
          const managed = session.metadata?.momoNativeTask !== undefined
          if (input.action === "help") return response(describeNativeTool({ tool: "momo_consult", role: roleByAgentID.get(role)!, operation: input.operation, managed }))
          return response(await readNativeToolCapabilities({ agent: role, managed, callerModel: session.model, advisors: readAdvisors(), available: await catalog.catalog.listAvailable(), isAllowed: async model => await catalog.pool.isAllowed(model) && (await catalog.pool.isConsultationAllowed?.(model) ?? true) }))
        }
        if (input.action === "list") return response(await listTasksForCaller(repository, tool.sessionID, "consultation", input))
        if (input.action === "start") {
          const created = await nativeEngine.create({ prompt: input.prompt, scope: input.scope, callerSessionID: tool.sessionID, kind: "consultation", differentFromTaskID: input.differentFromTaskID })
          return response(taskToolView(input.waitMs === undefined ? created : await nativeEngine.wait(created.id, tool.sessionID, input.waitMs), input.view, tool.sessionID))
        }
        const task = await taskForCaller(repository, input.taskID, tool.sessionID, "consultation")
        if (input.action === "candidates") return response(candidatePage(task, input))
        if (input.action === "result") return response(resultPage(task, input))
        if (input.action === "detail") return response(taskDetail(task))
        if (input.action === "status") return response(taskToolView(await nativeEngine.status(task.id, tool.sessionID), input.view, tool.sessionID))
        if (input.action === "wait") return response(taskToolView(await nativeEngine.wait(task.id, tool.sessionID, input.timeoutMs), input.view, tool.sessionID))
        if (task.decisionId !== input.decisionId) throw new Error("Decision ID does not match this consultation")
        return response(taskToolView(await nativeEngine.select(task.id, tool.sessionID, { providerID: input.providerID, id: input.modelID }, "advisor"), input.view, tool.sessionID))
      },
    })
  })
  const rpcRegistration = await ctx.rpc.register({
    id: "momo.native",
    methods: {
      tasks: { input: z.object({ rootSessionID: z.string().min(1) }), output: z.object({ tasks: z.array(z.unknown()) }) },
      exportDecisions: { input: z.object({}), output: z.object({ lines: z.array(z.string()) }) },
      catalogSnapshot: { input: z.object({}), output: z.object({ snapshot: z.unknown(), providerIDs: z.array(z.string()) }) },
    },
    events: {},
  }, {
    tasks: async (input) => {
      const all = await repository.list()
      return { tasks: jsonSafe(all.filter((task) => task.rootSessionID === input.rootSessionID)) }
    },
    exportDecisions: async () => ({ lines: [...await router.exportLedger()] }),
    catalogSnapshot: async () => {
      const snapshot = await catalog.refresh()
      return { snapshot: jsonSafe({ ...snapshot, discovery: discoveryStatus, discoveryBlockReason, classifier: jobRouting.classifier.status() }), providerIDs: await catalog.listProviderIDs() }
    },
  })
  const disposeKnowledgeTool = await registerNativeCatalogKnowledgeTool(ctx, knowledgeStore,
    agentID => agentID === "momo-catalog-researcher" && activeOwnedIDs.has(agentID),
    async (model, sessionID) => {
      const task = (await repository.list()).find(item => item.sessionID === sessionID && item.maintenance)
      if (task) {
        const assignment = (await maintenance.list()).find(item => item.taskID === task.id && item.status === "running")
        if (!assignment || !sameModel(assignment.model, model)) throw new Error("Outside assigned catalog research target")
      }
      const facts = catalog.snapshot().models.find(item => sameModel(item, model))
      if (hasPublishedDescription(facts) || hasUsableModelKnowledge(await catalog.knowledge.get(model))) {
        throw new Error("Catalog description is already covered")
      }
    })
  const routingProfileRpc = await registerRoutingProfileRpc(ctx, { profiles, assistant, catalog, manager: managerConfig.jev, controls, admission, router })
  let disposed = false
  const iterator = ctx.event.subscribe()[Symbol.asyncIterator]()
  let eventQueue = Promise.resolve()
  const eventLoop = (async () => {
    while (!disposed) {
      const next = await iterator.next()
      if (next.done) break
      const event = next.value
      eventQueue = eventQueue.then(async () => {
        const isFormEvent = event.type === "form.created" || event.type === "form.replied"
        const wasHandled = isFormEvent ? await sessionRuntime.onFormEvent(event) : false
        if (wasHandled) return
        const mapped = mapV2TaskEvent(event)
        if (mapped) {
          await nativeEngine.onEvent(mapped)
          if (["execution.succeeded", "execution.failed", "execution.interrupted"].includes(mapped.type)) await maintenance.pump()
        }
      }).catch((error: unknown) => console.warn("momo native event handling failed", error))
    }
  })()
  await nativeEngine.reconcile()
  await router.recoverResearch()
  void maintenanceRunner.run().catch(error => console.warn("momo catalog discovery failed", error))
  jobRouting.classifier.start()
  const watchdog = setInterval(() => {
    void priceRegistry.refresh()
      void Promise.all([nativeEngine.checkWatchdogs(), nativeEngine.retryDeliveries(), maintenanceRunner.run()]).catch((error: unknown) => console.warn("momo native task recovery failed", error))
  }, 30_000)
  return {
    engine: nativeEngine,
    dispose: async () => {
      disposed = true
      clearInterval(watchdog)
      await priceRegistry.dispose()
      await maintenanceRunner.stop()
      await jobRouting.classifier.stop()
      await iterator.return?.()
      await eventLoop
      await toolRegistration.dispose()
      await rpcRegistration.dispose()
      await routingProfileRpc.dispose()
      await disposeKnowledgeTool()
      unregisterCatalog()
      unregisterAdvisorPool()
    },
  }
}

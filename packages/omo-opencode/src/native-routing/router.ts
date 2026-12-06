import { createHash } from "node:crypto"
import { createNativeJevAccountant, NativeJevAccountingPersistenceError } from "./jev-accountant"
import { randomUUID } from "node:crypto"
import type {
  NativeCandidate,
  NativeDispatchFact,
  NativeDecisionRecord,
  NativeJevAnswer,
  NativeJevRequest,
  NativeModelFacts,
  NativeModelRef,
  NativeOutcomeFact,
  NativeResearchContext,
  NativeRole,
  NativeRouteInput,
  NativeRouteResult,
  NativeRouterDeps,
} from "./types"
import { candidateFrom, rankUncertainCandidates, refKey, sameModel } from "./candidate-ranking"
import { isJevAnswer } from "./jev-answer-validation"
import { nativeJevFailureAdmission, nativeJevFailureEvidence, nativeJevFailureNotSent } from "./jev-adapter"
import { allowedRoles, validateInput } from "./role-policy"
import { openAIDecisionModel } from "./openai-decisions"
import { workerPriceCeiling, workerReplacementCandidates } from "./worker-replacement-policy"
import { topologyFromFailure } from "./topology-failure"

const departmentRole = (role: NativeRole): boolean => role === "planner" || role === "executor" || role === "reviewer"

export function createNativeRouter(deps: NativeRouterDeps) {
  const config = deps.config ?? {}
  const threshold = config.confidenceThreshold ?? 0.75
  const breakerLimit = config.breakerFailures ?? 3
  const breakerCooldownMs = config.breakerCooldownMs ?? 600_000
  const now = config.now ?? Date.now
  const createId = config.createId ?? randomUUID
  let loaded = false
  let loadPromise: Promise<void> | undefined
  let consecutiveFailures = 0
  let openUntil = 0
  const accountant = deps.accountant ?? createNativeJevAccountant({ store: deps.store, monthlyBudgetUsd: config.monthlyBudgetUsd, now })
  const researchQueued = new Map<string, Promise<void>>()
  const byDecision = new Map<string, NativeDecisionRecord>()
  const inflightRoutes = new Map<string, { input: NativeRouteInput; promise: Promise<NativeRouteResult> }>()
  let mutationQueue = Promise.resolve()
  let jevQueue = Promise.resolve()

  function advisorModels(): readonly NativeModelRef[] {
    return config.getAdvisorModels?.() ?? config.advisorModels ?? []
  }

  const exclusive = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = mutationQueue.then(operation, operation)
    mutationQueue = next.then(() => undefined, () => undefined)
    return next
  }

  const serialJev = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = jevQueue.then(operation, operation)
    jevQueue = next.then(() => undefined, () => undefined)
    return next
  }

  function ensureLoaded(): Promise<void> {
    if (loaded) return Promise.resolve()
    if (!loadPromise) {
      loadPromise = deps.store.load().then((loadedRecords) => {
        for (const record of loadedRecords) {
          if (record.type === "decision") byDecision.set(record.decisionId, record)
          else if (record.type === "breaker") {
            consecutiveFailures = record.consecutiveFailures
            openUntil = record.openUntil
          }
        }
        loaded = true
      }).catch((error) => {
        loadPromise = undefined
        throw error
      })
    }
    return loadPromise
  }

  async function persistBreaker(): Promise<void> {
    const breaker = { version: 1 as const, type: "breaker" as const, consecutiveFailures, openUntil }
    await deps.store.append(breaker)
  }

  async function snapshot(input: NativeRouteInput): Promise<NativeCandidate[]> {
    const revisionRole = input.revisionOfTaskID && input.sourceDecisionID ? byDecision.get(input.sourceDecisionID)?.selected?.role : undefined
    const roles = revisionRole ? allowedRoles(input).filter(role => role === revisionRole) : allowedRoles(input)
    const advisorConsultation = input.kind === "consultation"
    if (advisorConsultation && advisorModels().length === 0) return []
    const catalogFacts = await deps.catalog.listAvailable()
    const permitted: NativeModelFacts[] = []
    for (const facts of catalogFacts) {
      if (!facts.available || !await deps.pool.isAllowed(facts)) continue
      if (facts.toolCall === false || (facts.type !== undefined && facts.type !== "chat")) continue
      if (input.requiredContextLength !== undefined && facts.contextLength !== undefined && facts.contextLength < input.requiredContextLength) continue
      if (input.requiredContextLength !== undefined && facts.contextLength === undefined) continue
      if (input.requiredCapabilities?.some((capability) => !facts.capabilities?.includes(capability))) continue
      if (advisorConsultation) {
        if (input.excludedAdvisors?.some(model => sameModel(model, facts))) continue
        if (!advisorModels().some((model) => sameModel(model, facts))) continue
        if (deps.pool.isConsultationAllowed && !await deps.pool.isConsultationAllowed(facts)) continue
      }
      permitted.push(facts)
    }
    const candidates: NativeCandidate[] = []
    for (const facts of permitted) {
      const knowledge = await deps.knowledge.get(facts)
      const explicitKnowledge = knowledge ?? { model: { providerID: facts.providerID, id: facts.id }, known: false }
      for (const role of roles) candidates.push(candidateFrom(facts, role, explicitKnowledge))
    }
    return candidates
  }

  function queueResearch(model: NativeModelRef, context: NativeResearchContext): Promise<void> {
    const key = refKey(model)
    const pending = researchQueued.get(key)
    if (pending) return pending
    if (!deps.knowledge.research) return Promise.resolve()
    const queued = Promise.resolve()
      .then(() => deps.knowledge.research?.(model, context))
      .catch((error) => {
        researchQueued.delete(key)
        if (deps.knowledge.researchFailed) deps.knowledge.researchFailed(model, error, context)
        else if (deps.onError) deps.onError(`knowledge research failed for ${key}`, error)
        else console.error(`[native-routing] knowledge research failed for ${key}`, error)
      })
    researchQueued.set(key, queued)
    return queued
  }

  async function recoverResearch(): Promise<void> {
    await ensureLoaded()
    for (const record of byDecision.values()) {
      if (!record.selected?.taskId || !record.selected.sessionId || record.selected.role === "catalog-researcher") continue
      const model = record.selected.model
      if ((await deps.knowledge.get(model))?.known) continue
      const { rootSessionID, parentSessionID, parentRole } = record.request.input
      await queueResearch(model, { decisionId: record.decisionId, rootSessionID, parentSessionID, parentRole })
    }
  }

  function requestFor(input: NativeRouteInput, decisionId: string, candidates: readonly NativeCandidate[], outcomes: readonly NativeOutcomeFact[]): NativeJevRequest {
    const knownFacts = new Map<string, NativeCandidate["knowledge"]>()
    for (const candidate of candidates) knownFacts.set(refKey(candidate.model), candidate.knowledge)
    return {
      decisionId,
      input,
      allowedRoles: allowedRoles(input),
      candidates,
      knowledge: [...knownFacts.values()],
      outcomes,
      instructions: "Choose the least expensive model that is demonstrably adequate for the full task. Consider all connected candidates: free models for trivial work, retain sufficiently capable premium options. Unknown prices are unknown, never free. Unknown abilities are unverified. Respect task-vs-consultation kind and role/depth constraints. Select lane=department only when a planner, executor, or reviewer lead should coordinate worker children; otherwise use direct. Candidate keys are role|providerID/modelID. Return probabilities over plausible candidate keys." + (input.kind === "consultation" ? " For advice, match the decision and requested perspective to documented reasoning or domain capabilities and advisory outcomes. Price does not establish capability." : ""),
    }
  }

  function makeRecord(request: ReturnType<typeof requestFor>, status: NativeDecisionRecord["status"], reason?: string, answer?: NativeJevAnswer, probabilities?: Readonly<Record<string, number>>): NativeDecisionRecord {
    const capturedAt = new Date(now()).toISOString()
    return {
      version: 1,
      type: "decision",
      decisionId: request.decisionId,
      jevCallId: `routing:${request.decisionId}`,
      createdAt: capturedAt,
      request,
      candidateSnapshots: [{ capturedAt, source: "initial", candidates: request.candidates }],
      jevAnswer: answer,
      jevAttempted: answer ? true : undefined,
      jevUsage: accountant.receipt(`routing:${request.decisionId}`)?.usage,
      probabilities,
      status,
      reason,
      topologyDecision: request.input.topology ? { lane: request.input.topology, source: "caller", rationale: "Caller requested ownership topology for the full objective." } : undefined,
    }
  }

  async function saveNew(record: NativeDecisionRecord): Promise<void> {
    await deps.store.append(record)
    byDecision.set(record.decisionId, record)
  }

  async function setRecord(record: NativeDecisionRecord): Promise<void> {
    await deps.store.append(record)
    byDecision.set(record.decisionId, record)
  }

  function sameBrief(left: NativeRouteInput, right: NativeRouteInput): boolean {
    return left.prompt === right.prompt && left.scope === right.scope && left.acceptance === right.acceptance &&
      left.topology === right.topology &&
      left.parentRole === right.parentRole && left.rootSessionID === right.rootSessionID &&
      left.parentSessionID === right.parentSessionID && left.kind === right.kind &&
      left.requiredRole === right.requiredRole &&
      left.revisionOfTaskID === right.revisionOfTaskID && left.sourceDecisionID === right.sourceDecisionID &&
      JSON.stringify(left.excludedAdvisors ?? []) === JSON.stringify(right.excludedAdvisors ?? []) &&
      left.requiredContextLength === right.requiredContextLength &&
      JSON.stringify(left.requiredCapabilities ?? []) === JSON.stringify(right.requiredCapabilities ?? [])
  }

  function routeResult(record: NativeDecisionRecord): NativeRouteResult {
    if (record.status === "unavailable") return {
      kind: "unavailable", decisionId: record.decisionId, reason: record.reason ?? "no eligible available models",
    }
    if (record.selected && record.status !== "awaiting_selection") return {
      kind: "selected", decisionId: record.decisionId, role: record.selected.role, model: record.selected.model,
      ...(record.selected.variant ? { variant: record.selected.variant } : {}),
      topology: record.topologyDecision?.lane, rationale: record.topologyDecision?.rationale,
    }
    return {
      kind: "awaiting_selection",
      decisionId: record.decisionId,
      reason: record.reason ?? "routing decision is awaiting caller selection",
      candidates: record.choiceCandidates ?? record.request.candidates,
      topology: record.topologyDecision?.lane, rationale: record.topologyDecision?.rationale ?? (record.request.input.kind === "task" && record.request.input.parentRole === "orchestrator" ? "Objective topology is unknown; caller must choose ownership." : undefined),
    }
  }

  async function route(input: NativeRouteInput): Promise<NativeRouteResult> {
    await ensureLoaded()
    const invalid = validateInput(input)
    if (invalid) return { kind: "unavailable", reason: invalid }
    if (input.revisionOfTaskID !== undefined || input.sourceDecisionID !== undefined && input.topology === "department") {
      const source = input.sourceDecisionID ? byDecision.get(input.sourceDecisionID) : undefined
      if (!source?.selected?.taskId || !input.revisionOfTaskID || source.selected.taskId !== input.revisionOfTaskID ||
          !departmentRole(source.selected.role) || input.topology !== "department" || input.requiredRole !== undefined ||
          source.request.input.rootSessionID !== input.rootSessionID ||
          source.request.input.parentSessionID !== input.parentSessionID || source.request.input.kind !== "task") {
        return { kind: "unavailable", reason: "department revision requires a matching dispatched source assignment in the same root" }
      }
    }
    const decisionId = input.decisionId ?? createId()
    const inflight = inflightRoutes.get(decisionId)
    if (inflight) {
      if (!sameBrief(input, inflight.input)) throw new Error("routing decision id is already in use by a different task brief or owner")
      return inflight.promise
    }
    const promise = routeOnce({ ...input, decisionId }, decisionId)
    inflightRoutes.set(decisionId, { input, promise })
    try {
      return await promise
    } finally {
      inflightRoutes.delete(decisionId)
    }
  }

  async function routeOnce(input: NativeRouteInput, decisionId: string): Promise<NativeRouteResult> {
    const existing = byDecision.get(decisionId)
    if (existing) {
      if (!sameBrief(input, existing.request.input)) throw new Error("routing decision id is already in use by a different task brief or owner")
      return routeResult(existing)
    }
    const candidates = await snapshot(input)
    if (candidates.length === 0) {
      const reason = input.excludedAdvisors ? "consultation pool has no distinct eligible available advisor" : input.kind === "consultation" ? "consultation pool has no eligible available models" : "no eligible available models"
      const request = requestFor(input, decisionId, candidates, await deps.outcomes.list())
      await saveNew(makeRecord(request, "unavailable", reason))
      return { kind: "unavailable", decisionId, reason }
    }
    const request = requestFor(input, decisionId, candidates, await deps.outcomes.list())
    const policy = deps.decision?.current()
    if (policy?.kind === "manual" || policy?.kind === "chat") {
      const pending = { ...makeRecord(request, "awaiting_selection", policy.kind === "manual" ? "Active profile uses caller selection" : "Routing decision is pending or was interrupted"), jevCallId: undefined }
      await saveNew(pending)
      if (policy.kind === "manual") return routeResult(pending)
      return chooseWithoutJev(pending, [policy.model, policy.fallback], "Chat decision unavailable")
    }
    const openAI = policy?.kind === "openai-decisions"
    const label = openAI ? "OpenAI Decisions" : "Jev"
    const backend = openAI ? deps.openAIDecisions : deps.jev
    const backup = policy?.kind === "jev" ? policy.fallback : undefined
    const decisionModel = openAI ? openAIDecisionModel : undefined
    const pending = { ...makeRecord(request, "awaiting_selection", `${label} decision is pending or was interrupted`), decisionModel, choiceCandidates: candidates }
    await saveNew(pending)
    if (!backend) {
      const reason = `${label} backend is unavailable; caller selection required`
      await setRecord({ ...pending, reason })
      return { kind: "awaiting_selection", decisionId, reason, candidates }
    }
    try { await backend.prepare?.(request) }
    catch (error) {
      if (error instanceof NativeJevAccountingPersistenceError) throw error
      const reason = `jev catalog preparation unavailable: ${error instanceof Error ? error.message : String(error)}`
      await setRecord({ ...pending, reason, jevFailure: { message: reason } })
      if (policy?.kind === "jev") return chooseWithoutJev(byDecision.get(decisionId) ?? pending, [backup], reason)
      return { kind: "awaiting_selection", decisionId, reason, candidates, topology: input.topology, rationale: pending.topologyDecision?.rationale }
    }
    const failureReason = (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      if (message === "jev monthly budget cap reached" || message.startsWith("jev monthly spend is unknown")) {
        return openAI ? "Decision budget reached or spend is unknown; caller selection required" : message
      }
      if (message === "jev circuit breaker is open") return message
      return `${openAI ? label : "jev"} unavailable: ${message}`
    }
    const jevResult = await serialJev(async (): Promise<{ answer?: NativeJevAnswer; rawResponse?: unknown; failure?: unknown }> => {
      if (!openAI && now() < openUntil) return { failure: new Error("jev circuit breaker is open") }
      let rawResponse: unknown
      let billing: NativeJevAnswer["usage"]
      try {
        const audited = await accountant.run({ callId: `routing:${decisionId}`, purpose: "routing", billingBinding: backend.billingBinding, inputDigest: createHash("sha256").update(JSON.stringify(request)).digest("hex") }, audit => backend.choose(request, audit))
        rawResponse = audited.value
        billing = audited.receipt.usage
        if (!isJevAnswer(rawResponse, candidates)) throw new Error(`malformed ${label} response`)
        if (!openAI) {
          consecutiveFailures = 0
          openUntil = 0
          await persistBreaker()
        }
        await setRecord({ ...pending, jevAttempted: true, jevUsage: billing, jevAnswer: rawResponse, reason: `${label} response captured; validating current availability` })
        return { answer: rawResponse }
      } catch (failure) {
        if (failure instanceof NativeJevAccountingPersistenceError) throw failure
        const receipt = accountant.receipt(`routing:${decisionId}`)
        billing = receipt?.usage
        const notSent = receipt?.status === "not_sent" || !receipt && nativeJevFailureNotSent(failure)
        if (!openAI && !notSent && !nativeJevFailureAdmission(failure)) {
          consecutiveFailures += 1
          if (consecutiveFailures >= breakerLimit) openUntil = now() + breakerCooldownMs
          await persistBreaker()
        }
        const recovered = topologyFromFailure(failure)
        const lane = input.topology ?? recovered?.lane
        const topologyDecision = lane ? { lane, source: input.topology ? "caller" as const : "jev" as const, confidence: recovered?.confidence, rationale: input.topology ? "Caller requested ownership topology for the full objective." : recovered?.rationale } : undefined
        const live = await snapshot(input)
        const choices = lane ? live.filter(item => lane === "department" ? departmentRole(item.role) : !departmentRole(item.role)) : live
        const reason = failureReason(failure)
        rawResponse = nativeJevFailureEvidence(failure) ?? rawResponse
        await setRecord({ ...pending, jevAttempted: !notSent, jevUsage: billing, reason, topologyDecision, choiceCandidates: choices, jevFailure: { message: reason, rawResponse } })
        return { failure, rawResponse }
      }
    })
    if (!jevResult.answer) {
      let record = byDecision.get(decisionId) ?? pending
      if (!record.jevFailure) {
        const reason = failureReason(jevResult.failure)
        record = { ...record, reason, jevFailure: { message: reason, rawResponse: jevResult.rawResponse } }
        await setRecord(record)
      }
      const choices = record.choiceCandidates ?? candidates
      if (!choices.length) {
        const reason = `no eligible available ${record.topologyDecision?.lane ?? "task"} candidates after ${label} routing`
        await setRecord({ ...record, status: "unavailable", reason })
        return { kind: "unavailable", decisionId, reason }
      }
      if (policy?.kind === "jev") return chooseWithoutJev(record, [backup], record.reason ?? "Jev unavailable")
      return { kind: "awaiting_selection", decisionId, reason: record.reason ?? `${label} unavailable`, candidates: choices, topology: record.topologyDecision?.lane, rationale: record.topologyDecision?.rationale ?? (input.kind === "task" && input.parentRole === "orchestrator" ? "Objective topology is unknown; caller must choose ownership." : undefined) }
    }
    const answer = jevResult.answer
    const topology = input.topology ?? (input.parentRole === "orchestrator" && input.kind === "task" ? answer.lane : undefined)
    const topologyDecision = topology ? { lane: topology, source: input.topology ? "caller" as const : openAI ? "openai-decisions" as const : "jev" as const, confidence: answer.laneConfidence, rationale: input.topology ? "Caller requested ownership topology for the full objective." : answer.topologyRationale } : undefined
    const refreshedCandidates = await snapshot(input)
    const topologyCandidates = topology ? refreshedCandidates.filter(item => topology === "department" ? departmentRole(item.role) : !departmentRole(item.role)) : refreshedCandidates
    const candidate = topologyCandidates.find((item) => item.role === answer.role && sameModel(item.model, answer.model))
    const candidateSnapshots = [...pending.candidateSnapshots, {
      capturedAt: new Date(now()).toISOString(), source: openAI ? "post-openai-decisions-revalidation" as const : "post-jev-revalidation" as const,
      candidates: topologyCandidates,
    }]
    if (!topologyCandidates.length) {
      const reason = `no eligible available ${topology ?? "task"} candidates after ${label} routing`
      await setRecord({ ...makeRecord(request, "unavailable", reason, answer, answer.probabilities), topologyDecision, decisionModel, candidateSnapshots })
      return { kind: "unavailable", decisionId, reason }
    }

    const probabilities = answer.probabilities ?? {}
    const validConfidence = Number.isFinite(answer.confidence) && answer.confidence >= 0 && answer.confidence <= 1
    const confidence = Math.min(answer.confidence, answer.laneConfidence ?? answer.confidence)
    const expectedLane = candidate && departmentRole(candidate.role) ? "department" : "direct"
    const decisionValid = candidate && validConfidence && Number.isFinite(confidence) && confidence >= 0 && confidence <= 1 && allowedRoles(input).includes(candidate.role) &&
      (input.requiredRole !== undefined ? answer.role === input.requiredRole : input.kind !== "consultation" ? answer.role !== "advisor" : answer.role === "advisor") &&
      answer.lane === expectedLane
    if (!decisionValid || confidence < threshold) {
      const uncertain = rankUncertainCandidates(topologyCandidates, probabilities)
      const backendName = openAI ? label : "jev"
      const reason = !decisionValid ? `${backendName} returned an ineligible candidate` : `${backendName} confidence ${confidence.toFixed(3)} is below ${threshold}`
      const choices = uncertain.length ? uncertain : topologyCandidates.slice(0, 3)
      const record = { ...makeRecord(request, "awaiting_selection", reason, answer, probabilities), decisionModel, topologyDecision, candidateSnapshots, choiceCandidates: choices }
      await setRecord(record)
      return { kind: "awaiting_selection", decisionId, reason, candidates: choices, topology, rationale: topologyDecision?.rationale }
    }

    if (!candidate) {
      const record = { ...makeRecord(request, "awaiting_selection", `selected model became unavailable during ${label} routing`, answer, probabilities), decisionModel, topologyDecision, candidateSnapshots, choiceCandidates: topologyCandidates }
      await setRecord(record)
      return { kind: "awaiting_selection", decisionId, reason: record.reason ?? "candidate unavailable", candidates: topologyCandidates, topology, rationale: topologyDecision?.rationale }
    }
    const record = { ...makeRecord(request, "selected", undefined, answer, probabilities), decisionModel, topologyDecision, candidateSnapshots, selected: { role: candidate.role, model: candidate.model, by: openAI ? "openai-decisions" as const : "jev" as const } }
    await setRecord(record)
    // Commit a usable route before the optional paid request. A crash in
    // stage two recovers that default rather than replaying either POST.
    const chooseEffort = openAI && candidate.role !== "catalog-researcher" && backend.chooseEffort
    const variants = candidate.facts.reasoningVariants
    if (chooseEffort && variants?.length) {
      try {
        const inputDigest = createHash("sha256").update(JSON.stringify([input, candidate.role, candidate.model, variants])).digest("hex")
        const variant = (await accountant.run({ callId: `effort:${decisionId}`, purpose: "effort", billingBinding: backend.billingBinding, inputDigest },
          audit => chooseEffort(request, candidate, threshold, audit))).value
        if (variant && variants.includes(variant)) {
          const selected = { ...record, selected: { ...record.selected, variant } }
          await setRecord(selected)
          return routeResult(selected)
        }
      } catch (error) {
        // The default selection was persisted before any optional work.
        if (error instanceof NativeJevAccountingPersistenceError) deps.onError?.("effort accounting persistence uncertain", error)
      }
    }
    return routeResult(record)
  }

  async function chooseWithoutJev(
    pending: NativeDecisionRecord, models: readonly (NativeModelRef | undefined)[], reason: string,
  ): Promise<NativeRouteResult> {
    const { request, decisionId } = pending
    let topologyDecision = pending.topologyDecision
    const rootTask = request.input.kind === "task" && request.input.parentRole === "orchestrator" && request.input.requiredRole === undefined
    const withinTopology = (item: NativeCandidate) => topologyDecision?.lane === undefined || (topologyDecision.lane === "department" ? departmentRole(item.role) : !departmentRole(item.role))
    let choices = (await snapshot(request.input)).filter(withinTopology)
    let selection: NativeCandidate | undefined
    let decisionModel: NativeModelRef | undefined
    let decisionRationale: string | undefined
    if (choices.length === 1) selection = choices[0]
    const tried: NativeModelRef[] = []
    for (const model of models) {
      if (selection || !choices.length || !model || tried.some(previous => sameModel(previous, model))) continue
      tried.push(model)
      if (!deps.decision) break
      try {
        const answer = await deps.decision.choose(model, { ...request, candidates: choices })
        if (rootTask && !topologyDecision && answer?.topology) {
          topologyDecision = { lane: answer.topology, source: "chat" as const, confidence: answer.topologyConfidence, rationale: answer.topologyRationale ?? answer.rationale }
          choices = choices.filter(withinTopology)
        }
        if (rootTask && !topologyDecision) { reason = "Chat objective topology is unknown; caller selection required"; continue }
        if (topologyDecision?.source === "chat" && (topologyDecision.confidence === undefined || !Number.isFinite(topologyDecision.confidence) || topologyDecision.confidence < threshold || topologyDecision.confidence > 1)) {
          reason = "Chat objective topology has low confidence; caller selection required"
          break
        }
        if (!answer?.candidate) { reason = "Decision model deferred to caller selection"; break }
        const offered = choices.some(item => item.role === answer.candidate?.role && sameModel(item.model, answer.candidate.model))
        choices = (await snapshot(request.input)).filter(withinTopology)
        selection = offered ? choices.find(item => item.role === answer.candidate?.role && sameModel(item.model, answer.candidate.model)) : undefined
        if (!selection) { reason = "Decision candidate is no longer eligible"; continue }
        decisionModel = model
        decisionRationale = answer.rationale
      } catch (error) {
        reason = error instanceof Error ? error.message : "Decision model request failed"
      }
    }
    const refreshed = {
      ...pending, decisionModel, decisionRationale, topologyDecision,
      candidateSnapshots: [...pending.candidateSnapshots, { capturedAt: new Date(now()).toISOString(), source: "selection-revalidation" as const, candidates: choices }],
      choiceCandidates: choices,
    }
    if (selection) {
      const selected = { role: selection.role, model: selection.model, by: decisionModel ? "chat" as const : "runtime" as const }
      await setRecord({ ...refreshed, status: "selected", reason: undefined, selected })
      return { kind: "selected", decisionId, role: selected.role, model: selected.model, topology: topologyDecision?.lane, rationale: topologyDecision?.rationale }
    }
    if (!choices.length) {
      reason = "no eligible available models"
      await setRecord({ ...refreshed, status: "unavailable", reason })
      return { kind: "unavailable", decisionId, reason }
    }
    await setRecord({ ...refreshed, reason })
    return { kind: "awaiting_selection", decisionId, reason, candidates: choices, topology: topologyDecision?.lane, rationale: topologyDecision?.rationale }
  }

  async function select(decisionId: string, modelRef: NativeModelRef, role: NativeRole, callerSessionID: string): Promise<NativeRouteResult> {
    return exclusive(async () => {
      await ensureLoaded()
      const record = byDecision.get(decisionId)
      if (!record) return { kind: "unavailable", reason: "routing decision does not exist" }
      if (record.request.input.parentSessionID !== callerSessionID) return { kind: "unavailable", reason: "caller does not own this routing decision" }
      if (record.status !== "awaiting_selection") return { kind: "unavailable", reason: "routing decision is no longer awaiting selection" }
      const refreshedCandidates = (await snapshot(record.request.input)).filter(item => record.topologyDecision?.lane === undefined || (record.topologyDecision.lane === "department" ? departmentRole(item.role) : !departmentRole(item.role)))
      const offered = record.choiceCandidates ?? record.request.candidates
      const presentedCandidates = refreshedCandidates.filter((candidate) => offered.some((option) =>
        option.role === candidate.role && sameModel(option.model, candidate.model)))
      const choices = presentedCandidates.length > 0 ? presentedCandidates : refreshedCandidates
      const snapshots = [...record.candidateSnapshots, { capturedAt: new Date(now()).toISOString(), source: "selection-revalidation" as const, candidates: choices }]
      const candidate = offered.some((option) => option.role === role && sameModel(option.model, modelRef))
        ? choices.find((item) => item.role === role && sameModel(item.model, modelRef))
        : undefined
      if (!candidate) {
        if (choices.length === 0) return { kind: "unavailable", reason: "no eligible available models" }
        const refreshed = { ...record, candidateSnapshots: snapshots, choiceCandidates: choices, status: "awaiting_selection" as const, reason: "selection is not among the current offered candidates; choose from refreshed candidates" }
        await setRecord(refreshed)
        return { kind: "awaiting_selection", decisionId, reason: refreshed.reason ?? "selection unavailable", candidates: choices, topology: refreshed.topologyDecision?.lane, rationale: refreshed.topologyDecision?.rationale }
      }
      const topologyDecision = record.topologyDecision ?? (record.request.input.kind === "task" && record.request.input.parentRole === "orchestrator" && record.request.input.requiredRole === undefined
        ? { lane: departmentRole(role) ? "department" as const : "direct" as const, source: "caller" as const, rationale: "Caller selected ownership for the objective." }
        : undefined)
      const selected = { ...record, candidateSnapshots: snapshots, status: "selected" as const, selected: { role, model: candidate.model, by: "caller" as const }, topologyDecision, reason: undefined }
      await setRecord(selected)
      return { kind: "selected", decisionId, role, model: candidate.model, topology: selected.topologyDecision?.lane, rationale: selected.topologyDecision?.rationale }
    })
  }

  async function selectWorkerReplacement(input: {
    decisionId: string; taskID: string; sessionID: string; callerSessionID: string; excludeProvider: boolean; retryOriginal?: true
  }): Promise<NativeRouteResult> {
    return exclusive(async () => {
      await ensureLoaded()
      const origin = byDecision.get(input.decisionId)
      if (origin?.request.input.parentSessionID !== input.callerSessionID || origin.request.input.kind !== "task" ||
          origin.request.input.sourceDecisionID !== undefined || origin.selected?.role !== "worker" ||
          origin.selected.taskId !== input.taskID || origin.selected.sessionId !== input.sessionID) {
        return { kind: "unavailable", reason: "The failed worker attempt could not be matched to its recorded assignment." }
      }
      const decisionId = `${input.taskID}:worker-replacement`
      const scope = input.retryOriginal ? "retry_original" : input.excludeProvider ? "provider" : "model"
      const existing = byDecision.get(decisionId)
      if (existing) {
        if (existing.request.input.sourceDecisionID !== origin.decisionId || existing.request.input.parentSessionID !== input.callerSessionID ||
            existing.workerReplacementScope !== scope) {
          throw new Error("Worker replacement decision belongs to another assignment")
        }
        return routeResult(existing)
      }
      const route = { ...origin.request.input, decisionId, sourceDecisionID: origin.decisionId, requiredRole: "worker" as const }
      const candidates = workerReplacementCandidates(origin, await snapshot(route), scope)
      const candidate = candidates[0]
      if (!candidate) return {
        kind: "unavailable",
        reason: input.retryOriginal
          ? "The original worker model is still unavailable or exceeds the recorded rates."
          : "No other available worker model in the active pool meets the original assignment's pricing and capability requirements.",
      }
      const request = { ...requestFor(route, decisionId, candidates, []), instructions: "Runtime continuity preserves the original role and price ceiling." }
      await saveNew({
        ...makeRecord(request, "selected"),
        jevCallId: undefined,
        workerReplacementScope: scope,
        selected: { role: "worker", model: candidate.model, by: "runtime" },
      })
      return { kind: "selected", decisionId, role: "worker", model: candidate.model }
    })
  }

  async function revalidateSelected(decisionId: string, callerSessionID: string): Promise<NativeRouteResult> {
    return exclusive(async () => {
      await ensureLoaded()
      const record = byDecision.get(decisionId)
      if (!record || record.request.input.parentSessionID !== callerSessionID) return { kind: "unavailable", reason: "caller does not own this routing decision" }
      if (record.status !== "selected" || !record.selected) return { kind: "unavailable", reason: "routing decision is not selected" }
      const live = (await snapshot(record.request.input)).filter(item => record.topologyDecision?.lane === undefined || (record.topologyDecision.lane === "department" ? departmentRole(item.role) : !departmentRole(item.role)))
      const choices = eligibleForRecordedDecision(record, live)
      const snapshots = [...record.candidateSnapshots, { capturedAt: new Date(now()).toISOString(), source: "selection-revalidation" as const, candidates: choices }]
      const candidate = choices.find((item) => item.role === record.selected?.role && sameModel(item.model, record.selected.model))
      if (candidate) {
        const prior = record.selected.variant
        const stillOffered = prior !== undefined && candidate.facts.reasoningVariants?.includes(prior)
        const variant = record.selected.sessionId || stillOffered ? prior : undefined
        const refreshed = { ...record, candidateSnapshots: snapshots, selected: { ...record.selected, variant } }
        await setRecord(refreshed)
        return routeResult(refreshed)
      }
      if (choices.length === 0) {
        await setRecord({ ...record, status: "awaiting_selection", candidateSnapshots: snapshots, reason: "selected model is unavailable and no eligible models remain" })
        return { kind: "unavailable", reason: "no eligible available models" }
      }
      const refreshed = { ...record, status: "awaiting_selection" as const, candidateSnapshots: snapshots, reason: "selected model is no longer available; choose from refreshed candidates" }
      await setRecord(refreshed)
      return { kind: "awaiting_selection", decisionId, reason: refreshed.reason, candidates: choices, topology: refreshed.topologyDecision?.lane, rationale: refreshed.topologyDecision?.rationale }
    })
  }

  async function bindResearch(input: NativeRouteInput, model: NativeModelRef): Promise<NativeRouteResult> {
    return exclusive(async () => {
      await ensureLoaded()
      if (input.requiredRole !== "catalog-researcher" || input.parentRole !== "orchestrator" || input.rootSessionID !== input.parentSessionID || input.kind !== "task") return { kind: "unavailable", reason: "explicit maintenance binding requires root catalog research" }
      const origin = input.sourceDecisionID ? byDecision.get(input.sourceDecisionID) : undefined
      const fromDispatch = Boolean(origin?.selected?.taskId && origin.request.input.rootSessionID === input.rootSessionID && origin.selected.role !== "catalog-researcher")
      const fromDiscovery = !fromDispatch && await deps.authorizeCatalogResearch?.(input) === true
      if (!fromDispatch && !fromDiscovery) return { kind: "unavailable", reason: "maintenance requires a dispatched source decision in the same root or a verified catalog discovery root" }
      const decisionId = input.decisionId ?? createId()
      const existing = byDecision.get(decisionId)
      if (existing) {
        if (!sameBrief(input, existing.request.input) || !existing.selected || !sameModel(existing.selected.model, model)) throw new Error("maintenance decision already belongs to another binding")
        return routeResult(existing)
      }
      const candidates = await snapshot(input)
      const candidate = candidates.find((item) => item.role === "catalog-researcher" && sameModel(item.model, model))
      const request = { ...requestFor(input, decisionId, candidates, await deps.outcomes.list()), instructions: "Current catalog maintenance policy binds the executor; no Jev model selection was requested." }
      if (!candidate) { await saveNew(makeRecord(request, "unavailable", "configured maintenance executor is ineligible")); return { kind: "unavailable", decisionId, reason: "configured maintenance executor is ineligible" } }
      await saveNew({ ...makeRecord(request, "selected", fromDiscovery ? "verified catalog discovery binding" : "explicit catalog.research_executor binding"), selected: { role: "catalog-researcher", model: candidate.model, by: fromDiscovery ? "runtime" : "caller" } })
      return { kind: "selected", decisionId, role: "catalog-researcher", model: candidate.model }
    })
  }

  function eligibleForRecordedDecision(record: NativeDecisionRecord, live: NativeCandidate[]): NativeCandidate[] {
    if (record.workerReplacementScope === undefined) return live
    const source = record.request.input.sourceDecisionID
    const origin = source ? byDecision.get(source) : undefined
    return origin ? workerReplacementCandidates(origin, live, record.workerReplacementScope) : []
  }

  async function recordDispatch(decisionId: string, dispatch: NativeDispatchFact, callerSessionID: string): Promise<void> {
    await exclusive(async () => {
      await ensureLoaded()
      const record = byDecision.get(decisionId)
      if (!record || record.request.input.parentSessionID !== callerSessionID) throw new Error("caller does not own this routing decision")
      if (record.status !== "selected") throw new Error("routing decision has no selected dispatch")
      if (!record.selected || record.selected.role !== dispatch.role || !sameModel(record.selected.model, dispatch.model)) throw new Error("actual dispatch does not match the selected role and model")
      if (record.selected.taskId || record.selected.sessionId) {
        if (record.selected.taskId === dispatch.taskId && record.selected.sessionId === dispatch.sessionId) return
        throw new Error("routing decision is already assigned to another task or session")
      }
      const fresh = eligibleForRecordedDecision(record, await snapshot(record.request.input))
      const candidate = fresh.find(item => item.role === dispatch.role && sameModel(item.model, dispatch.model))
      if (!candidate) throw new Error("selected candidate is no longer available")
      await setRecord({
        ...record,
        workerPriceCeilingUsd: record.workerReplacementScope === undefined ? workerPriceCeiling(record, candidate) : undefined,
        selected: { ...record.selected, taskId: dispatch.taskId, sessionId: dispatch.sessionId },
      })
      if (dispatch.role !== "catalog-researcher" && !(await deps.knowledge.get(dispatch.model))?.known) void queueResearch(dispatch.model, { decisionId, rootSessionID: record.request.input.rootSessionID, parentSessionID: record.request.input.parentSessionID, parentRole: record.request.input.parentRole })
    })
  }

  async function recordOutcome(decisionId: string, outcome: NativeOutcomeFact, callerSessionID: string): Promise<void> {
    await exclusive(async () => {
      await ensureLoaded()
      const record = byDecision.get(decisionId)
      if (!record || record.request.input.parentSessionID !== callerSessionID) throw new Error("caller does not own this routing decision")
      if (outcome.provenance !== "runtime") throw new Error("outcomes must come from runtime task state")
      if (!record.selected || !sameModel(record.selected.model, outcome.model) || record.selected.role !== outcome.role ||
        outcome.taskKind !== record.request.input.kind ||
        outcome.taskId === undefined || outcome.sessionId === undefined ||
        record.selected.taskId !== outcome.taskId || record.selected.sessionId !== outcome.sessionId) {
        throw new Error("outcome must match the recorded actual dispatch")
      }
      await setRecord({ ...record, outcome: { ...outcome, verification: outcome.verification ?? "unknown" }, status: "completed" })
    })
  }

  async function exportLedger(): Promise<readonly string[]> {
    await ensureLoaded()
    return deps.store.exportLines()
  }

  async function status() {
    await ensureLoaded()
    const latest = [...byDecision.values()].reverse().find(record => record.selected?.role !== "catalog-researcher")
    return { jevRetryAt: openUntil > now() ? openUntil : undefined,
      lastDecision: latest ? { status: latest.status, reason: latest.reason?.slice(0, 240), selected: latest.selected } : undefined }
  }

  return { route, bindResearch, recoverResearch, select, selectWorkerReplacement, revalidateSelected, recordDispatch, recordOutcome, exportLedger, accountant, status }
}

export type NativeRouter = ReturnType<typeof createNativeRouter>

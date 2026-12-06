import { createHash } from "node:crypto"
import { createNativeJevAccountant, NativeJevAccountingPersistenceError } from "./jev-accountant"
import { randomUUID } from "node:crypto"
import type {
  NativeCandidate,
  NativeDispatchFact,
  NativeHostRequest,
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
import { candidateFrom, rankUncertainCandidates, refKey, sameAssignment, sameModel, supportsAssignment } from "./candidate-ranking"
import { isJevAnswer } from "./jev-answer-validation"
import { nativeJevFailureAdmission, nativeJevFailureEvidence, nativeJevFailureNotSent, nativeJevNoSelection } from "./jev-adapter"
import { allowedRoles, validateInput } from "./role-policy"
import { workerPriceCeiling, workerReplacementCandidates } from "./worker-replacement-policy"
import { topologyFromFailure } from "./topology-failure"
import { assessedTransportFailure, isAssessedTransport, NativeAssessedTransportError, transportChanged, transportUnavailable } from "./assessed-transport"

const departmentRole = (role: NativeRole): boolean => role === "planner" || role === "executor" || role === "reviewer"

export function createNativeRouter(deps: NativeRouterDeps) {
  const config = deps.config ?? {}
  const threshold = config.confidenceThreshold ?? 0.75
  const prospective = deps.jev.requiresProspectiveFit === true
  const breakerLimit = config.breakerFailures ?? 3
  const breakerCooldownMs = config.breakerCooldownMs ?? 600_000
  const now = config.now ?? Date.now
  const createId = config.createId ?? randomUUID
  const bindsTransport = deps.catalog.capturedTransport !== undefined || deps.catalog.readTransport !== undefined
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

  function activeRoles(input: NativeRouteInput): readonly NativeRole[] {
    const roles = allowedRoles(input)
    return config.disableCatalogResearch ? roles.filter(role => role !== "catalog-researcher") : roles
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
    const allowed = activeRoles(input)
    const installed = await deps.listOwnedRoles?.()
    const configuredRoles = installed ? allowed.filter(role => installed.has(role)) : allowed
    const roles = revisionRole ? configuredRoles.filter(role => role === revisionRole) : configuredRoles
    if (!roles.length) return []
    const advisorConsultation = input.kind === "consultation"
    if (advisorConsultation && advisorModels().length === 0) return []
    const catalogFacts = await deps.catalog.listAvailable()
    const permitted: NativeModelFacts[] = []
    for (const facts of catalogFacts) {
      if (!facts.available || !await deps.pool.isAllowed(facts)) continue
      if (facts.toolCall === false) continue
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

  async function checkTransport(expected: string | undefined, model: NativeModelRef, row?: NativeModelFacts, host?: NativeHostRequest) {
    if (!isAssessedTransport(expected)) return transportUnavailable
    if (row) {
      const captured = deps.catalog.capturedTransport?.(row)
      if (!isAssessedTransport(captured)) return transportUnavailable
      if (captured !== expected) return transportChanged
    }
    let live: string | undefined
    try { live = await deps.catalog.readTransport?.(model, host) }
    catch { return transportUnavailable }
    if (!isAssessedTransport(live)) return transportUnavailable
    if (live !== expected) return transportChanged
  }

  function queueResearch(model: NativeModelRef, context: NativeResearchContext): Promise<void> {
    const key = refKey(model)
    const pending = researchQueued.get(key)
    if (pending) return pending
    if (config.disableCatalogResearch || !deps.knowledge.research) return Promise.resolve()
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
      allowedRoles: [...new Set(candidates.map(candidate => candidate.role))],
      candidates,
      knowledge: [...knownFacts.values()],
      outcomes,
      instructions: "Choose the least expensive model that is demonstrably adequate for the full task. Consider all connected candidates: free models for trivial work, retain sufficiently capable premium options. Unknown prices are unknown, never free. Public reference prices are REFERENCE ONLY, not account cost or proof of free access. Unknown abilities are unverified. Use benchmark evidence only for its exact release, version, harness and metric; don't combine different scales or assume a score verifies task performance. Respect task-vs-consultation kind and role/depth constraints. Select lane=department only when a planner, executor, or reviewer lead should coordinate worker children; otherwise use direct. Candidate keys are role|providerID/modelID. Return probabilities over plausible candidate keys." + (input.kind === "consultation" ? " For advice, match the decision and requested perspective to documented reasoning or domain capabilities and advisory outcomes. Price does not establish capability." : ""),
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
    const pending = { ...makeRecord(request, "awaiting_selection", "Jev decision is pending or was interrupted"), jevCallId: `routing:${decisionId}`, choiceCandidates: candidates }
    await saveNew(pending)
    try { await deps.jev.prepare?.(request) }
    catch (error) {
      if (error instanceof NativeJevAccountingPersistenceError) throw error
      const reason = `jev catalog preparation unavailable: ${error instanceof Error ? error.message : String(error)}`
      await setRecord({ ...pending, reason, jevFailure: { message: reason } })
      return { kind: "awaiting_selection", decisionId, reason, candidates, topology: input.topology, rationale: pending.topologyDecision?.rationale }
    }
    const jevResult = await serialJev(async (): Promise<{ answer?: NativeJevAnswer; assessedTransport?: string; rawResponse?: unknown; failure?: unknown }> => {
      if (now() < openUntil) return { failure: new Error("jev circuit breaker is open") }
      let rawResponse: unknown
      let billing: NativeJevAnswer["usage"]
      try {
        let assessed: { candidate: NativeCandidate; transport: string } | undefined
        const audited = await accountant.run({ callId: `routing:${decisionId}`, purpose: "routing", billingBinding: deps.jev.billingBinding, inputDigest: createHash("sha256").update(JSON.stringify(request)).digest("hex") }, audit => deps.jev.choose(request, audit, bindsTransport ? async finalist => {
          const expected = deps.catalog.capturedTransport?.(finalist.facts)
          if (!isAssessedTransport(expected) || !candidates.includes(finalist)) throw new NativeAssessedTransportError(transportUnavailable)
          const reason = await checkTransport(expected, finalist.model)
          if (reason) throw new NativeAssessedTransportError(reason)
          assessed = { candidate: finalist, transport: expected }
          return expected
        } : undefined))
        rawResponse = audited.value
        billing = audited.receipt.usage
        if (!isJevAnswer(rawResponse, candidates)) throw new Error("malformed Jev response")
        consecutiveFailures = 0
        openUntil = 0
        await persistBreaker()
        const binding = assessed && assessed.candidate.role === rawResponse.role && sameModel(assessed.candidate.model, rawResponse.model)
          ? assessed.transport : undefined
        await setRecord({ ...pending, jevAttempted: true, jevUsage: billing, jevAnswer: rawResponse, assessedTransport: binding, reason: "Jev response captured; validating current availability" })
        return { answer: rawResponse, assessedTransport: binding }
      } catch (failure) {
        if (failure instanceof NativeJevAccountingPersistenceError) throw failure
        const receipt = accountant.receipt(`routing:${decisionId}`)
        billing = receipt?.usage
        const notSent = receipt?.status === "not_sent" || !receipt && nativeJevFailureNotSent(failure)
        const judgment = nativeJevNoSelection(failure)
        if (!notSent && !judgment && !nativeJevFailureAdmission(failure)) {
          consecutiveFailures += 1
          if (consecutiveFailures >= breakerLimit) openUntil = now() + breakerCooldownMs
          await persistBreaker()
        }
        const message = failure instanceof Error ? failure.message : String(failure)
        const bindingFailure = assessedTransportFailure(failure)
        const baseReason = judgment?.message ?? bindingFailure?.reason ?? (message === "jev monthly budget cap reached" || message === "jev circuit breaker is open" || message.startsWith("jev monthly spend is unknown") ? message : `jev unavailable: ${message}`)
        const recovered = topologyFromFailure(failure)
        const lane = input.topology ?? (!prospective && (recovered?.confidence ?? 0) >= threshold ? recovered?.lane : undefined)
        const topologyDecision = lane ? { lane, source: input.topology ? "caller" as const : "jev" as const, confidence: recovered?.confidence, rationale: input.topology ? "Caller requested ownership topology for the full objective." : recovered?.rationale } : undefined
        const live = await snapshot(input)
        const choices = lane ? live.filter(item => lane === "department" ? departmentRole(item.role) : !departmentRole(item.role)) : live
        const reason = baseReason
        rawResponse = nativeJevFailureEvidence(failure) ?? rawResponse
        await setRecord({ ...pending, jevAttempted: !notSent, jevUsage: billing, reason, topologyDecision, choiceCandidates: choices,
          candidateSnapshots: bindingFailure ? [...pending.candidateSnapshots, { capturedAt: new Date(now()).toISOString(), source: "post-jev-revalidation", candidates: choices }] : pending.candidateSnapshots,
          jevFailure: { message: reason, rawResponse } })
        return { failure, rawResponse }
      }
    })
    if (!jevResult.answer) {
      let record = byDecision.get(decisionId) ?? pending
      if (!record.jevFailure) {
        const message = jevResult.failure instanceof Error ? jevResult.failure.message : String(jevResult.failure)
        const reason = message === "jev monthly budget cap reached" || message === "jev circuit breaker is open" || message.startsWith("jev monthly spend is unknown") ? message : `jev unavailable: ${message}`
        record = { ...record, reason, jevFailure: { message: reason, rawResponse: jevResult.rawResponse } }
        await setRecord(record)
      }
      const choices = record.choiceCandidates ?? candidates
      if (choices.length === 0) {
        const reason = `no eligible available ${record.topologyDecision?.lane ?? "task"} candidates after Jev routing`
        await setRecord({ ...record, status: "unavailable", reason })
        return { kind: "unavailable", decisionId, reason }
      }
      return { kind: "awaiting_selection", decisionId, reason: record.reason ?? "Jev unavailable", candidates: choices, topology: record.topologyDecision?.lane, rationale: record.topologyDecision?.rationale ?? (input.kind === "task" && input.parentRole === "orchestrator" ? "Objective topology is unknown; caller must choose ownership." : undefined) }
    }
    const answer = jevResult.answer
    const topology = input.topology ?? (!prospective && input.parentRole === "orchestrator" && input.kind === "task" &&
      (answer.laneConfidence ?? answer.confidence) >= threshold ? answer.lane : undefined)
    const topologyDecision = topology ? { lane: topology, source: input.topology ? "caller" as const : "jev" as const, confidence: answer.laneConfidence, rationale: input.topology ? "Caller requested ownership topology for the full objective." : answer.topologyRationale } : undefined
    const refreshedCandidates = await snapshot(input)
    const topologyCandidates = topology ? refreshedCandidates.filter(item => topology === "department" ? departmentRole(item.role) : !departmentRole(item.role)) : refreshedCandidates
    const candidate = topologyCandidates.find((item) => item.role === answer.role && sameModel(item.model, answer.model) && supportsAssignment(item.facts, answer.model))
    const decision = (status: NativeDecisionRecord["status"], reason?: string) => ({
      ...makeRecord(request, status, reason, answer, answer.probabilities), topologyDecision, assessedTransport: jevResult.assessedTransport,
      candidateSnapshots: [...pending.candidateSnapshots, { capturedAt: new Date(now()).toISOString(), source: "post-jev-revalidation" as const, candidates: topologyCandidates }],
    })
    if (topologyCandidates.length === 0) {
      const reason = `no eligible available ${topology ?? "task"} candidates after Jev routing`
      const record = decision("unavailable", reason)
      await setRecord(record)
      return { kind: "unavailable", decisionId, reason }
    }

    const probabilities = answer.probabilities ?? {}
    const validConfidence = Number.isFinite(answer.confidence) && answer.confidence >= 0 && answer.confidence <= 1
    const fit = answer.prospectiveFit
    const confidence = prospective ? Math.min(fit?.reportedConfidence ?? NaN, fit?.adequateProbability ?? NaN)
      : Math.min(answer.confidence, answer.laneConfidence ?? answer.confidence)
    const guard = prospective ? Math.max(0.75, threshold) : threshold
    const expectedLane = candidate && departmentRole(candidate.role) ? "department" : "direct"
    const decisionValid = candidate && validConfidence && Number.isFinite(confidence) && confidence >= 0 && confidence <= 1 && activeRoles(input).includes(candidate.role) &&
      (input.requiredRole !== undefined ? answer.role === input.requiredRole : input.kind !== "consultation" ? answer.role !== "advisor" : answer.role === "advisor") &&
      answer.lane === expectedLane
    const veto = (prospective || answer.modelAdequacy !== undefined) && answer.modelAdequacy !== "adequate"
    const bindingFailure = candidate && bindsTransport ? await checkTransport(jevResult.assessedTransport, candidate.model, candidate.facts) : undefined
    if (bindingFailure) {
      const record = { ...decision("awaiting_selection", bindingFailure), choiceCandidates: topologyCandidates }
      await setRecord(record)
      return routeResult(record)
    }
    if (!decisionValid || veto || confidence < guard) {
      // Finalist odds are conditional, not zero probabilities for unasked
      // models/roles. Keep current eligible caller choices unscored.
      const uncertain = answer.probabilityScope ? topologyCandidates : rankUncertainCandidates(topologyCandidates, probabilities)
      const reason = !candidate ? "jev returned an ineligible candidate" : !decisionValid ? "jev returned an invalid assignment or missing fit evidence" :
        veto ? `jev task adequacy is ${answer.modelAdequacy}` : `jev ${prospective ? "prospective fit " : ""}confidence ${confidence.toFixed(3)} is below ${guard}`
      const choices = uncertain.length ? uncertain : topologyCandidates.slice(0, 3)
      const record = { ...decision("awaiting_selection", reason), probabilities, choiceCandidates: choices }
      await setRecord(record)
      return { kind: "awaiting_selection", decisionId, reason, candidates: choices, topology, rationale: topologyDecision?.rationale }
    }

    const model = { ...candidate.model, ...(answer.model.variant === undefined ? {} : { variant: answer.model.variant }) }
    const selectedTopology = input.parentRole === "orchestrator" && input.kind === "task" ? answer.lane : topology
    const record = { ...decision("selected"),
      topologyDecision: topologyDecision ?? (selectedTopology ? { lane: selectedTopology, source: "jev" as const, confidence, rationale: answer.topologyRationale } : undefined),
      probabilities, selected: { role: candidate.role, model, by: "jev" as const } }
    await setRecord(record)
    return { kind: "selected", decisionId, role: candidate.role, model, topology: selectedTopology, rationale: record.topologyDecision?.rationale }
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
      if (record.selected?.sessionId) return { kind: "unavailable", reason: "An existing child cannot be rebound" }
      const topologyDecision = record.topologyDecision ?? (record.request.input.kind === "task" && record.request.input.parentRole === "orchestrator"
        ? { lane: departmentRole(role) ? "department" as const : "direct" as const, source: "caller" as const } : undefined)
      const selected = { ...record, topologyDecision, candidateSnapshots: snapshots, status: "selected" as const, selected: { role, model: candidate.model, by: "caller" as const }, reason: undefined }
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
      const candidate = candidates.find(row => !input.retryOriginal || supportsAssignment(row.facts, origin.selected!.model))
      if (!candidate) return {
        kind: "unavailable",
        reason: input.retryOriginal
          ? "The original worker model is still unavailable or exceeds the recorded rates."
          : "No other available worker model in the active pool meets the original assignment's pricing and capability requirements.",
      }
      const request = { ...requestFor(route, decisionId, candidates, []), instructions: "Runtime continuity preserves the original role and price ceiling." }
      const model = input.retryOriginal ? origin.selected.model : candidate.model
      await saveNew({
        ...makeRecord(request, "selected"),
        jevCallId: undefined,
        workerReplacementScope: scope,
        selected: { role: "worker", model, by: "runtime" },
      })
      return { kind: "selected", decisionId, role: "worker", model }
    })
  }

  async function revalidateSelected(decisionId: string, callerSessionID: string, denied?: NativeAssessedTransportError, unsentSessionID?: string): Promise<NativeRouteResult> {
    return exclusive(async () => {
      await ensureLoaded()
      const record = byDecision.get(decisionId)
      if (!record || record.request.input.parentSessionID !== callerSessionID) return { kind: "unavailable", reason: "caller does not own this routing decision" }
      if (record.status !== "selected" || !record.selected) return { kind: "unavailable", reason: "routing decision is not selected" }
      const bound = record.selected.sessionId
      const mayReopen = !bound || bound === unsentSessionID
      const releaseLane = mayReopen && record.topologyDecision?.source === "jev" && !record.request.input.topology
      const live = await snapshot(record.request.input)
      const choices = eligibleForRecordedDecision(record, releaseLane ? live : live.filter(item => !record.topologyDecision ||
        (record.topologyDecision.lane === "department") === departmentRole(item.role)))
      const snapshots = [...record.candidateSnapshots, { capturedAt: new Date(now()).toISOString(), source: "selection-revalidation" as const, candidates: choices }]
      const candidate = choices.find((item) => item.role === record.selected?.role && sameModel(item.model, record.selected.model))
      const bindingFailure = candidate ? denied?.reason ?? (!supportsAssignment(candidate.facts, record.selected.model) ? "selected effort is no longer supported" :
        await checkDecisionTransport(record, candidate.model, candidate.facts)) : undefined
      if (candidate && !bindingFailure) {
        await setRecord({ ...record, candidateSnapshots: snapshots })
        return { kind: "selected", decisionId, role: candidate.role, model: record.selected.model, topology: record.topologyDecision?.lane, rationale: record.topologyDecision?.rationale }
      }
      if (!mayReopen) return { kind: "unavailable", reason: "An existing child cannot be rebound" }
      const reopened = { ...record, selected: undefined, topologyDecision: releaseLane ? undefined : record.topologyDecision }
      if (choices.length === 0) {
        await setRecord({ ...reopened, status: "awaiting_selection", candidateSnapshots: snapshots, reason: "selected model is unavailable and no eligible models remain" })
        return { kind: "unavailable", reason: "no eligible available models" }
      }
      const refreshed = { ...reopened, status: "awaiting_selection" as const, candidateSnapshots: snapshots, choiceCandidates: choices,
        reason: bindingFailure ?? "selected model is no longer available; choose from refreshed candidates" }
      await setRecord(refreshed)
      return { kind: "awaiting_selection", decisionId, reason: refreshed.reason, candidates: choices, topology: refreshed.topologyDecision?.lane, rationale: refreshed.topologyDecision?.rationale }
    })
  }

  async function checkDecisionTransport(record: NativeDecisionRecord, model: NativeModelRef, row?: NativeModelFacts, host?: NativeHostRequest) {
    if (record.selected?.by !== "jev" && record.workerReplacementScope !== "retry_original") {
      // Caller choices aren't pinned to an old Jev assessment. Where the
      // current transport is observable, the actual host request must match it.
      const current = host && row && deps.catalog.capturedTransport?.(row)
      return current && isAssessedTransport(current) ? checkTransport(current, model, row, host) : undefined
    }
    if (!bindsTransport && record.assessedTransport === undefined) return
    if (record.workerReplacementScope === "retry_original") {
      const origin = byDecision.get(record.request.input.sourceDecisionID ?? "")
      if (origin?.selected?.by !== "jev") return
      return checkTransport(origin.assessedTransport, model, row, host)
    }
    return checkTransport(record.assessedTransport, model, row, host)
  }

  async function assertExecutionTransport(decisionId: string, callerSessionID: string, model: NativeModelRef, role?: NativeRole,
    launch?: { host?: NativeHostRequest; taskId: string; sessionId: string; continuation?: true;
      requirements?: Pick<NativeRouteInput, "requiredContextLength" | "requiredCapabilities"> }): Promise<void> {
    await ensureLoaded()
    const record = byDecision.get(decisionId)
    if (!record?.selected || record.request.input.parentSessionID !== callerSessionID ||
        !sameAssignment(record.selected.model, model) || (role !== undefined && record.selected.role !== role) ||
        (record.status !== "selected" && !(launch?.continuation && record.status === "awaiting_selection"))) {
      throw new Error("Native execution does not match the recorded role, model and effort assignment")
    }
    if (launch !== undefined) {
      if (record.selected.taskId !== launch.taskId || record.selected.sessionId !== launch.sessionId) {
        throw new Error("Native launch does not own the recorded dispatch receipt")
      }
      if (launch.requirements && (launch.requirements.requiredContextLength !== record.request.input.requiredContextLength ||
          JSON.stringify(launch.requirements.requiredCapabilities ?? []) !== JSON.stringify(record.request.input.requiredCapabilities ?? []))) {
        throw new Error("Native execution requirements do not match the recorded assignment")
      }
      await assertDispatchCandidate(record, record.selected.role, model, launch.host)
      if (byDecision.get(decisionId) !== record) throw new Error("Native decision changed during execution admission")
      return
    }
    const reason = await checkDecisionTransport(record, model)
    if (reason) throw new NativeAssessedTransportError(reason)
  }

  async function bindResearch(input: NativeRouteInput, model: NativeModelRef): Promise<NativeRouteResult> {
    if (config.disableCatalogResearch) return { kind: "unavailable", reason: "native catalog research is disabled" }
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

  async function assertDispatchCandidate(record: NativeDecisionRecord, role: NativeRole, model: NativeModelRef, host?: NativeHostRequest): Promise<NativeCandidate> {
    // Live routing constraints can change without affecting the transport fingerprint.
    const fresh = eligibleForRecordedDecision(record, await snapshot(record.request.input))
    const candidate = fresh.find(item => item.role === role && sameModel(item.model, model) && supportsAssignment(item.facts, model))
    if (!candidate) {
      if (record.topologyDecision?.source === "jev" && fresh.length && fresh.every(item => departmentRole(item.role) !== departmentRole(role))) throw new NativeAssessedTransportError("selected candidate is no longer available")
      throw new Error("selected candidate is no longer available")
    }
    const bindingFailure = await checkDecisionTransport(record, model, candidate.facts, host)
    if (bindingFailure) throw new NativeAssessedTransportError(bindingFailure)
    return candidate
  }

  async function recordDispatch(decisionId: string, dispatch: NativeDispatchFact, callerSessionID: string): Promise<void> {
    await exclusive(async () => {
      await ensureLoaded()
      const record = byDecision.get(decisionId)
      if (!record || record.request.input.parentSessionID !== callerSessionID) throw new Error("caller does not own this routing decision")
      if (record.status !== "selected") throw new Error("routing decision has no selected dispatch")
      if (!record.selected || record.selected.role !== dispatch.role || !sameAssignment(record.selected.model, dispatch.model)) throw new Error("actual dispatch does not match the selected role and model/effort")
      if (record.selected.taskId || record.selected.sessionId) {
        if (record.selected.taskId === dispatch.taskId && record.selected.sessionId === dispatch.sessionId) return
        throw new Error("routing decision is already assigned to another task or session")
      }
      const candidate = await assertDispatchCandidate(record, dispatch.role, dispatch.model)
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

  return { route, bindResearch, recoverResearch, select, selectWorkerReplacement, revalidateSelected, assertExecutionTransport, recordDispatch, recordOutcome, exportLedger, accountant }
}

export type NativeRouter = ReturnType<typeof createNativeRouter>

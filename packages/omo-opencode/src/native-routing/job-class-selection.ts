// MODIFIED: momo job suitability is selected before native execution role and model.
import type { JevCallResult, JevClient, JevQuestionSet } from "@oh-my-opencode/decision-core"
import type { JobClassDefinitions, JobClassificationProfile } from "../native-catalog/job-classification-types"
import { candidateEligibilitySummary } from "./candidate-eligibility-summary"
import { candidateCriteria, JEV_CHOICE_LIMIT, nativeRoleDescriptions, validatedJevChoice } from "./jev-staged-selection"
import { allowedRoles } from "./role-policy"
import type { NativeTopologyDecision } from "./topology-failure"
import type { NativeCandidate, NativeJevAnswer, NativeJevRequest, NativeModelRef } from "./types"

export interface JobClassSelectionOptions {
  readonly definitions: JobClassDefinitions
  /** Trusted lookup must use profileStore.read with current definitions and source fingerprint.
   * Missing/stale profiles return undefined. This adapter never classifies models. */
  readonly readClassMembership: (model: NativeModelRef) => JobClassificationProfile["memberships"] | undefined
  readonly confidenceThreshold?: number
}
export interface JobClassSelectionStage {
  readonly state: string
  readonly questions: JevQuestionSet
  readonly result?: JevCallResult
  readonly error?: string
}
export class JobClassSelectionError extends Error {
  constructor(readonly reason: "classification_pending" | "class_unavailable" | "invalid_input" | "low_confidence" | "selection_failed", message: string,
    readonly stages: readonly JobClassSelectionStage[], options?: ErrorOptions, readonly topologyDecision?: NativeTopologyDecision) {
    super(message, options)
    this.name = "JobClassSelectionError"
  }
}
export interface JobClassSelectionAnswer extends NativeJevAnswer {
  readonly jobClass: string
  readonly classificationProvenance: "jev-recommendation"
}
const modelKey = (model: NativeModelRef) => JSON.stringify([model.providerID, model.id])
const candidateKey = (candidate: NativeCandidate) => `${candidate.role}|${candidate.model.providerID}/${candidate.model.id}`
const departmentRoles = new Set(["planner", "executor", "reviewer"])

/** Pure protocol adapter. HTTP attempt auditing/budget admission belong to the injected backend.
 * It never infers zero spend from JevClient defaults; failed stages retain semantic evidence. */
export async function selectJobClassModel(client: JevClient, request: NativeJevRequest, options: JobClassSelectionOptions): Promise<JobClassSelectionAnswer> {
  const stages: JobClassSelectionStage[] = []
  const threshold = options.confidenceThreshold ?? 0.75
  const definitions = options.definitions
  let topologyDecision: NativeTopologyDecision | undefined
  const fail = (reason: JobClassSelectionError["reason"], message: string): never => { throw new JobClassSelectionError(reason, message, [...stages], undefined, topologyDecision) }
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1 || definitions.classes.length === 0 || definitions.classes.length > JEV_CHOICE_LIMIT ||
    definitions.classes.some((entry) => !entry.id.trim() || !entry.description.trim()) || new Set(definitions.classes.map((entry) => entry.id)).size !== definitions.classes.length) {
    fail("invalid_input", "Invalid job class definitions or confidence threshold; no Jev request sent")
  }
  // Eligibility was established by the caller; intersect role and current availability defensively.
  const permittedRoles = allowedRoles(request.input)
  let candidates = [...new Map(request.candidates.filter((candidate) => candidate.facts.available && permittedRoles.includes(candidate.role) && request.allowedRoles.includes(candidate.role) &&
    (request.input.requiredRole === undefined || request.input.requiredRole === candidate.role)).map((candidate) => [candidateKey(candidate), candidate])).values()]
  const memberships = new Map<string, JobClassificationProfile["memberships"] | undefined>()
  for (const candidate of candidates) {
    const key = modelKey(candidate.model)
    if (!memberships.has(key)) memberships.set(key, options.readClassMembership(candidate.model))
  }
  const tagFor = (candidate: NativeCandidate, classId: string) => memberships.get(modelKey(candidate.model))?.find(tag => tag.classId === classId)
  const confidenceOf = (value: number | undefined) => value !== undefined && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined
  const confirmedAt = (candidate: NativeCandidate, classId: string, suitability: "suitable" | "unsuitable") => {
    const tag = tagFor(candidate, classId)
    return tag?.suitability === suitability && (confidenceOf(tag.confidence) ?? -1) >= threshold
  }
  if (!candidates.length) fail("class_unavailable", "No currently eligible role/model candidates; no Jev request sent")
  if (definitions.classes.every(entry => candidates.every(candidate => confirmedAt(candidate, entry.id, "unsuitable")))) {
    fail("class_unavailable", "No suitable eligible models in the configured job classes; no Jev request sent")
  }
  const brief = { prompt: request.input.prompt, scope: request.input.scope, acceptance: request.input.acceptance }
  let confidence = 1
  async function ask(state: Record<string, unknown>, questions: JevQuestionSet) {
    const serialized = JSON.stringify(state)
    try {
      const result = await client.ask(serialized, questions)
      stages.push({ state: serialized, questions, result })
      return result
    } catch (error) {
      stages.push({ state: serialized, questions, error: error instanceof Error ? error.message : String(error) })
      throw error
    }
  }
  function select(result: JevCallResult, name: string, criteria: Record<string, string>) {
    const answer = validatedJevChoice(result, name, criteria)
    confidence = Math.min(confidence, answer.confidence)
    if (answer.confidence < threshold) fail("low_confidence", `Low confidence at ${name}; caller selection required`)
    return answer
  }
  try {
    // Class is independent of model recommendations. Give it bounded technical
    // signals without leaking model identities or tilting it toward cached classes.
    // Decide ownership for the intact root objective before reducing it to a job
    // class, role or model. A caller request is a hard topology constraint.
    let lane: "direct" | "department" = request.input.topology ?? (candidates.every(candidate => departmentRoles.has(candidate.role)) ? "department" : "direct")
    let laneConfidence = 1
    if (request.input.topology) topologyDecision = { lane, confidence: 1, rationale: "Caller requested ownership topology for the full objective." }
    if (request.input.kind === "task" && request.input.parentRole === "orchestrator" && request.input.requiredRole === undefined && request.input.topology === undefined &&
        candidates.some(candidate => departmentRoles.has(candidate.role)) && candidates.some(candidate => !departmentRoles.has(candidate.role))) {
      const laneCriteria = { direct: "One bounded task can be completed and checked by a direct worker.", department: "The intact objective needs a lead to coordinate related phases, independent validation, or iterative improvement across worker children." }
      const topologyResult = await ask({ brief, permittedTopologies: laneCriteria }, { topology: {
        type: "choice", instructions: "Choose ownership for the complete objective before choosing a role or model. Consider the actual scope and acceptance criteria, not isolated keywords. A substantial project with related phases, independent validation or iterative improvement belongs to a department.", criteria: laneCriteria,
      } })
      const chosen = validatedJevChoice(topologyResult, "topology", laneCriteria)
      lane = chosen.choice as "direct" | "department"
      laneConfidence = chosen.confidence
      topologyDecision = { lane, confidence: chosen.confidence, rationale: lane === "department" ? "Jev assigned the intact objective to a department before role and model selection." : "Jev assigned the bounded objective directly before role and model selection." }
      confidence = Math.min(confidence, chosen.confidence)
    }
    if (request.input.kind === "task" && request.input.parentRole === "orchestrator" && request.input.requiredRole === undefined) {
      candidates = candidates.filter(candidate => lane === "department" ? departmentRoles.has(candidate.role) : !departmentRoles.has(candidate.role))
      if (candidates.length === 0) fail("class_unavailable", `No eligible ${lane} role/model candidates`)
    }
    // No spread of request here: knowledge/outcomes/instructions may contain model identities.
    const classCriteria = Object.fromEntries(definitions.classes.map((entry) => [entry.id, entry.description]))
    const classResult = await ask({ brief, classes: definitions.classes, eligibility: candidateEligibilitySummary(candidates) }, {
      jobClass: { type: "choice", instructions: "Choose the job class matching the task, independently of runtime role or available models. The anonymous eligibility summary is context, not evidence for changing the task's class.", criteria: classCriteria },
    })
    const jobClass = select(classResult, "jobClass", classCriteria).choice
    const classCandidates = candidates.filter(candidate => !confirmedAt(candidate, jobClass, "unsuitable"))
    if (!classCandidates.length) fail("class_unavailable", `No eligible models for selected job class ${jobClass}`)
    const membership = (candidate: NativeCandidate) => {
      const tag = tagFor(candidate, jobClass)
      return {
        status: confirmedAt(candidate, jobClass, "suitable") ? "confirmed" as const : "unconfirmed" as const,
        suitability: tag?.suitability ?? "unknown", confidence: confidenceOf(tag?.confidence),
      }
    }
    const roleRows = [...new Set(classCandidates.map((candidate) => candidate.role))].map((role) => ({ role,
      permissions: nativeRoleDescriptions[role] ?? role,
      eligibleModelCount: classCandidates.filter((candidate) => candidate.role === role).length,
      confirmedModelCount: classCandidates.filter(candidate => candidate.role === role && membership(candidate).status === "confirmed").length }))
    const roles = Object.fromEntries(roleRows.map((row) => [row.role, row.permissions]))
    const roleResult = await ask({ brief, jobClass, roles: roleRows }, {
      role: { type: "choice", instructions: "Choose the native role whose existing permissions meet the task.", criteria: roles },
    })
    const selectedRole = select(roleResult, "role", roles)
    const role = selectedRole.choice
    // Execution topology is a runtime permission invariant of the selected role.
    if ((departmentRoles.has(role) ? "department" : "direct") !== lane && request.input.parentRole === "orchestrator") fail("selection_failed", "Selected role conflicts with the objective topology")
    let selectedCandidates = classCandidates.filter((candidate) => candidate.role === role)
    let preferenceConfidence = 1
    while (selectedCandidates.length > JEV_CHOICE_LIMIT) {
      const size = Math.ceil(selectedCandidates.length / JEV_CHOICE_LIMIT)
      const groups = Array.from({ length: Math.ceil(selectedCandidates.length / size) }, (_, index) => selectedCandidates.slice(index * size, (index + 1) * size))
      const criteria = Object.fromEntries(groups.map((group, index) => [`group-${index}`, `[${Object.values(candidateCriteria(group, membership)).join(",")}]`]))
      const result = await ask({ brief, jobClass, role, candidateCount: selectedCandidates.length }, { group: {
        type: "choice", instructions: "Choose the group containing the least costly adequate model; all eligible class members are represented.", criteria,
      } })
      const preferred = validatedJevChoice(result, "group", criteria)
      preferenceConfidence = Math.min(preferenceConfidence, preferred.confidence)
      selectedCandidates = groups[Number(preferred.choice.slice("group-".length))]!
    }
    const groupPreferenceConfidence = preferenceConfidence
    for (let attempt = 0; attempt < 3 && selectedCandidates.length; attempt++) {
      const criteria = candidateCriteria(selectedCandidates, membership)
      const result = await ask({ brief, jobClass, role }, { candidate: {
        type: "choice", instructions: "Compare confirmed and unconfirmed candidates on task evidence and choose the least costly adequate model. Public references may inform comparison but are not account costs or evidence of free access. Cached recommendations are not verified abilities; unconfirmed winners require a separate adequacy check.", criteria,
      } })
      const selected = validatedJevChoice(result, "candidate", criteria)
      preferenceConfidence = Math.min(groupPreferenceConfidence, selected.confidence)
      const candidate = selectedCandidates.find((entry) => candidateKey(entry) === selected.choice)!
      let acceptanceConfidence = selected.confidence
      if (membership(candidate).status === "unconfirmed" || preferenceConfidence < threshold) {
        const adequacyCriteria = { adequate: "Supplied evidence supports this model completing this specific task", inadequate: "Supplied evidence shows this model cannot complete this task", unknown: "Evidence is insufficient to assess this task" }
        const adequacyResult = await ask({ brief, jobClass, role, selectedCandidate: JSON.parse(criteria[selected.choice]!) }, {
          modelAdequacy: { type: "choice", instructions: "Assess this selected model's adequacy for the specific task using the supplied evidence. Distinguish adequacy from preference among several adequate models. Published descriptions are evidence, class memberships are recommendations, and missing abilities remain unknown.", criteria: adequacyCriteria },
        })
        const adequacy = validatedJevChoice(adequacyResult, "modelAdequacy", adequacyCriteria)
        const selectedProbability = adequacy.probabilities[adequacy.choice]!
        if (selectedProbability <= 0 || Object.values(adequacy.probabilities).some(probability => probability > selectedProbability)) fail("selection_failed", "Contradictory Jev task adequacy probabilities")
        if (adequacy.choice !== "adequate" || adequacy.confidence < threshold) {
          // Exclude only this decision's unconfirmed candidate, never its catalog facts.
          selectedCandidates = selectedCandidates.filter(entry => candidateKey(entry) !== selected.choice)
          continue
        }
        acceptanceConfidence = adequacy.confidence
      }
      confidence = Math.min(confidence, acceptanceConfidence)
      return { jobClass, classificationProvenance: "jev-recommendation", role: candidate.role, model: candidate.model,
        confidence, probabilities: selected.probabilities, lane, laneConfidence: Math.min(laneConfidence, selectedRole.confidence),
        topologyRationale: request.input.topology ? "Caller requested ownership topology for the full objective." : lane === "department" ? "Jev assigned the full objective to a department before role and model selection." : "Jev assigned the bounded objective directly before role and model selection.",
        source: { contract: "job-class-role-model-v1", preferenceConfidence, acceptanceConfidence: confidence, probabilityScope: "selected-class-role-and-group", definitionsVersion: definitions.version,
          classifierVersion: definitions.classifierVersion, stages },
      }
    }
    return fail("low_confidence", "No confirmed adequate model within the bounded selection attempts; caller selection required")
  } catch (error) {
    if (error instanceof JobClassSelectionError) throw error
    throw new JobClassSelectionError("selection_failed", error instanceof Error ? error.message : String(error), [...stages], { cause: error }, topologyDecision)
  }
}

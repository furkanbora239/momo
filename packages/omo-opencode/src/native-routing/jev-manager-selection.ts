import { createHash } from "node:crypto"
import { NativeJevAdmissionError, type JevCallResult, type JevClient, type JevQuestionSet } from "@oh-my-opencode/decision-core"
import { candidateKey } from "./candidate-ranking"
import { modelAdequacyQuestions, nativeTaskBrief, validatedJevChoice, validatedModelAdequacy } from "./jev-choice"
import { nativeRoleDescriptions } from "./jev-staged-selection"
import { NativeTopologyFailure, type NativeTopologyDecision } from "./topology-failure"
import { compactCandidate, nativeJevWireFits, NATIVE_JEV_MAX_STAGES, NATIVE_JEV_MODELS_PER_BATCH } from "./jev-routing-wire"
import type { NativeCandidate, NativeJevAnswer, NativeJevRequest } from "./types"

const department = (role: string) => role === "planner" || role === "executor" || role === "reviewer"
const choice = (name: string, instructions: string, criteria: Record<string, string>): JevQuestionSet =>
  ({ [name]: { type: "choice", instructions, criteria } })
const modelInstructions = "Rank these eligible provider/model offers for the intact brief and selected role. Nominate the least costly plausibly adequate model, with low confidence if uncertain. Do not infer adequacy from price, family, or a related model. Missing or null facts are unknown. Listed USD rates per million and reference rates are not account cost; a reference zero does not prove free access. Benchmark configurations and bounded runtime history do not verify this task. Compare context, modalities, tools and documented strengths against the requirements."
const keyOf = (candidate: NativeCandidate) => candidateKey(candidate.role, candidate.model)

export class NativeJevPartialTournamentError extends Error {
  constructor(position: string, cause: unknown) {
    super(`Incomplete Jev tournament (${position}): ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
    this.name = "NativeJevPartialTournamentError"
  }
}

export async function selectNativeManager(
  client: JevClient, wireModel: string, request: NativeJevRequest,
  beforeAssessment?: (candidate: NativeCandidate) => Promise<void> | void,
): Promise<NativeJevAnswer> {
  const capturedAt = Date.now()
  const stages: { stage: string; result: JevCallResult }[] = []
  let topology: NativeTopologyDecision | undefined
  const brief = nativeTaskBrief(request.input)
  const task = { brief, kind: request.input.kind, parentRole: request.input.parentRole }
  const root = request.input.kind === "task" && request.input.parentRole === "orchestrator"
  let confidence = 1
  let partial: string | undefined
  const sumUsage = () => ({
    inputTokens: stages.reduce((total, stage) => total + stage.result.usage.inputTokens, 0),
    outputTokens: stages.reduce((total, stage) => total + stage.result.usage.outputTokens, 0),
    costUsd: stages.reduce((total, stage) => total + stage.result.costUsd, 0),
  })
  async function ask(stage: string, state: string, questions: JevQuestionSet) {
    if (!nativeJevWireFits(wireModel, state, questions)) throw new NativeJevAdmissionError(`Jev ${stage} exceeds the serialized wire budget`)
    if (stages.length >= NATIVE_JEV_MAX_STAGES) throw new NativeJevAdmissionError("Jev routing stage cap reached")
    const result = await client.ask(state, questions)
    stages.push({ stage, result })
    return result
  }
  async function select(name: string, state: object, instructions: string, criteria: Record<string, string>) {
    return validatedJevChoice(await ask(name, JSON.stringify(state), choice(name, instructions, criteria)), name, criteria)
  }

  try {
    let candidates = request.candidates.filter(candidate => request.allowedRoles.includes(candidate.role) &&
      candidate.facts.available && (request.input.requiredRole === undefined || candidate.role === request.input.requiredRole) &&
      (request.input.topology === undefined || department(candidate.role) === (request.input.topology === "department")))
    if (!candidates.length) throw new NativeJevAdmissionError("Jev has no eligible candidates")
    if (new Set(candidates.map(keyOf)).size !== candidates.length) throw new NativeJevAdmissionError("Duplicate Jev role/model identity in eligible candidates")
    let lane = candidates.every(candidate => department(candidate.role)) ? "department" as const : "direct" as const
    let laneConfidence = 1
    let rationale = request.input.topology ? "Caller constrained ownership." : "Only one ownership topology is eligible."
    if (root && request.input.topology === undefined && candidates.some(candidate => department(candidate.role)) && candidates.some(candidate => !department(candidate.role))) {
      const lanes = { direct: "One worker can do and check a bounded assignment.", department: "A lead coordinates worker children across related phases, independent validation or iteration." }
      const selected = await select("topology", task, "Choose ownership for the intact objective from eligible lanes. Consider scope and acceptance, not isolated keywords.", lanes)
      lane = selected.choice === "department" ? "department" : "direct"
      laneConfidence = selected.confidence
      rationale = `Jev selected ${lane} ownership for the intact task.`
    }
    if (root) topology = { lane, confidence: laneConfidence, rationale }
    confidence = laneConfidence
    candidates = candidates.filter(candidate => department(candidate.role) === (lane === "department"))
    const roles = [...new Set(candidates.map(candidate => candidate.role))].sort()
    const roleCriteria = Object.fromEntries(roles.map(role => [role, nativeRoleDescriptions[role] ?? role]))
    const owner = roles.length === 1 ? undefined : await select("role", { ...task, lane },
      "Choose the role that owns this deliverable and has the necessary permissions. Department leads supervise workers; they do not edit or run shell. Match planning, delivery or review to the requested responsibility.", roleCriteria)
    const role = owner?.choice ?? roles[0]
    confidence = Math.min(confidence, owner?.confidence ?? 1)
    const rows = candidates.filter(candidate => candidate.role === role).map(candidate => ({
      candidate, key: keyOf(candidate), facts: compactCandidate(request, candidate, capturedAt),
    })).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    type Row = typeof rows[number]
    const state = JSON.stringify({ ...task, lane, role })
    const tag = createHash("sha256").update(request.decisionId).digest("hex").slice(0, 12)
    const payload = (batch: readonly Row[], prefix: string) => {
      const criteria = Object.fromEntries(batch.map(row => [prefix + row.key, JSON.stringify(row.facts)]))
      return { criteria, questions: choice("candidate", modelInstructions, criteria) }
    }
    const fits = (batch: readonly Row[], prefix: string) => batch.length <= NATIVE_JEV_MODELS_PER_BATCH &&
      nativeJevWireFits(wireModel, state, payload(batch, prefix).questions)
    let remaining = rows
    let round = 0
    let tournament = false
    let selected: Row
    let probabilities: Record<string, number>
    for (;;) {
      const prefixFor = (index: number) => `${tag}:${round}:${index}:`
      const finalPrefix = tournament ? prefixFor(0) : ""
      if (fits(remaining, finalPrefix)) {
        partial = tournament ? "final comparison" : undefined
        const { criteria, questions } = payload(remaining, finalPrefix)
        const answer = validatedJevChoice(await ask("candidate", state, questions), "candidate", criteria)
        selected = remaining.find(row => finalPrefix + row.key === answer.choice)!
        probabilities = Object.fromEntries(Object.entries(answer.probabilities).map(([key, value]) => [key.slice(finalPrefix.length), value]))
        confidence = Math.min(confidence, answer.confidence)
        break
      }
      tournament = true
      const batches: Row[][] = []
      for (const row of remaining) {
        const current = batches.at(-1)
        if (current && fits([...current, row], prefixFor(batches.length - 1))) current.push(row)
        else {
          if (!fits([row], prefixFor(batches.length))) throw new NativeJevAdmissionError("Task brief and one eligible candidate do not fit the Jev wire budget")
          batches.push([row])
          // Reserve a final comparison, effort selection and finalist assessment.
          if (stages.length + batches.length + 3 > NATIVE_JEV_MAX_STAGES) throw new NativeJevAdmissionError("Eligible Jev menu exceeds the bounded tournament call budget")
        }
      }
      if (batches.length >= remaining.length) throw new NativeJevAdmissionError("Jev wire budget cannot compare any pair; tournament cannot reduce")
      const winners: Row[] = []
      for (const [index, batch] of batches.entries()) {
        partial = `round ${round + 1}, batch ${index + 1}/${batches.length}`
        const prefix = prefixFor(index)
        const { criteria, questions } = payload(batch, prefix)
        const answer = validatedJevChoice(await ask("nomination", state, questions), "candidate", criteria)
        const winner = batch.find(row => prefix + row.key === answer.choice)!
        confidence = Math.min(confidence, answer.confidence)
        winners.push(winner)
      }
      remaining = winners
      partial = undefined
      round++
    }
    partial = undefined
    await beforeAssessment?.(selected.candidate)
    const finalist = { model: selected.candidate.model, ...selected.facts }
    const efforts = selected.facts.efforts
    let variant: string | undefined
    if (efforts?.length) {
      const criteria = Object.fromEntries(efforts.map(id => [id, `Explicit native effort variant: ${id}`]))
      const effort = await select("effort", { ...task, lane, role, finalist },
        "Choose only a listed effort for the exact finalist. Prefer the smallest effort adequate for the uncertainty, implementation and validation required; deeper effort is useful for difficult reasoning, not just a long prompt.", criteria)
      variant = effort.choice
      confidence = Math.min(confidence, effort.confidence)
    }
    const result = await ask("modelAdequacy", JSON.stringify({ ...task, lane, role, selectedCandidate: { ...finalist, variant } }), modelAdequacyQuestions)
    const adequate = validatedModelAdequacy(result)
    return {
      role: selected.candidate.role, model: { ...selected.candidate.model, ...(variant === undefined ? {} : { variant }) },
      confidence: Math.min(confidence, adequate.confidence), probabilities, modelAdequacy: adequate.choice,
      probabilityScope: tournament ? "finalists" : "selected-role",
      lane, laneConfidence, topologyRationale: rationale, usage: sumUsage(),
      source: { contract: "native-manager-tournament-v1", stages },
    }
  } catch (error) {
    const cause = partial ? new NativeJevPartialTournamentError(partial, error) : error
    if (topology) throw new NativeTopologyFailure(cause, topology)
    throw cause
  }
}

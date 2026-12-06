import { NativeJevUsageError } from "./jev-usage"
import { hasValidProbabilityMass } from "./probability-mass"
import { presentReferencePrice } from "../native-catalog/price-presentation"
import { NativeTopologyFailure, type NativeTopologyDecision } from "./topology-failure"
import type { JevCallResult, JevClient, JevQuestionSet } from "@oh-my-opencode/decision-core"
import type { NativeCandidate, NativeJevAnswer, NativeJevRequest } from "./types"

export const JEV_CHOICE_LIMIT = 255

const key = (candidate: NativeCandidate): string => `${candidate.role}|${candidate.model.providerID}/${candidate.model.id}`
export const nativeRoleDescriptions: Readonly<Record<string, string>> = {
  planner: "Readonly department lead: plans and delegates worker children; no shell or edits.",
  executor: "Readonly department lead: coordinates implementation through worker children; no shell or edits.",
  reviewer: "Readonly department lead: coordinates review through worker children; no shell or edits.",
  worker: "Direct implementation worker; can use shell/edit, cannot delegate.",
  explore: "Readonly repository exploration worker; cannot delegate.",
  librarian: "Readonly external research worker; cannot delegate.",
  research: "Readonly research worker; cannot delegate.",
  "catalog-researcher": "Readonly catalog research worker; cannot delegate.",
  advisor: "Readonly consultation only; cannot delegate or consult.",
}

export function candidateCriteria(candidates: readonly NativeCandidate[]): Record<string, string> {
  return Object.fromEntries(candidates.map((candidate) => {
    const { facts, model, knowledge } = candidate
    const published = facts.published
    const boundedText = (value: string | undefined, limit: number) => value?.trim().slice(0, limit)
    const publishedMetadata = published?.source === "https://models.dev/api.json" ? {
      source: published.source,
      ...(boundedText(published.name, 160) ? { name: boundedText(published.name, 160) } : {}),
      ...(boundedText(published.description, 1600) ? { description: boundedText(published.description, 1600) } : {}),
      ...(boundedText(published.family, 160) ? { family: boundedText(published.family, 160) } : {}),
      ...(typeof published.reasoning === "boolean" ? { reasoning: published.reasoning } : {}),
    } : undefined
    return [key(candidate), JSON.stringify({ displayName: boundedText(facts.displayName, 160), family: boundedText(facts.family, 160), canonical: boundedText(facts.canonical, 256), published: publishedMetadata, role: candidate.role, model, pricesPerMillion: { input: facts.inputPricePerMillion ?? "unknown", output: facts.outputPricePerMillion ?? "unknown" }, priceCurrency: facts.priceCurrency ?? "unknown", priceOrigin: facts.priceOrigin ?? facts.priceSource ?? "unknown", priceLabel: "Listed rates, not verified account billing", referencePrice: presentReferencePrice(facts.referencePrice), sharedCatalog: facts.sharedCatalog ?? "unknown", contextLength: facts.contextLength ?? "unknown", toolCall: facts.toolCall ?? "unknown", capabilities: facts.capabilities ?? "unknown", inputModalities: facts.inputModalities ?? "unknown", outputModalities: facts.outputModalities ?? "unknown", knowledge: knowledge.known ? knowledge : "unknown" })]
  }))
}

export function validatedJevChoice(result: JevCallResult, name: string, criteria: Record<string, string>) {
  const answer = result.answers[name]
  if (!answer || answer.type !== "choice" || !Object.hasOwn(criteria, answer.choice) ||
    !Number.isFinite(answer.confidence) || answer.confidence < 0 || answer.confidence > 1 ||
    !answer.probabilities || typeof answer.probabilities !== "object" || Array.isArray(answer.probabilities)) throw new Error(`malformed Jev ${name} response`)
  const entries = Object.entries(answer.probabilities)
  if (entries.length === 0 || entries.some(([entry, probability]) => !Object.hasOwn(criteria, entry) || !Number.isFinite(probability) || probability < 0 || probability > 1) ||
    !Object.hasOwn(answer.probabilities, answer.choice) || !hasValidProbabilityMass(entries.map(([, probability]) => probability))) throw new Error(`malformed Jev ${name} response`)
  return answer
}

export function nativeTaskBrief(input: NativeJevRequest["input"]) {
  const { prompt, scope, acceptance, requiredContextLength, requiredCapabilities } = input
  return { prompt, scope, acceptance, requiredContextLength, requiredCapabilities }
}

const adequacyCriteria = {
  adequate: "The supplied evidence supports this model completing this specific task.",
  inadequate: "The supplied evidence shows this model cannot complete this task.",
  unknown: "Task-relevant evidence is insufficient.",
}

export const modelAdequacyQuestions = {
  modelAdequacy: { type: "choice", criteria: adequacyCriteria,
    instructions: "Assess only the selected model against this task and its role. Distinguish adequacy from preference. Pricing, similar names, and class recommendations do not establish ability. Benchmark observations are not verified runtime results; consider their task, harness and configuration applicability. If the supplied evidence does not support this specific task, choose unknown." },
} satisfies JevQuestionSet

export function validatedModelAdequacy(result: JevCallResult) {
  const answer = validatedJevChoice(result, "modelAdequacy", adequacyCriteria)
  // The wire client normalizes omitted confidence to zero. An affirmative
  // verdict without confidence cannot authorize dispatch, even at a zero threshold.
  if (answer.choice === "adequate" && answer.confidence === 0) throw new Error("Jev task adequacy has no affirmative confidence")
  const probability = answer.probabilities[answer.choice]!
  if (probability <= 0 || Object.values(answer.probabilities).some(value => value > probability)) {
    throw new Error("Contradictory Jev task adequacy probabilities")
  }
  return { ...answer, choice: answer.choice as keyof typeof adequacyCriteria }
}

/** Hierarchical conditional selection keeps every eligible model represented at each split. */
export async function stagedNativeAnswer(client: JevClient, request: NativeJevRequest): Promise<NativeJevAnswer> {
  const stages: { questionNames: string[]; result: JevCallResult }[] = []
  let topologyDecision: NativeTopologyDecision | undefined
  async function ask(questions: JevQuestionSet, context: Record<string, unknown> = {}) {
    const result = await client.ask(JSON.stringify({ decisionId: request.decisionId, input: request.input, allowedRoles: request.allowedRoles, outcomes: request.outcomes, instructions: request.instructions, selectionStage: context }), questions)
    stages.push({ questionNames: Object.keys(questions), result })
    return result
  }
  try {
    const rootTask = request.input.kind === "task" && request.input.parentRole === "orchestrator" && request.input.requiredRole === undefined
    let lane: "direct" | "department" = request.input.topology ?? "direct"
    let laneConfidence = 1
    if (request.input.topology) topologyDecision = { lane, confidence: 1, rationale: "Caller requested ownership topology for the full objective." }
    if (rootTask && request.input.topology === undefined) {
      const lanes = { direct: "A bounded task one worker can complete and check.", department: "A lead owns the full objective across related phases, independent validation or iterative improvement." }
      const result = await ask({ topology: { type: "choice", instructions: "Decide ownership for the intact objective before role and model selection.", criteria: lanes } })
      const selected = validatedJevChoice(result, "topology", lanes)
      lane = selected.choice as "direct" | "department"
      laneConfidence = selected.confidence
      topologyDecision = { lane, confidence: selected.confidence, rationale: `Jev assigned ${lane} ownership before role and model selection.` }
    }
    const eligible = rootTask ? request.candidates.filter(candidate => lane === "department" ? ["planner", "executor", "reviewer"].includes(candidate.role) : !["planner", "executor", "reviewer"].includes(candidate.role)) : request.candidates
    if (!eligible.length) throw new Error(`no eligible ${lane} candidates`)
    const roles = Object.fromEntries([...new Set(eligible.map((candidate) => candidate.role))].map((role) => [role, nativeRoleDescriptions[role] ?? role]))
    const roleResult = await ask({ role: { type: "choice", instructions: "Choose the role whose runtime permissions meet the request.", criteria: roles } })
    const role = validatedJevChoice(roleResult, "role", roles)
    let confidence = Math.min(role.confidence, laneConfidence)
    let candidates = eligible.filter((candidate) => candidate.role === role.choice)
    while (candidates.length > JEV_CHOICE_LIMIT) {
      const size = Math.ceil(candidates.length / JEV_CHOICE_LIMIT)
      const groups = Array.from({ length: Math.ceil(candidates.length / size) }, (_, index) => candidates.slice(index * size, (index + 1) * size))
      const criteria = Object.fromEntries(groups.map((group, index) => [`group-${index}`, `[${Object.values(candidateCriteria(group)).join(",")}]`]))
      const result = await ask({ group: { type: "choice", instructions: "Choose the group containing the least costly adequate model. All models in each group are eligible; consider their full facts.", criteria } }, { role: role.choice, candidateCount: candidates.length })
      const selected = validatedJevChoice(result, "group", criteria)
      confidence = Math.min(confidence, selected.confidence)
      candidates = groups[Number(selected.choice.slice("group-".length))]!
    }
    const criteria = candidateCriteria(candidates)
    const result = await ask({ candidate: { type: "choice", instructions: "Choose the least costly model that can meet the request. Unknown price is not free, and unknown ability is not verified.", criteria } }, { role: role.choice, candidateCount: candidates.length })
    const selected = validatedJevChoice(result, "candidate", criteria)
    const candidate = candidates.find((item) => key(item) === selected.choice)!
    return {
      role: candidate.role, model: candidate.model, confidence: Math.min(confidence, selected.confidence), probabilities: selected.probabilities,
      lane, laneConfidence,
      topologyRationale: request.input.topology ? "Caller requested ownership topology for the full objective." : lane === "department" ? "Jev assigned the intact objective to a department before role and model selection." : "Jev assigned the bounded objective directly before role and model selection.",
      source: { contract: "hierarchical-conditional-v1", probabilityScope: "selected-role-and-group", stages },
      usage: { inputTokens: stages.reduce((sum, stage) => sum + stage.result.usage.inputTokens, 0), outputTokens: stages.reduce((sum, stage) => sum + stage.result.usage.outputTokens, 0), costUsd: stages.reduce((sum, stage) => sum + stage.result.costUsd, 0) },
    }
  } catch (error) {
    const usage = stages.length ? { inputTokens: stages.reduce((sum, stage) => sum + stage.result.usage.inputTokens, 0), outputTokens: stages.reduce((sum, stage) => sum + stage.result.usage.outputTokens, 0), costUsd: stages.reduce((sum, stage) => sum + stage.result.costUsd, 0) } : undefined
    throw new NativeJevUsageError(topologyDecision ? new NativeTopologyFailure(error, topologyDecision) : error, usage)
  }
}

import { nativeJevBillingBinding } from "./jev-billing-binding"
import { usageFromAttempts } from "./jev-http-usage"
import { NativeJevUsageError, jevUsage } from "./jev-usage"
import { NativeJevAdmissionError, createJevClient, type JevClient, type JevClientDeps, type PostJson } from "@oh-my-opencode/decision-core"
import { candidateCriteria, JEV_CHOICE_LIMIT, stagedNativeAnswer } from "./jev-staged-selection"
import { modelAdequacyQuestions, nativeTaskBrief, validatedJevChoice, validatedModelAdequacy } from "./jev-choice"
import { NativeTopologyFailure } from "./topology-failure"
import type { NativeCandidate, NativeJev, NativeJevAnswer, NativeJevHttpAttempt, NativeJevRequest, NativeJevCallAudit } from "./types"

const candidateKey = (role: string, providerID: string, id: string): string => `${role}|${providerID}/${id}`

function questionsFor(request: NativeJevRequest) {
  return {
    candidate: {
      type: "choice" as const,
      instructions: "Choose the least costly role and model that can meet the request. Unknown price is not free, and unknown ability is not verified.",
      criteria: candidateCriteria(request.candidates),
    },
  }
}

async function rankNativeCandidate(client: JevClient, request: NativeJevRequest): Promise<NativeJevAnswer> {
  if (request.candidates.length > JEV_CHOICE_LIMIT) return stagedNativeAnswer(client, request)
  const rootTask = request.input.kind === "task" && request.input.parentRole === "orchestrator" && request.input.requiredRole === undefined
  let lane: "direct" | "department" = request.input.topology ?? "direct"
  let laneConfidence = 1
  let topologyUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 }
  if (rootTask && request.input.topology === undefined && request.candidates.some(candidate => ["planner", "executor", "reviewer"].includes(candidate.role)) && request.candidates.some(candidate => !["planner", "executor", "reviewer"].includes(candidate.role))) {
    const criteria = { direct: "A bounded task one worker can complete and check.", department: "A lead owns the full objective across related phases, independent validation or iterative improvement." }
    const topologyResult = await client.ask(JSON.stringify({ brief: nativeTaskBrief(request.input), roles: request.allowedRoles }), { topology: {
      type: "choice", instructions: "Decide ownership for the intact objective before role and model selection. Assess scope and acceptance, rather than matching isolated words.", criteria,
    } })
    const selected = validatedJevChoice(topologyResult, "topology", criteria)
    lane = selected.choice as keyof typeof criteria
    laneConfidence = selected.confidence
    topologyUsage = { inputTokens: topologyResult.usage.inputTokens, outputTokens: topologyResult.usage.outputTokens, costUsd: topologyResult.costUsd }
  }
  const candidates = rootTask ? request.candidates.filter(candidate => lane === "department" ? ["planner", "executor", "reviewer"].includes(candidate.role) : !["planner", "executor", "reviewer"].includes(candidate.role)) : request.candidates
  if (!candidates.length) throw new Error(`no eligible ${lane} candidates`)
  const narrowed = { ...request, candidates }
  const questions = questionsFor(narrowed)
  try {
    const result = await client.ask(JSON.stringify(narrowed), questions)
    const candidateChoice = validatedJevChoice(result, "candidate", questions.candidate.criteria)
    const candidate = candidates.find((item) => candidateKey(item.role, item.model.providerID, item.model.id) === candidateChoice.choice)!
    return {
      role: candidate.role, model: candidate.model,
      confidence: Math.min(candidateChoice.confidence, laneConfidence),
      probabilities: candidateChoice.probabilities,
      lane,
      laneConfidence,
      topologyRationale: request.input.topology ? "Caller requested ownership topology for the full objective." : lane === "department" ? "Jev assigned the intact objective to a department before role and model selection." : "Jev assigned the bounded objective directly before role and model selection.",
      source: { answers: result.answers, model: result.model, latencyMs: result.latencyMs },
      usage: { inputTokens: topologyUsage.inputTokens + result.usage.inputTokens, outputTokens: topologyUsage.outputTokens + result.usage.outputTokens, costUsd: topologyUsage.costUsd + result.costUsd },
    }
  } catch (error) {
    if (!rootTask) throw error
    throw new NativeTopologyFailure(error, { lane, confidence: laneConfidence, rationale: `Jev assigned ${lane} ownership before role and model selection.` })
  }
}

async function nativeAnswer(client: JevClient, request: NativeJevRequest, beforeAssessment?: (candidate: NativeCandidate) => Promise<void> | void): Promise<NativeJevAnswer> {
  const answer = await rankNativeCandidate(client, request)
  const candidate = request.candidates.find(item => item.role === answer.role && item.model.providerID === answer.model.providerID && item.model.id === answer.model.id)
  if (!candidate) throw new Error("missing Jev finalist")
  const row = candidateCriteria([candidate])[candidateKey(candidate.role, candidate.model.providerID, candidate.model.id)]!
  try {
    await beforeAssessment?.(candidate)
    const result = await client.ask(JSON.stringify({
      brief: nativeTaskBrief(request.input), selectedCandidate: JSON.parse(row),
    }), modelAdequacyQuestions)
    const adequacy = validatedModelAdequacy(result)
    return {
      ...answer, modelAdequacy: adequacy.choice, confidence: Math.min(answer.confidence, adequacy.confidence),
      source: { preference: answer.source, adequacy: result },
      usage: { inputTokens: (answer.usage?.inputTokens ?? 0) + result.usage.inputTokens, outputTokens: (answer.usage?.outputTokens ?? 0) + result.usage.outputTokens, costUsd: (answer.usage?.costUsd ?? 0) + result.costUsd },
    }
  } catch (error) {
    if (request.input.kind !== "task" || request.input.parentRole !== "orchestrator" || !answer.lane) throw error
    throw new NativeTopologyFailure(error, { lane: answer.lane, confidence: answer.laneConfidence ?? 1, rationale: answer.topologyRationale ?? "" })
  }
}

export function createNativeJevAdapter(client: JevClient): NativeJev {
  return { choose: (request, _audit, beforeAssessment) => nativeAnswer(client, request, beforeAssessment) }
}

function parseResponseBody(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

export class NativeJevRequestError extends Error {
  readonly attempts: readonly NativeJevHttpAttempt[]
  readonly usage: NativeJevAnswer["usage"]
  readonly notSent: boolean
  readonly admissionDenied: boolean

  constructor(error: unknown, attempts: readonly NativeJevHttpAttempt[]) {
    const message = error instanceof Error ? error.message : String(error)
    super(message, { cause: error })
    this.name = "NativeJevRequestError"
    this.attempts = attempts
    this.notSent = attempts.length === 0
    this.admissionDenied = nativeJevFailureAdmission(error)
    this.usage = usageFromAttempts(attempts) ?? jevUsage(error)
  }
}

export function nativeJevFailureEvidence(error: unknown): unknown {
  return error instanceof NativeJevRequestError ? { httpAttempts: error.attempts, usage: error.usage, notSent: error.notSent, admissionDenied: error.admissionDenied } : undefined
}

export function nativeJevFailureNotSent(error: unknown): boolean {
  if (error instanceof NativeJevRequestError) return error.notSent
  if (error instanceof NativeJevUsageError) return error.usage === undefined && nativeJevFailureAdmission(error)
  return error instanceof NativeJevAdmissionError
}

export function nativeJevFailureAdmission(error: unknown): boolean {
  if (error instanceof NativeJevAdmissionError) return true
  if (error instanceof NativeJevRequestError) return error.admissionDenied
  if (error instanceof NativeTopologyFailure) return nativeJevFailureAdmission(error.cause)
  return error instanceof NativeJevUsageError && nativeJevFailureAdmission(error.cause)
}

export type NativeJevBackendDeps = JevClientDeps & {
  /** Called for each HTTP request, including later stages and retries. */
  readonly beforeRequest?: (request: NativeJevRequest) => Promise<void> | void
}

function redactedHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const safe: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) safe[key] = key.toLowerCase() === "authorization" ? "[redacted]" : value
  return safe
}

function createAuditedPostJson(
  deps: NativeJevBackendDeps,
  attempts: NativeJevHttpAttempt[],
  beforeRequest: (() => Promise<void> | void) | undefined,
  audit?: NativeJevCallAudit,
): PostJson {
  return async (url, headers, body) => {
    await beforeRequest?.()
    const request = body as { model?: unknown }
    await audit?.beforeRequest(typeof request.model === "string" ? { model: request.model, endpoint: url } : undefined)
    const entry: { url: string; headers: Readonly<Record<string, string>>; requestBody: unknown; status?: number; responseBody?: unknown; error?: string } = {
      url,
      headers: redactedHeaders(headers),
      requestBody: body,
    }
    let result: Awaited<ReturnType<PostJson>>
    try {
      result = deps.postJson
        ? await deps.postJson(url, headers, body)
        : await (async () => {
          const response = deps.fetchNow
            ? await deps.fetchNow()
            : await fetch(url, {
              method: "POST", headers, body: JSON.stringify(body),
              signal: AbortSignal.timeout(deps.timeoutMs ?? 30_000),
            })
          return { status: response.status, body: parseResponseBody(await response.text()) }
        })()
    } catch (error) {
      entry.error = error instanceof Error ? error.message : String(error)
      attempts.push(entry)
      await audit?.recordAttempt(entry)
      throw error
    }
    entry.status = result.status
    entry.responseBody = result.body
    attempts.push(entry)
    // Storage failure after a paid response must not be caught as a second HTTP attempt.
    await audit?.recordAttempt(entry)
    return result
  }
}

/** Shared transport for routing and catalog classification. The audit owner persists
 * provider usage before any semantic decoder receives a response. */
export async function executeAuditedNativeJev<T>(
  deps: JevClientDeps,
  operation: (client: JevClient) => Promise<T>,
  options: { readonly audit?: NativeJevCallAudit; readonly beforeRequest?: () => Promise<void> | void } = {},
): Promise<{ readonly value: T; readonly usage: NativeJevAnswer["usage"]; readonly attempts: readonly NativeJevHttpAttempt[] }> {
  const attempts: NativeJevHttpAttempt[] = []
  const client = createJevClient({ ...deps, postJson: createAuditedPostJson(deps, attempts, options.beforeRequest, options.audit) })
  try {
    const value = await operation(client)
    return { value, usage: usageFromAttempts(attempts), attempts }
  } catch (error) {
    throw new NativeJevRequestError(error, attempts)
  }
}

export function createNativeJevBackend(deps: NativeJevBackendDeps): NativeJev {
  return {
    billingBinding: nativeJevBillingBinding(deps),
    async choose(request, audit, beforeAssessment) {
      let finalist: NativeCandidate | undefined
      const execution = await executeAuditedNativeJev({ ...deps, session: request.input.rootSessionID },
        (client) => nativeAnswer(client, request, candidate => { finalist = candidate }), {
          audit,
          beforeRequest: async () => {
            await deps.beforeRequest?.(request)
            if (finalist) await beforeAssessment?.(finalist)
          },
        })
      return { ...execution.value, usage: execution.usage,
        source: { result: execution.value.source, httpAttempts: execution.attempts } }
    },
  }
}

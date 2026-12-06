import { nativeJevBillingBinding, sameNativeJevBinding } from "./jev-billing-binding"
import { usageFromAttempts } from "./jev-http-usage"
import { NativeJevUsageError, jevUsage } from "./jev-usage"
import { DecisionCoreError, NativeJevAdmissionError, createJevClient, type JevClient, type JevClientDeps, type JevQuestionSet, type PostJson } from "@oh-my-opencode/decision-core"
import { NativeJevNoSelection, NativeJevPartialTournamentError, selectNativeManager, type NativeFitAccess } from "./jev-manager-selection"
import { nativeJevWireFits, NATIVE_JEV_MAX_ATTEMPTS } from "./jev-routing-wire"
import { NativeTopologyFailure } from "./topology-failure"
import type { NativeCandidate, NativeJev, NativeJevAnswer, NativeJevBillingBinding, NativeJevHttpAttempt, NativeJevRequest, NativeJevCallAudit } from "./types"

export function createNativeJevAdapter(client: JevClient, binding = nativeJevBillingBinding({})): NativeJev {
  return { requiresProspectiveFit: true, choose: (request, _audit, beforeAssessment) => selectNativeManager(client, binding, request, beforeAssessment) }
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
  const judgment = nativeJevNoSelection(error)
  const outcome = judgment && { outcome: judgment.outcome, result: judgment.source }
  return error instanceof NativeJevRequestError ? { httpAttempts: error.attempts, usage: error.usage, notSent: error.notSent, admissionDenied: error.admissionDenied, ...outcome } : outcome
}

export function nativeJevNoSelection(error: unknown): NativeJevNoSelection | undefined {
  if (error instanceof NativeJevNoSelection) return error
  if (error instanceof NativeJevRequestError || error instanceof NativeTopologyFailure) return nativeJevNoSelection(error.cause)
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
  return (error instanceof NativeJevUsageError || error instanceof NativeJevPartialTournamentError) && nativeJevFailureAdmission(error.cause)
}

export type NativeJevBackendDeps = JevClientDeps & {
  readonly fitAccess?: NativeFitAccess
  /** Called for each HTTP request, including later stages and retries. */
  readonly beforeRequest?: (request: NativeJevRequest) => Promise<void> | void
  readonly confidenceThreshold?: number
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
  routing?: NativeJevBillingBinding,
): PostJson {
  return async (url, headers, body) => {
    const request = body as { model: string; state: string; questions: JevQuestionSet }
    if (routing && (!sameNativeJevBinding(routing, { model: request.model, endpoint: url }) ||
      attempts.length >= NATIVE_JEV_MAX_ATTEMPTS ||
      !nativeJevWireFits(routing, request.state, request.questions, Buffer.byteLength(JSON.stringify(body))))) {
      throw new NativeJevAdmissionError("Jev routing HTTP attempt or serialized wire budget reached")
    }
    await beforeRequest?.()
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
              method: "POST", headers, body: JSON.stringify(body), redirect: "error",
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
    if (routing && result.status === 200 && truncatedReply(result.body)) {
      throw new DecisionCoreError("http", "Truncated Jev reply", result.status)
    }
    return result
  }
}

function truncatedReply(body: unknown): boolean {
  if (typeof body === "string" || body === null || typeof body !== "object") return true
  const raw = body as Record<string, unknown>
  return raw.truncated === true || raw.status === "incomplete" || raw.incomplete_details != null ||
    [raw.finish_reason, raw.stop_reason, raw.finishReason, raw.stopReason].some(reason => reason === "length" || reason === "max_tokens" || reason === "max_output_tokens")
}

/** Shared transport for routing and catalog classification. The audit owner persists
 * provider usage before any semantic decoder receives a response. */
export async function executeAuditedNativeJev<T>(
  deps: JevClientDeps,
  operation: (client: JevClient) => Promise<T>,
  options: { readonly audit?: NativeJevCallAudit; readonly beforeRequest?: () => Promise<void> | void; readonly routing?: NativeJevBillingBinding } = {},
): Promise<{ readonly value: T; readonly usage: NativeJevAnswer["usage"]; readonly attempts: readonly NativeJevHttpAttempt[] }> {
  const attempts: NativeJevHttpAttempt[] = []
  const client = createJevClient({ ...deps, postJson: createAuditedPostJson(deps, attempts, options.beforeRequest, options.audit, options.routing) })
  try {
    const value = await operation(client)
    return { value, usage: usageFromAttempts(attempts), attempts }
  } catch (error) {
    throw new NativeJevRequestError(error, attempts)
  }
}

export function createNativeJevBackend(deps: NativeJevBackendDeps): NativeJev {
  const binding = nativeJevBillingBinding(deps)
  return {
    billingBinding: binding,
    requiresProspectiveFit: true,
    async choose(request, audit, beforeAssessment) {
      let finalist: NativeCandidate | undefined
      const execution = await executeAuditedNativeJev({ ...deps, maxAttempts: Math.min(deps.maxAttempts ?? 2, 2), session: request.input.rootSessionID },
        (client) => selectNativeManager(client, binding, request, async candidate => {
          finalist = candidate
          return await beforeAssessment?.(candidate)
        }, deps.confidenceThreshold, deps.fitAccess), {
          audit, routing: binding,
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

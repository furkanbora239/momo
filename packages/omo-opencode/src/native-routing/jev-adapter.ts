import { nativeJevBillingBinding } from "./jev-billing-binding"
import { usageFromAttempts } from "./jev-http-usage"
import { NativeJevUsageError, jevUsage } from "./jev-usage"
import { NativeJevAdmissionError, createJevClient, type JevClient, type JevClientDeps, type PostJson } from "@oh-my-opencode/decision-core"
import { NativeJevPartialTournamentError, selectNativeManager } from "./jev-manager-selection"
import { NATIVE_JEV_MAX_ATTEMPTS, NATIVE_JEV_WIRE_BYTES } from "./jev-routing-wire"
import { NativeTopologyFailure } from "./topology-failure"
import type { NativeCandidate, NativeJev, NativeJevAnswer, NativeJevHttpAttempt, NativeJevRequest, NativeJevCallAudit } from "./types"

export function createNativeJevAdapter(client: JevClient): NativeJev {
  return { choose: (request, _audit, beforeAssessment) => selectNativeManager(client, "jev-1.13", request, beforeAssessment) }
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
  return (error instanceof NativeJevUsageError || error instanceof NativeJevPartialTournamentError) && nativeJevFailureAdmission(error.cause)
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
  routing?: boolean,
): PostJson {
  return async (url, headers, body) => {
    if (routing && (attempts.length >= NATIVE_JEV_MAX_ATTEMPTS || Buffer.byteLength(JSON.stringify(body)) > NATIVE_JEV_WIRE_BYTES)) {
      throw new NativeJevAdmissionError("Jev routing HTTP attempt or serialized wire budget reached")
    }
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
    return result
  }
}

/** Shared transport for routing and catalog classification. The audit owner persists
 * provider usage before any semantic decoder receives a response. */
export async function executeAuditedNativeJev<T>(
  deps: JevClientDeps,
  operation: (client: JevClient) => Promise<T>,
  options: { readonly audit?: NativeJevCallAudit; readonly beforeRequest?: () => Promise<void> | void; readonly routing?: boolean } = {},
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
    async choose(request, audit, beforeAssessment) {
      let finalist: NativeCandidate | undefined
      const execution = await executeAuditedNativeJev({ ...deps, maxAttempts: Math.min(deps.maxAttempts ?? 2, 2), session: request.input.rootSessionID },
        (client) => selectNativeManager(client, binding.model, request, candidate => { finalist = candidate }), {
          audit, routing: true,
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

import { NativeJevAdmissionError } from "@oh-my-opencode/decision-core"

export function isAssessedTransport(value: unknown): value is string {
  return typeof value === "string" && /^v1:[a-f0-9]{64}$/.test(value)
}

export const transportUnavailable = "Jev finalist runtime transport identity is unavailable; choose from refreshed candidates"
export const transportChanged = "Jev finalist runtime transport changed; choose from refreshed candidates"

export class NativeAssessedTransportError extends NativeJevAdmissionError {
  constructor(readonly reason: typeof transportChanged | typeof transportUnavailable | "selected candidate is no longer available" | "Native child role is no longer registered as an installed momo agent") {
    super(reason)
  }
}

export function assessedTransportFailure(error: unknown): NativeAssessedTransportError | undefined {
  let current = error
  for (let depth = 0; depth < 8; depth += 1) {
    if (current instanceof NativeAssessedTransportError) return current
    if (!current || typeof current !== "object" || !("cause" in current)) return
    current = current.cause
  }
}

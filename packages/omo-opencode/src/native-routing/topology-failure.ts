export interface NativeTopologyDecision {
  readonly lane: "direct" | "department"
  readonly confidence?: number
  readonly rationale?: string
}

/** Carries a completed topology stage across later Jev or catalog failures. */
export class NativeTopologyFailure extends Error {
  constructor(error: unknown, readonly topologyDecision: NativeTopologyDecision) {
    super(error instanceof Error ? error.message : String(error), { cause: error })
    this.name = "NativeTopologyFailure"
  }
}

export function topologyFromFailure(error: unknown): NativeTopologyDecision | undefined {
  let current = error
  for (let depth = 0; depth < 8; depth += 1) {
    if (!current || typeof current !== "object") return undefined
    const decision = "topologyDecision" in current ? current.topologyDecision : undefined
    if (decision && typeof decision === "object" && "lane" in decision &&
        (decision.lane === "direct" || decision.lane === "department")) return decision as NativeTopologyDecision
    current = "cause" in current ? current.cause : undefined
  }
  return undefined
}

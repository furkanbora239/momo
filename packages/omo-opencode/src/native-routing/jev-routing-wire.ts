import type { JevQuestionSet } from "@oh-my-opencode/decision-core"
import { presentReferencePrice } from "../native-catalog/price-presentation"
import type { NativeCandidate, NativeJevBillingBinding, NativeJevRequest } from "./types"

// Local admission limits, not API parameters or output limits. The official
// Zen catalog lists both pinned 1.13 offers with 64,000 context. Other
// bindings inherit no published context; apply the same conservative local
// ceiling without claiming the custom server can actually fit it.
export const NATIVE_JEV_WIRE_BYTES = 16_384
export const NATIVE_JEV_MODELS_PER_BATCH = 60
export const NATIVE_JEV_MAX_STAGES = 32
export const NATIVE_JEV_MAX_ATTEMPTS = 36

export function nativeJevContext(binding: NativeJevBillingBinding): number | undefined {
  return binding.endpoint === "https://opencode.ai/zen/v1/systemone" &&
    (binding.model === "jev-1.13-free" || binding.model === "jev-1.13") ? 64_000 : undefined
}

export function nativeJevWireFits(binding: NativeJevBillingBinding, state: string, questions: JevQuestionSet,
  input = Buffer.byteLength(JSON.stringify({ model: binding.model, state, questions }))): boolean {
  // Count UTF-8 bytes of the actual serialized JSON, including double escaping.
  // Reserve framing plus every probability key and a finite decimal value,
  // regardless of how terse previous replies were.
  const output = Object.entries(questions).reduce((total, [name, question]) => total +
    128 + Buffer.byteLength(JSON.stringify(name)) + (question.type === "choice"
      ? Object.keys(question.criteria).reduce((bytes, id) => bytes + Buffer.byteLength(JSON.stringify(id)) + 28, 0)
      : 0), 0)
  return input + output + 1024 <= Math.min(NATIVE_JEV_WIRE_BYTES, nativeJevContext(binding) ?? Infinity)
}

function text(value: string | undefined, max: number): string | undefined {
  const chars = [...(value?.trim().slice(0, max) ?? "")]
  let low = 0, high = chars.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    // These fields are JSON strings inside a serialized offer, itself a
    // string on the wire. Bound escaped multibyte metadata at the source.
    if (Buffer.byteLength(JSON.stringify(JSON.stringify(chars.slice(0, mid).join("")))) - 6 <= max) low = mid
    else high = mid - 1
  }
  return chars.slice(0, low).join("") || undefined
}
const list = (values: readonly string[] | undefined, count: number, max: number) =>
  values?.slice(0, count).flatMap(value => text(value, max) ?? [])

export function compactCandidate(request: NativeJevRequest, candidate: NativeCandidate, capturedAt: number) {
  const { facts, knowledge, model } = candidate
  const published = facts.published?.source === "https://models.dev/api.json" ? facts.published : undefined
  const shared = facts.sharedCatalog
  const price = presentReferencePrice(facts.referencePrice, capturedAt)
  // Only matched, non-stale benchmark observations. The raw evidence and
  // transport remain in the ledger, not repeated in state and criteria.
  const benchmarks = shared && !shared.stale && shared.benchmarkRuns !== "unknown"
    ? shared.benchmarkRuns.slice(0, 2).map(run => ({
      source: run.sourceID, benchmark: text(run.benchmark, 48), metric: text(run.metric, 40),
      version: text(run.version, 32), score: run.score, configuration: text(run.configuration, 64),
      harness: text(run.harness ?? undefined, 48),
    })) : undefined
  let succeeded = 0, failed = 0, verified = 0
  for (const outcome of request.outcomes) {
    if (outcome.provenance !== "runtime" || outcome.taskKind !== request.input.kind || outcome.role !== candidate.role ||
        outcome.model.providerID !== model.providerID || outcome.model.id !== model.id) continue
    if (outcome.result === "success") {
      succeeded++
      if (outcome.verification === "tests" || outcome.verification === "artifact") verified++
    } else if (outcome.result === "failure" || outcome.result === "timeout") failed++
  }
  return {
    transportModelID: facts.transportModelID,
    family: text(facts.family ?? published?.family, 48),
    canonical: text(facts.canonical, 80),
    name: text(facts.displayName ?? published?.name, 72),
    description: text(published?.description, 140),
    reasoning: published?.reasoning,
    ctx: facts.contextLength ?? null,
    tools: facts.toolCall ?? null,
    capabilities: list(facts.capabilities, 6, 24),
    input: list(facts.inputModalities, 6, 16),
    output: list(facts.outputModalities, 6, 16),
    listed: facts.priceCurrency === "USD" ? [facts.inputPricePerMillion ?? null, facts.outputPricePerMillion ?? null] : undefined,
    rateSource: text(facts.priceOrigin ?? facts.priceSource, 72),
    reference: price?.currency === "USD" ? { input: price.inputPerMillion ?? null, output: price.outputPerMillion ?? null,
      kind: price.kind, asOf: text(price.asOf, 24), stale: price.stale } : undefined,
    efforts: facts.effortOptions?.length ? facts.effortOptions : undefined,
    knowledge: knowledge.known ? { summary: text(knowledge.summary, 192), strengths: list(knowledge.strengths, 2, 64),
      limits: list(knowledge.limitations, 2, 64), source: text(knowledge.source, 56) } : undefined,
    observations: benchmarks?.length ? { release: text(shared?.releaseID ?? undefined, 80), benchmarks } : undefined,
    history: succeeded || failed ? { succeeded, failed, verified } : undefined,
  }
}

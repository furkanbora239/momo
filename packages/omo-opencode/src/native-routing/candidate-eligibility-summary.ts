import { presentReferencePrice } from "../native-catalog/price-presentation"
import type { NativeCandidate } from "./types"

type Range = { min: number; max: number }
function add(range: Range | undefined, value: number | undefined): Range | undefined {
  if (value === undefined || !Number.isFinite(value) || value < 0) return range
  return range ? { min: Math.min(range.min, value), max: Math.max(range.max, value) } : { min: value, max: value }
}

/** A constant-size, anonymous census of admitted models, not a ranking or a
 * claim that a model is suitable for the task. Detailed rows go to selection. */
export function candidateEligibilitySummary(candidates: readonly NativeCandidate[]) {
  const models = [...new Map(candidates.map(row => [JSON.stringify([row.model.providerID, row.model.id]), row.facts])).values()]
  let context: Range | undefined, output: Range | undefined, tools = 0, images = 0, reasoning = 0
  let listedCount = 0, referenceCount = 0
  let referenceInput: Range | undefined, referenceOutput: Range | undefined
  for (const facts of models) {
    context = add(context, facts.contextLength)
    output = add(output, facts.maxOutputTokens)
    if (facts.toolCall === true) tools++
    if (facts.inputModalities?.includes("image")) images++
    if (facts.published?.reasoning === true || facts.reasoningVariants?.length) reasoning++
    if (facts.inputPricePerMillion !== undefined && facts.outputPricePerMillion !== undefined) listedCount++
    const reference = presentReferencePrice(facts.referencePrice)
    if (!reference) continue
    referenceCount++
    referenceInput = add(referenceInput, reference.inputPerMillion)
    referenceOutput = add(referenceOutput, reference.outputPerMillion)
  }
  return {
    models: models.length,
    capabilities: { tools, images, hasReasoningEvidence: reasoning, context, maxOutputTokens: output },
    completeListedRates: listedCount,
    publicReferenceOnlyUSDPerMillion: { models: referenceCount, input: referenceInput, output: referenceOutput },
  }
}

// MODIFIED: distinguish published rates from account billing at presentation boundaries.
import { modelsDevSource, priceRegistryFile, priceRegistryFreshMs, priceRegistryMaxAgeMs } from "./reference-prices"

type ListedRates = {
  inputPricePerMillion?: number
  outputPricePerMillion?: number
  priceSource?: string
  priceOrigin?: string
  referencePrice?: unknown
}

// Stored candidate tickets may outlive the reference or contain older schemas.
export function presentReferencePrice(value: unknown, now = Date.now()) {
  if (typeof value !== "object" || value === null) return
  const { kind, currency, source, sourceModel, revision, asOf, checkedAt, inputPerMillion, outputPerMillion } = value as Record<string, unknown>
  if (kind !== "public-api-reference" || currency !== "USD" ||
    typeof inputPerMillion !== "number" || !Number.isFinite(inputPerMillion) || inputPerMillion < 0 ||
    typeof outputPerMillion !== "number" || !Number.isFinite(outputPerMillion) || outputPerMillion < 0) return
  const common = {
    label: "REFERENCE ONLY, not account cost", kind, currency, inputPerMillion, outputPerMillion,
    basis: "Base text input/output only; excludes tiers and extras",
  }
  if (source === modelsDevSource && typeof sourceModel === "string" && /^openai\/[a-zA-Z0-9._-]{1,200}$/.test(sourceModel)) {
    return { ...common, source, sourceModel }
  }
  if (typeof revision !== "string" || !/^[a-f0-9]{40}$/.test(revision) ||
    typeof asOf !== "string" || !Number.isFinite(Date.parse(asOf)) ||
    typeof checkedAt !== "number" || !Number.isFinite(checkedAt) || checkedAt < 0) return
  const age = now - checkedAt
  if (age < 0 || age >= priceRegistryMaxAgeMs) return
  return {
    ...common, asOf, checkedAt,
    stale: age >= priceRegistryFreshMs,
    source: `https://github.com/BerriAI/litellm/blob/${revision}/${priceRegistryFile}`,
  }
}

export function nativePriceLines(model: ListedRates): string[] {
  const usd = (rate: number | undefined) => rate === undefined ? "?" : `$${rate}`
  const pair = (input: number | undefined, output: number | undefined) => `${usd(input)}/${usd(output)} in/out per M`
  const reference = presentReferencePrice(model.referencePrice)
  const lines = reference
    ? [`${reference.source === modelsDevSource ? "models.dev" : "LiteLLM"} ${"stale" in reference && reference.stale ? "stale " : ""}base ref ${pair(reference.inputPerMillion, reference.outputPerMillion)} (not billing)`]
    : []
  if (model.inputPricePerMillion !== undefined || model.outputPricePerMillion !== undefined) {
    lines.push(`Listed (${model.priceSource ?? "source unknown"}): ${pair(model.inputPricePerMillion, model.outputPricePerMillion)}`)
  }
  return lines.length ? lines : ["Price unknown"]
}

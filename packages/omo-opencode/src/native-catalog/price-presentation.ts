// MODIFIED: distinguish published rates from account billing at presentation boundaries.
import { priceRegistryFile, priceRegistryFreshMs, priceRegistryMaxAgeMs } from "./reference-prices"
import { sharedSnapshotURL } from "./shared-snapshot-source"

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
  const { kind, currency, revision, asOf, checkedAt, inputPerMillion, outputPerMillion, upstreamURL } = value as Record<string, unknown>
  const rate = (number: unknown): number is number => typeof number === "number" && Number.isFinite(number) && number >= 0
  if (kind === "shared-catalog-reference") {
    if (currency !== "USD" || typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision) ||
      typeof asOf !== "string" || !Number.isFinite(Date.parse(asOf)) ||
      typeof checkedAt !== "number" || !Number.isFinite(checkedAt) || checkedAt < 0 ||
      (inputPerMillion !== undefined && !rate(inputPerMillion)) || (outputPerMillion !== undefined && !rate(outputPerMillion)) ||
      (inputPerMillion === undefined && outputPerMillion === undefined) || typeof upstreamURL !== "string") return
    const age = now - checkedAt
    if (age < 0 || age >= priceRegistryMaxAgeMs) return
    return {
      label: "REFERENCE ONLY, not account cost", kind, basis: "Public base input/output listed rates; excludes tiers and extras",
      currency, inputPerMillion, outputPerMillion, asOf, checkedAt, revision, upstreamURL,
      stale: age >= priceRegistryFreshMs, source: sharedSnapshotURL(revision),
    }
  }
  if (kind !== "public-api-reference" || currency !== "USD" || typeof revision !== "string" || !/^[a-f0-9]{40}$/.test(revision) ||
    typeof asOf !== "string" || !Number.isFinite(Date.parse(asOf)) ||
    typeof checkedAt !== "number" || !Number.isFinite(checkedAt) || checkedAt < 0 ||
    typeof inputPerMillion !== "number" || !Number.isFinite(inputPerMillion) || inputPerMillion < 0 ||
    typeof outputPerMillion !== "number" || !Number.isFinite(outputPerMillion) || outputPerMillion < 0) return
  const age = now - checkedAt
  if (age < 0 || age >= priceRegistryMaxAgeMs) return
  return {
    label: "REFERENCE ONLY, not account cost",
    kind,
    basis: "Base text input/output only; excludes tiers and extras",
    currency,
    inputPerMillion, outputPerMillion, asOf, checkedAt,
    stale: age >= priceRegistryFreshMs,
    source: `https://github.com/BerriAI/litellm/blob/${revision}/${priceRegistryFile}`,
  }
}

export function nativePriceLines(model: ListedRates): string[] {
  const usd = (rate: number | undefined) => rate === undefined ? "?" : `$${rate}`
  const pair = (input: number | undefined, output: number | undefined) => `${usd(input)}/${usd(output)} in/out per M`
  const reference = presentReferencePrice(model.referencePrice)
  const lines = reference
    ? [`${reference.kind === "shared-catalog-reference" ? "Shared catalog" : "LiteLLM"} ${reference.stale ? "stale " : ""}base ref ${pair(reference.inputPerMillion, reference.outputPerMillion)} (not billing)`]
    : []
  if (model.inputPricePerMillion !== undefined || model.outputPricePerMillion !== undefined) {
    lines.push(`Listed (${model.priceSource ?? "source unknown"}): ${pair(model.inputPricePerMillion, model.outputPricePerMillion)}`)
  }
  return lines.length ? lines : ["Price unknown"]
}

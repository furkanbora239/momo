import { presentReferencePrice } from "../native-catalog/price-presentation"
import type { NativeCandidate } from "./types"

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

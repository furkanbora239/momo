import type { NativeKnowledgeFact, NativeResearchContext } from "../native-routing/types"
import type { NativeCatalogModelFacts } from "./types"
import { hasUsableModelKnowledge } from "./knowledge-facts"

export interface NativeResearchDiscoveryStatus {
  readonly scanned: number
  readonly covered: number
  readonly known: number
  readonly unknown: number
  readonly enqueued: number
  readonly contextUnavailable: boolean
}

export function createNativeResearchDiscovery(options: {
  listModels(): Promise<readonly NativeCatalogModelFacts[]> | readonly NativeCatalogModelFacts[]
  isAllowed(model: NativeCatalogModelFacts): Promise<boolean> | boolean
  knowledge(model: NativeCatalogModelFacts): Promise<NativeKnowledgeFact | undefined> | NativeKnowledgeFact | undefined
  enqueue(model: NativeCatalogModelFacts, context: NativeResearchContext): Promise<void> | void
  context(): Promise<NativeResearchContext | undefined>
}) {
  let discovering: Promise<NativeResearchDiscoveryStatus> | undefined
  async function scan(): Promise<NativeResearchDiscoveryStatus> {
    const unknown: NativeCatalogModelFacts[] = []
    const seen = new Set<string>()
    let known = 0, covered = 0
    for (const model of await options.listModels()) {
      const key = JSON.stringify([model.providerID, model.id])
      if (seen.has(key) || !model.available || !await options.isAllowed(model)) continue
      seen.add(key)
      if (hasPublishedDescription(model)) { covered++; continue }
      const fact = await options.knowledge(model)
      if (hasUsableModelKnowledge(fact)) known++
      else unknown.push(model)
    }
    const status = { scanned: covered + known + unknown.length, covered, known, unknown: unknown.length, enqueued: 0, contextUnavailable: false }
    if (unknown.length === 0) return status
    const context = await options.context()
    if (!context) return { ...status, contextUnavailable: true }
    // The durable queue owns restart deduplication, dispatch concurrency and retries.
    for (const model of unknown) await options.enqueue(model, context)
    return { ...status, enqueued: unknown.length }
  }
  return {
    discover(): Promise<NativeResearchDiscoveryStatus> {
      discovering ??= scan().finally(() => { discovering = undefined })
      return discovering
    },
  }
}


export function hasPublishedDescription(model: NativeCatalogModelFacts | undefined): boolean {
  if (model?.published?.source !== "https://models.dev/api.json") return false
  const description = model.published.description?.trim().toLowerCase()
  return Boolean(description && ![model.id, model.displayName, model.published.name, model.published.canonical]
    .some(name => name?.trim().toLowerCase() === description))
}

/** Automatic background work must not rely on endpoint-unbound legacy price claims. */
export function isAutomaticResearchExecutor(model: NativeCatalogModelFacts): boolean {
  return model.available && model.toolCall === true && model.priceSource === "models.dev" &&
    model.priceCurrency === "USD" && model.priceOrigin === "https://models.dev/api.json" &&
    model.inputPricePerMillion === 0 && model.outputPricePerMillion === 0
}

export function rankedResearchExecutors(models: readonly NativeCatalogModelFacts[], cheapest: boolean) {
  return models.flatMap<{ model: NativeCatalogModelFacts; tier: number; rate?: number }>(model => {
    if (!model.available || model.toolCall !== true || (model.type !== undefined && model.type !== "chat")) return []
    const input = model.inputPricePerMillion, output = model.outputPricePerMillion
    if (isAutomaticResearchExecutor(model)) return [{ model, tier: 0 }]
    if (!cheapest || !model.priceSource || model.priceSource === "unknown" || model.priceCurrency !== "USD"
      || input === undefined || output === undefined || input < 0 || output < 0 || !Number.isFinite(input + output) || input + output === 0) return []
    return [{ model, tier: 1, rate: input + output }]
  }).sort((a, b) => a.tier - b.tier || (a.rate !== undefined && b.rate !== undefined ? a.rate - b.rate : 0) ||
    a.model.providerID.localeCompare(b.model.providerID) || a.model.id.localeCompare(b.model.id)).map(row => row.model)
}

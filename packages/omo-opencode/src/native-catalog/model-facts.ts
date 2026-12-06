import type { ModelInfo } from "@opencode/client"
import type { NativeCatalogAdapterOptions, NativeCatalogModelFacts } from "./types"

import { selectableReasoningVariants } from "./reasoning-variants"

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function costFor(model: ModelInfo, provenanceVerified: boolean): { input?: number; output?: number } {
  if (model.cost.length === 0) return {}
  const tiers = [...model.cost].sort((left, right) => (right.tier?.size ?? 0) - (left.tier?.size ?? 0))
  const selected = tiers[0]
  return {
    ...(finiteNumber(selected?.input) === undefined || (selected.input === 0 && !provenanceVerified) ? {} : { input: selected.input }),
    ...(finiteNumber(selected?.output) === undefined || (selected.output === 0 && !provenanceVerified) ? {} : { output: selected.output }),
  }
}

export function nativeModelFacts(
  model: ModelInfo,
  priceSource: NonNullable<NativeCatalogModelFacts["priceSource"]>,
  provenanceVerified: boolean,
  liveContext?: number,
  publishedPrice?: { readonly inputPerMillion: number; readonly outputPerMillion: number; readonly source: string },
): NativeCatalogModelFacts {
  const cost = publishedPrice
    ? { input: publishedPrice.inputPerMillion, output: publishedPrice.outputPerMillion }
    : costFor(model, provenanceVerified)
  const contextLength = liveContext ?? finiteNumber(model.limit.context)
  const maxInputTokens = finiteNumber(model.limit.input)
  const maxOutputTokens = finiteNumber(model.limit.output)
  const reasoningVariants = selectableReasoningVariants(model.variants)
  const capabilities = [
    ...(model.capabilities.input.includes("image") ? ["vision"] : []),
    ...(model.capabilities.input.includes("audio") ? ["audio"] : []),
    ...(model.capabilities.input.includes("video") ? ["video"] : []),
  ]
  return {
    ...(reasoningVariants.length ? { reasoningVariants } : {}),
    providerID: model.providerID,
    id: model.id,
    ...("type" in model && typeof model.type === "string" ? { type: model.type } : {}),
    ...(model.name?.trim() ? { displayName: model.name.trim().slice(0, 160) } : {}),
    ...(model.family?.trim() ? { family: model.family.trim().slice(0, 160) } : {}),
    ...(model.canonical?.trim() ? { canonical: model.canonical.trim().slice(0, 256) } : {}),
    available: model.enabled && model.status !== "deprecated",
    priceSource: cost.input !== undefined || cost.output !== undefined ? priceSource : "unknown",
    priceCurrency: cost.input !== undefined || cost.output !== undefined ? "USD" : "unknown",
    ...(cost.input === undefined && cost.output === undefined ? {} : { priceOrigin: publishedPrice?.source ?? priceSource }),
    ...(cost.input === undefined ? {} : { inputPricePerMillion: cost.input }),
    ...(cost.output === undefined ? {} : { outputPricePerMillion: cost.output }),
    ...(contextLength === undefined ? {} : { contextLength }),
    ...(maxInputTokens === undefined ? {} : { maxInputTokens }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    toolCall: model.capabilities.tools,
    inputModalities: [...new Set(model.capabilities.input)].sort(),
    outputModalities: [...new Set(model.capabilities.output)].sort(),
    ...(capabilities.length === 0 ? {} : { capabilities }),
  }
}

export function resolveNativePriceSource(
  model: ModelInfo,
  options: NativeCatalogAdapterOptions,
): { readonly source: NonNullable<NativeCatalogModelFacts["priceSource"]>; readonly verified: boolean } {
  const explicit = options.priceProvenance?.(model)
  const hasPublishedPrice = model.cost.some((price) => price.input > 0 || price.output > 0)
  return {
    source: explicit ?? (hasPublishedPrice ? "opencode.model.list" : "unknown"),
    verified: explicit !== undefined,
  }
}

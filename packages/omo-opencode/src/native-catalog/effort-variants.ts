import type { ModelInfo, ProviderInfo } from "@opencode/client"

const levels = ["none", "minimal", "low", "medium", "high", "xhigh"] as const
type Level = typeof levels[number]
export interface NativeEffortOption {
  readonly id: string
  readonly effective: { readonly control: "reasoningEffort"; readonly value: Level }
}

const safeID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/
const maxEffortOptions = 12
type ModelVariant = ModelInfo["variants"][number]
type Mapping = { readonly layer: "body" | "settings"; readonly field: "reasoning_effort" | "reasoningEffort" }

function effortMapping(provider: ProviderInfo, model: ModelInfo, endpoint: string): Mapping | undefined {
  const sdk = model.package ?? provider.package
  const overrides = [provider.settings?.baseURL, provider.settings?.baseUrl, model.settings?.baseURL, model.settings?.baseUrl]
  if (overrides.some(url => url !== undefined && (typeof url !== "string" || url.replace(/\/+$/, "") !== endpoint))) return
  if ([provider.settings?.transport, model.settings?.transport].some(value => value !== undefined && value !== "http")) return
  // Pinned OpenCode SDK's native OpenAI handler lowers reasoningEffort into
  // the Responses/Chat schema. A compatible raw body takes the other path:
  // the SDK applies it as an HTTP body override, not a provider option.
  if (sdk === "@opencode/ai/providers/openai" && endpoint === "https://api.openai.com/v1") {
    return { layer: "settings", field: "reasoningEffort" }
  }
  if (sdk === "@opencode/ai/providers/openai-compatible" || sdk === "@opencode/ai/providers/openai/chat") {
    return { layer: "body", field: "reasoning_effort" }
  }
}

function verifyVariant(variant: ModelVariant, mapping: Mapping): NativeEffortOption | undefined {
  if (!safeID.test(variant.id) || Object.keys(variant.headers ?? {}).length ||
      Object.keys((mapping.layer === "body" ? variant.settings : variant.body) ?? {}).length) return
  const options = variant[mapping.layer] as Record<string, unknown> | undefined
  if (!options || Object.keys(options).length !== 1 || !Object.hasOwn(options, mapping.field)) return
  const value = levels.find(level => level === options[mapping.field])
  if (value === undefined) return
  return { id: variant.id, effective: { control: "reasoningEffort", value } }
}

/** Resolve only an explicit, unambiguous mapping for this observable transport.
 * This describes the control sent, not provider quality or billing. */
export function nativeEffortBindings(provider: ProviderInfo, model: ModelInfo, endpoint: string): readonly NativeEffortOption[] {
  const variants = model.variants ?? []
  const mapping = effortMapping(provider, model, endpoint.replace(/\/+$/, ""))
  if (!mapping || variants.length > 64) return []
  const counts = new Map<string, number>()
  for (const { id } of variants) counts.set(id, (counts.get(id) ?? 0) + 1)
  const options = variants.flatMap(variant => {
    const option = counts.get(variant.id) === 1 && verifyVariant(variant, mapping)
    return option ? [option] : []
  })
  return options.length > maxEffortOptions ? [] : options.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

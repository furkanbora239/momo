import type { ModelInfo } from "@opencode/client"

export const reasoningLevels = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const
const levels: ReadonlySet<string> = new Set(reasoningLevels)
export const isReasoningLevel = (value: unknown): boolean => typeof value === "string" && levels.has(value)

// Persist only IDs. A native variant can also override credentials, endpoints or
// arbitrary provider body fields. Its name alone is not evidence of effort.
export function selectableReasoningVariants(variants: ModelInfo["variants"] = []): string[] {
  const seen = new Set<string>(), duplicates = new Set<string>()
  for (const { id } of variants) {
    if (seen.has(id)) duplicates.add(id)
    seen.add(id)
  }
  return variants.filter(({ id, settings, headers, body }) => {
    if (!levels.has(id) || !settings || Object.keys(headers ?? {}).length || Object.keys(body ?? {}).length ||
      duplicates.has(id)) return false
    if (settings.reasoningEffort === id) return Object.keys(settings).every(key => ["reasoningEffort", "reasoningSummary", "include"].includes(key)) &&
      (settings.reasoningSummary === undefined || settings.reasoningSummary === "auto") &&
      (settings.include === undefined || Array.isArray(settings.include) && settings.include.every(value => value === "reasoning.encrypted_content"))
    const thinking = settings.thinkingConfig
    return Object.keys(settings).length === 1 && thinking !== null && typeof thinking === "object" &&
      ((thinking.thinkingLevel === id && Object.keys(thinking).every(key => ["thinkingLevel", "includeThoughts"].includes(key))) ||
        (Number.isSafeInteger(thinking.thinkingBudget) && thinking.thinkingBudget >= 0 && Object.keys(thinking).every(key => ["thinkingBudget", "includeThoughts"].includes(key)))) &&
      (thinking.includeThoughts === undefined || typeof thinking.includeThoughts === "boolean")
  }).map(v => v.id)
}

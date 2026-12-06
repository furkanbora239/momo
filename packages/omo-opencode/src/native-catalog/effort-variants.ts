import type { ModelInfo } from "@opencode/client"

const levels = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"])
const safeID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/
const level = (value: unknown) => typeof value === "string" && levels.has(value)
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined

function effortFields(value: unknown): [string, unknown][] | undefined {
  if (value === undefined) return []
  const fields = object(value)
  if (!fields) return
  const normalized: [string, unknown][] = []
  for (const key of Object.keys(fields).sort()) {
    const entry = fields[key]
    if ((key === "reasoning_effort" || key === "reasoningEffort" || key === "effort") && level(entry)) normalized.push([key, entry])
    else if (key === "reasoning") {
      const reasoning = object(entry)
      if (!reasoning || !level(reasoning.effort) || Object.keys(reasoning).some(field => field !== "effort" && field !== "summary") ||
          (reasoning.summary !== undefined && (typeof reasoning.summary !== "string" || !["auto", "concise", "detailed"].includes(reasoning.summary)))) return
      normalized.push([key, [reasoning.effort, reasoning.summary ?? null]])
    } else if (key === "thinking") {
      const thinking = object(entry)
      if (!thinking || Object.keys(thinking).some(field => field !== "type" && field !== "budget_tokens") ||
          typeof thinking.type !== "string" || !["adaptive", "enabled", "disabled"].includes(thinking.type) ||
          (thinking.type === "enabled" ? typeof thinking.budget_tokens !== "number" || !Number.isSafeInteger(thinking.budget_tokens) || thinking.budget_tokens <= 0
            : thinking.budget_tokens !== undefined)) return
      normalized.push([key, [thinking.type, thinking.budget_tokens ?? null]])
    } else return
  }
  return normalized
}

/** Select only explicit native variants with observable effort-only options.
 * Opaque aliases and variants that can override transport are not offered. */
export function nativeEffortBindings(model: ModelInfo) {
  const variants = model.variants ?? []
  const counts = new Map<string, number>()
  for (const { id } of variants) counts.set(id, (counts.get(id) ?? 0) + 1)
  return variants.flatMap(variant => {
    if (!safeID.test(variant.id) || counts.get(variant.id) !== 1 || Object.keys(variant.headers ?? {}).length) return []
    const body = effortFields(variant.body)
    const settings = effortFields(variant.settings)
    if (!body || !settings || body.length + settings.length === 0) return []
    return [{ id: variant.id, settings, body }]
  }).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

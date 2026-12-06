import { createHash } from "node:crypto"
import type { ModelInfo, ProviderInfo } from "@opencode/client"
import type { NativeHostRequest } from "../native-routing"
import { nativeEffortBindings } from "./effort-variants"

const identifier = /^[a-zA-Z0-9@][a-zA-Z0-9@._:/+-]{0,255}$/
const observableSettings = new Set(["baseURL", "baseUrl", "transport", "apiKey", "timeout", "headerTimeout", "chunkTimeout", "compaction"])

function endpoint(raw: unknown): string | undefined {
  // Do not canonicalize away userinfo, query strings, or opaque/encoded paths.
  // Only accept ordinary HTTP API routes; never put the URL itself in a receipt.
  if (typeof raw !== "string" || raw.length > 512 ||
      !/^https?:\/\/[a-zA-Z0-9.[\]:-]+(?:\/[a-zA-Z0-9._~/-]*)?$/i.test(raw) ||
      /(?:^|\/)\.\.?(?:\/|$)/.test(raw)) return
  const url = URL.parse(raw)
  if (!url || url.username || url.password || url.search || url.hash) return
  return url.href
}

function transportLayer(layer: ModelInfo | ProviderInfo) {
  // Overrides can select a different deployment. Their contents must not be
  // copied or hashed. Binding unavailability does not affect menu admission.
  if (Object.keys(layer.headers ?? {}).length || Object.keys(layer.body ?? {}).length ||
      Object.keys(layer.settings ?? {}).some(key => !observableSettings.has(key))) return
  const upper: unknown = layer.settings?.baseURL
  const lower: unknown = layer.settings?.baseUrl
  const urls = [upper, lower].filter(value => value !== undefined).map(endpoint)
  if (urls.some(url => url === undefined || url !== urls[0])) return
  const transport: unknown = layer.settings?.transport
  if (transport !== undefined && transport !== "http" && transport !== "websocket") return
  if ([layer.package, layer.canonical].some(id => id !== undefined &&
      (typeof id !== "string" || !identifier.test(id) || id.includes("://")))) return
  return [layer.package ?? null, layer.canonical ?? null, urls[0] ?? null, transport ?? null] as const
}

/** Scope: the observable native provider/model transport, not credentials or catalog evidence. */
export function nativeRuntimeBinding(provider: ProviderInfo, model: ModelInfo) {
  if (provider.id !== model.providerID || !provider.package ||
      [provider.id, provider.integrationID, model.id, model.modelID].some(id =>
        id !== undefined && (typeof id !== "string" || !identifier.test(id) || id.includes("://")))) return
  const providerLayer = transportLayer(provider)
  const modelLayer = transportLayer(model)
  // Without a concrete endpoint the SDK may infer one from private options
  // that are not available as a resolved public transport.
  const url = modelLayer?.[2] ?? providerLayer?.[2]
  if (!providerLayer || !modelLayer || !url) return
  const efforts = nativeEffortBindings(provider, model, url)
  const transport = `v1:${createHash("sha256").update(JSON.stringify([
    provider.id, provider.integrationID ?? null, model.id, model.modelID, providerLayer, modelLayer,
    ...(efforts.length ? [efforts] : []),
  ])).digest("hex")}`
  return { transport, efforts, endpoint: url, sdk: model.package ?? provider.package }
}

export function nativeRuntimeTransport(provider: ProviderInfo, model: ModelInfo): string | undefined {
  return nativeRuntimeBinding(provider, model)?.transport
}

/** Only export known public SDK identifiers. A custom package or private
 * endpoint remains bound by the fingerprint, not disclosed to the manager. */
export function nativeTargetConfiguration(provider: ProviderInfo, model: ModelInfo, binding: NonNullable<ReturnType<typeof nativeRuntimeBinding>>) {
  const publicAdapters = ["@opencode/ai/providers/openai", "@opencode/ai/providers/openai-compatible", "@opencode/ai/providers/openai/chat"]
  return { modelEnabled: model.enabled, providerActivation: provider.activation,
    endpointScheme: binding.endpoint.startsWith("https:") ? "https" as const : "http" as const,
    ...(publicAdapters.includes(binding.sdk) ? { sdk: binding.sdk } : {}) }
}

/** These observations are ephemeral. Never include URLs, bodies or headers in a receipt. */
export async function matchesHostRequest(binding: NonNullable<ReturnType<typeof nativeRuntimeBinding>>, model: ModelInfo,
  variant: string | undefined, host: NativeHostRequest) {
  const base = binding.endpoint.replace(/\/+$/, "")
  if (host.baseURL !== undefined && endpoint(host.baseURL)?.replace(/\/+$/, "") !== base) return false
  const request = host.request
  if (!request) return true
  const url = new URL(request.url)
  if (url.username || url.password || !(url.origin + url.pathname).startsWith(base + "/")) return false
  const route = (url.origin + url.pathname).slice(base.length)
  if (["@opencode/ai/providers/openai-compatible", "@opencode/ai/providers/openai/chat"].includes(binding.sdk) && route !== "/chat/completions") return false
  if (binding.sdk === "@opencode/ai/providers/openai" && !["/responses", "/chat/completions"].includes(route)) return false
  if (/\/(chat\/completions|responses|messages)$/.test(url.pathname)) {
    const body = await request.clone().json()
    if (!body || typeof body !== "object" || !("model" in body) || body.model !== model.modelID) return false
    const effort = binding.efforts.find(option => option.id === variant)
    if (effort) {
      const reasoning = "reasoning" in body ? body.reasoning : undefined
      const applied = "reasoning_effort" in body ? body.reasoning_effort :
        reasoning && typeof reasoning === "object" && "effort" in reasoning ? reasoning.effort : undefined
      if (applied !== effort.effective.value) return false
    }
  }
  return request === host.request
}

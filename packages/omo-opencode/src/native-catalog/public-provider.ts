import type { ModelInfo, ProviderInfo } from "@opencode/client"

/** Public admission is limited to the native official provider, never a custom endpoint. */
export function isOfficialPublicProvider(provider: ProviderInfo, model?: Pick<ModelInfo, "settings">): boolean {
  if (provider.id !== "opencode") return false
  return [provider.settings?.baseURL, provider.settings?.baseUrl, model?.settings?.baseURL, model?.settings?.baseUrl].every(endpoint => {
    if (endpoint === undefined) return true
    if (typeof endpoint !== "string") return false
    return ["https://opencode.ai/zen/v1", "https://opencode.ai/inference/openai/v1"].includes(endpoint.replace(/\/+$/, ""))
  })
}

// This is the resolved OpenCode 2.4.5 built-in chat binding, not the separate
// /zen/v1/systemone Jev manager, a generic SDK transport, or a price inference.
const zenPackage = "@opencode/ai/providers/openai-compatible"
const zenEndpoint = "https://opencode.ai/inference/openai/v1"
const anonymousZenModels = new Set(["mimo-v2.6-flash-free", "nemotron-3.5-lightning-free", "longcat-2.5-preview-free"])
export function knownNativeAnonymousModel(provider: ProviderInfo, model: ModelInfo): boolean {
  if (provider.id !== "opencode" || provider.integrationID !== "opencode" ||
    (provider.canonical !== undefined && provider.canonical !== provider.id) ||
    provider.package !== zenPackage || (model.package !== undefined && model.package !== zenPackage) ||
    model.providerID !== provider.id || model.modelID !== model.id || !anonymousZenModels.has(model.modelID) ||
    (model.canonical !== undefined && model.canonical !== provider.id && model.canonical !== `${provider.id}/${model.modelID}`) ||
    !model.enabled || model.status === "deprecated" || !model.cost.length ||
    !model.cost.every(tier => tier.input === 0 && tier.output === 0)) return false

  const endpoints = [provider.settings?.baseURL, provider.settings?.baseUrl, model.settings?.baseURL, model.settings?.baseUrl]
    .filter(endpoint => endpoint !== undefined)
  return endpoints.length > 0 && endpoints.every(endpoint => endpoint === zenEndpoint || endpoint === `${zenEndpoint}/`) &&
    [provider, model].every(layer => !Object.keys(layer.headers ?? {}).length && !Object.keys(layer.body ?? {}).length &&
      (layer.settings?.transport === undefined || layer.settings.transport === "http"))
}

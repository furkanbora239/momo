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

// Previously verified anonymous Zen transports, not a suffix or price inference.
// See notes/qa/native-free-jev-catalog-20261019.json. Also require OpenCode to
// still register and list an exact zero-priced live model.
const anonymousZenModels = new Set(["mimo-v2.6-flash-free", "nemotron-3.5-lightning-free", "longcat-2.5-preview-free"])
export function knownNativeAnonymousModel(provider: ProviderInfo, model: ModelInfo): boolean {
  return model.providerID === provider.id && model.modelID === model.id && model.enabled && model.status !== "deprecated" &&
    (!provider.canonical || provider.canonical === "opencode") && isOfficialPublicProvider(provider, model) &&
    !Object.keys(provider.headers ?? {}).length && !Object.keys(provider.body ?? {}).length &&
    !Object.keys(model.headers ?? {}).length && !Object.keys(model.body ?? {}).length &&
    anonymousZenModels.has(model.modelID) && model.cost.length > 0 && model.cost.every(tier => tier.input === 0 && tier.output === 0)
}

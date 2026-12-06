import type { ConnectionInfo, ModelInfo, ProviderInfo } from "@opencode/client"

const responses = "@opencode/ai/providers/openai/responses"
const endpoint = "https://api.openai.com/v1"

// Match both effective layers, not just the winning model override. Unknown
// settings can change the endpoint or supply authentication independently.
function officialLayer(layer: ProviderInfo | ModelInfo) {
  const settings = layer.settings
  return layer.package === responses && settings?.baseURL === endpoint &&
    Object.keys(settings).every(key => ["baseURL", "transport", "compaction", "encoding"].includes(key)) &&
    !Object.keys(layer.headers ?? {}).length && !Object.keys(layer.body ?? {}).length
}

export function officialOpenAIResponses(provider: ProviderInfo | undefined, model: ModelInfo) {
  return provider?.id === "openai" && provider.integrationID === "openai" && model.providerID === "openai" &&
    model.id === model.modelID && (!model.canonical || model.canonical === `openai/${model.id}`) &&
    (!provider.canonical || provider.canonical === "openai") && officialLayer(provider) && officialLayer(model) &&
    (model.variants ?? []).every(variant => !Object.keys(variant.headers ?? {}).length && !Object.keys(variant.body ?? {}).length &&
      Object.keys(variant.settings ?? {}).every(key => ["reasoningEffort", "reasoningSummary", "include"].includes(key)))
}

export function sameOpenAIConnection(before: ConnectionInfo | undefined, after: ConnectionInfo | undefined) {
  if (!before || !after || before.status || after.status) return false
  if (before.type === "env") return after.type === "env" && before.name === after.name
  return after.type === "credential" && before.method === after.method && before.id === after.id
}

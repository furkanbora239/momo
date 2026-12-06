// MODIFIED: public API list-price evidence, not account billing.
import type { ModelInfo, ProviderInfo } from "@opencode/client"

export const priceRegistryURL = "https://github.com/BerriAI/litellm.git"
export const priceRegistryFile = "model_prices_and_context_window.json"
export const priceRegistryFreshMs = 24 * 60 * 60 * 1000
export const priceRegistryMaxAgeMs = 30 * priceRegistryFreshMs

const transports = {
  openai: { packages: ["openai", "openai/responses"], endpoints: ["https://api.openai.com/v1"], prefix: "" },
  anthropic: { packages: ["anthropic"], endpoints: ["https://api.anthropic.com", "https://api.anthropic.com/v1"], prefix: "" },
  openrouter: { packages: ["openrouter"], endpoints: ["https://openrouter.ai/api/v1"], prefix: "openrouter/" },
} as const

type ProviderID = keyof typeof transports
type Rates = { readonly inputPerMillion: number; readonly outputPerMillion: number }
interface GitReferencePrice extends Rates {
  readonly kind: "public-api-reference"
  readonly currency: "USD"
  readonly source: string
  readonly revision: string
  readonly checkedAt: number
  /** Upstream commit time, not the date on which an individual tariff changed. */
  readonly asOf: string
}

export interface SharedReferencePrice {
  readonly kind: "shared-catalog-reference"
  readonly currency: "USD"
  readonly source: string
  readonly revision: string
  readonly upstreamURL: string
  readonly checkedAt: number
  readonly asOf: string
  readonly inputPerMillion?: number
  readonly outputPerMillion?: number
}

export type NativeReferencePrice = GitReferencePrice | SharedReferencePrice

export interface PriceRegistrySnapshot {
  readonly revision: string
  readonly asOf: string
  readonly checkedAt: number
  readonly rates: Record<string, Rates>
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function rate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

export function parseRegistryRates(payload: unknown): PriceRegistrySnapshot["rates"] {
  if (!record(payload) || !record(payload.sample_spec)) throw new Error("Invalid price registry schema")
  const prices: PriceRegistrySnapshot["rates"] = {}
  for (const [key, row] of Object.entries(payload)) {
    if (!record(row) || typeof row.litellm_provider !== "string" || !Object.hasOwn(transports, row.litellm_provider) ||
      row.mode !== "chat" || (row.currency !== undefined && row.currency !== "USD")) continue
    const providerID = row.litellm_provider as ProviderID
    const { prefix } = transports[providerID]
    if (!key.startsWith(prefix)) continue
    const modelID = key.slice(prefix.length)
    // Import only the ordinary text-token base pair. Never convert mixed-unit
    // rows, and never treat threshold, cache or service tiers as a complete tariff.
    if (!modelID || (prefix === "" && modelID.includes("/"))) continue
    if (Object.keys(row).some(field => /^(?:input|output)_cost_per_/.test(field) && !/^(?:input|output)_cost_per_token(?:_|$)/.test(field))) continue
    const input = row.input_cost_per_token, output = row.output_cost_per_token
    if (!rate(input) || !rate(output) || !rate(input * 1e6) || !rate(output * 1e6)) continue
    prices[`${providerID}/${modelID}`] = { inputPerMillion: input * 1e6, outputPerMillion: output * 1e6 }
  }
  if (!Object.keys(prices).length) throw new Error("Empty price registry")
  return prices
}

export function parseRegistrySnapshot(raw: string): PriceRegistrySnapshot {
  const value: unknown = JSON.parse(raw)
  if (!record(value) || typeof value.revision !== "string" || !/^[a-f0-9]{40}$/.test(value.revision) ||
    typeof value.asOf !== "string" || !Number.isFinite(Date.parse(value.asOf)) ||
    !rate(value.checkedAt) || !record(value.rates) || !Object.keys(value.rates).length ||
    !Object.values(value.rates).every(row => record(row) && rate(row.inputPerMillion) && rate(row.outputPerMillion))) {
    throw new Error("Invalid cached price registry")
  }
  return value as unknown as PriceRegistrySnapshot
}

function matchesLayer(layer: ProviderInfo | ModelInfo, transport: (typeof transports)[ProviderID]): boolean {
  if (layer.package !== undefined) {
    const sdk = layer.package.replace(/^aisdk:/, "")
    const pkg = sdk === "@openrouter/ai-sdk-provider" ? "openrouter" : sdk.replace(/^(@ai-sdk\/|@opencode\/ai\/providers\/)/, "")
    if (!transport.packages.some(name => name === pkg)) return false
    if (sdk === pkg) return false
  }
  return [layer.settings?.baseURL, layer.settings?.baseUrl].every(endpoint => endpoint === undefined ||
    typeof endpoint === "string" && transport.endpoints.some(official => official === endpoint.replace(/\/+$/, ""))) &&
    !Object.keys(layer.headers ?? {}).length && !Object.keys(layer.body ?? {}).length
}

export function matchesReferenceTransport(model: ModelInfo, provider: ProviderInfo | undefined, requireExplicitEndpoint = false): boolean {
  if (!provider || !provider.package || provider.id !== model.providerID || !Object.hasOwn(transports, provider.id)) return false
  if ((provider.canonical && provider.canonical !== provider.id) ||
    (model.canonical && model.canonical !== `${provider.id}/${model.modelID}`)) return false
  const transport = transports[provider.id as ProviderID]
  if (requireExplicitEndpoint && [provider.settings?.baseURL, provider.settings?.baseUrl, model.settings?.baseURL, model.settings?.baseUrl].every(endpoint => endpoint === undefined)) return false
  return matchesLayer(provider, transport) && matchesLayer(model, transport)
}

export function registryPrice(snapshot: PriceRegistrySnapshot | undefined, model: ModelInfo, provider: ProviderInfo | undefined): NativeReferencePrice | undefined {
  if (!snapshot || !matchesReferenceTransport(model, provider)) return
  const key = `${model.providerID}/${model.modelID}`
  const rates = Object.hasOwn(snapshot.rates, key) ? snapshot.rates[key] : undefined
  if (!rates) return
  return {
    ...rates, kind: "public-api-reference", currency: "USD",
    source: `https://github.com/BerriAI/litellm/blob/${snapshot.revision}/${priceRegistryFile}`,
    revision: snapshot.revision, asOf: snapshot.asOf, checkedAt: snapshot.checkedAt,
  }
}

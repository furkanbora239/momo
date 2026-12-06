import { expect, test } from "bun:test"
import type { ConnectionInfo, ModelInfo, ProviderInfo } from "@opencode/client"
import { createNativeCatalogAdapter } from "./adapter"
import { publishedModelEntries } from "./published-models"
import type { NativeCatalogContext } from "./types"
import { rankedResearchExecutors } from "./research-discovery"

const layer = { package: "@opencode/ai/providers/openai/responses", settings: { baseURL: "https://api.openai.com/v1" } }
const provider: ProviderInfo = { ...layer, id: "openai", integrationID: "openai", name: "OpenAI", activation: "enabled" }
const ref = { providerID: "openai", id: "gpt-6.1-terra" }
const model = { ...layer, ...ref, modelID: ref.id, enabled: true, cost: [], limit: { context: 128000 },
  capabilities: { tools: true, input: ["text"], output: ["text"] } } as unknown as ModelInfo
const entry = { id: ref.id, description: "Reference only", reasoning: false, canonical_model_id: `openai/${ref.id}`, cost: { input: 1, output: 5 } }
const payload = { openai: { id: "openai", npm: "@ai-sdk/openai", models: { [ref.id]: entry } } }
const read = (m: ModelInfo, p: ProviderInfo) => publishedModelEntries(payload, [m], [p])

test("exact native Responses identity imports public rates only as reference", () => {
  expect([...read(model, provider).values()]).toEqual([{ source: "https://models.dev/api.json", canonical: entry.canonical_model_id, description: entry.description, reasoning: false,
    referencePrice: { kind: "public-api-reference", currency: "USD", source: "https://models.dev/api.json", sourceModel: "openai/gpt-6.1-terra", inputPerMillion: 1, outputPerMillion: 5 } }])
  for (const p of [{ ...provider, id: "other" }, { ...provider, integrationID: "other" }, { ...provider, package: "custom" },
    { ...provider, settings: { baseURL: "https://api.openai.com.evil.test/v1" } }, { ...provider, settings: { ...layer.settings, apiKey: "override" } }]) {
    expect(read(model, p).size).toBe(0)
  }
  for (const m of [{ ...model, id: "alias" }, { ...model, modelID: "other" }, { ...model, canonical: "elsewhere" },
    { ...model, settings: {} }, { ...model, headers: { Authorization: "override" } },
    { ...model, variants: [{ id: "high", settings: { baseURL: "https://other.test" } }] }]) expect(read(m, provider).size).toBe(0)
})

test("OAuth reference is neither metered pricing nor researched knowledge", async () => {
  const source = { type: "credential", method: "oauth", id: "source", label: "synthetic" } as const
  const connection: ConnectionInfo = source
  const adapter = createNativeCatalogAdapter({
    context: {
      provider: { list: async () => ({ data: [provider] }) }, model: { list: async () => ({ data: [model] }) },
      integration: { connection: { active: async () => connection } },
    } as unknown as NativeCatalogContext,
    readHealth: () => ({}), readToggles: () => ({ version: 1, updatedAt: "", disabled: [] }),
    readPublishedModels: async () => read(model, provider),
    knowledgeStore: { read: () => undefined, readEntry: () => undefined, upsert: () => undefined, readPrice: () => ({
      currency: "USD", inputPerMillion: 1, outputPerMillion: 5, source: "https://api.openai.com/",
    }) },
  })
  const [fact] = await adapter.catalog.listAvailable()
  expect(fact).toMatchObject({ priceCurrency: "unknown", priceSource: "unknown", published: { canonical: entry.canonical_model_id } })
  expect(fact.inputPricePerMillion).toBeUndefined()
  expect(fact.outputPricePerMillion).toBeUndefined()
  expect(fact.referencePrice).toMatchObject({ inputPerMillion: 1, outputPerMillion: 5 })
  expect(fact.published).not.toHaveProperty("referencePrice")
  expect((await adapter.knowledge.get(ref)).known).toBe(true) // Independent bundled card, not a price-derived profile.
  expect(rankedResearchExecutors([fact], true)).toEqual([])
})

test("an incomplete public price or a lookalike model does not create a reference", () => {
  const incomplete = { openai: { ...payload.openai, models: { [model.id]: { ...entry, cost: { input: 1 } } } } }
  const [reference] = publishedModelEntries(incomplete, [model], [provider]).values()
  expect(reference.referencePrice).toBeUndefined()
  expect(read({ ...model, id: "gpt-6.1-terra-preview", modelID: "gpt-6.1-terra-preview" }, provider).size).toBe(0)
})

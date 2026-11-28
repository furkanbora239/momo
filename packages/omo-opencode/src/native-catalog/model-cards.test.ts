import { describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { candidateCriteria } from "../native-routing/jev-staged-selection"
import { createNativeCatalogAdapter } from "./adapter"
import { createJobClassDefinitions } from "./job-class-definitions"
import { jobClassificationFingerprint } from "./job-classification-identity"
import { jobClassificationInput } from "./job-classification-input"
import { ModelCardSchema, ModelCatalogSchema, readBundledModelKnowledge } from "./model-cards"
import type { NativeCatalogContext } from "./types"

const card = {
  canonical: "vendor/model", aliases: ["model"], summary: "Documented model", strengths: ["Code"], limitations: ["Unknown research quality"],
  sources: ["https://vendor.test/model"], researchedAt: "2026-10-19T00:00:00Z",
}

describe("shared model cards", () => {
  it("reuses exact model identity across providers without sharing provider prices", () => {
    for (const providerID of ["opencode", "new-endpoint"]) {
      const model = { providerID, id: "mimo-v2.6-flash-free" }
      const fact = readBundledModelKnowledge(model)
      expect(fact).toMatchObject({ known: true, model })
      expect(Object.keys(fact!)).toEqual(["model", "known", "summary", "strengths", "limitations", "source", "verifiedAt"])
    }
  })

  it("resolves transport identity without guessing from an arbitrary local alias", () => {
    const model = { providerID: "custom", id: "my-worker" }
    expect(readBundledModelKnowledge(model)).toBeUndefined()
    expect(readBundledModelKnowledge(model, { transportID: "LongCat-2.5-Preview" })).toMatchObject({ model, known: true })
    expect(readBundledModelKnowledge({ ...model, id: "longcat-2.5-preview-unknown" })).toBeUndefined()
    expect(readBundledModelKnowledge({ ...model, id: "MIMO-V2.6-FLASH-FREE" })).toBeUndefined()
  })

  it("rejects canonical contradictions and ambiguous known aliases", () => {
    const model = { providerID: "custom", id: "mimo-v2.6-flash-free" }
    expect(readBundledModelKnowledge(model, { canonical: "vendor/unknown" })).toBeUndefined()
    expect(readBundledModelKnowledge(model, { canonical: "meituan/longcat-2.5-preview" })).toBeUndefined()
    expect(readBundledModelKnowledge(model, { transportID: "longcat-2.5-preview" })).toBeUndefined()
  })

  it("does not expose mutable references to the bundled registry", () => {
    const model = { providerID: "custom", id: "nemotron-3.5-lightning" }
    const fact = readBundledModelKnowledge(model)
    const strengths = [...fact!.strengths!]
    if (Array.isArray(fact!.strengths)) fact!.strengths.push("untrusted")
    expect(readBundledModelKnowledge(model)?.strengths).toEqual(strengths)
  })

  it("rejects malformed evidence, private provider fields and duplicate identities", () => {
    expect(ModelCardSchema.safeParse(card).success).toBe(true)
    for (const change of [
      { sources: [] }, { sources: ["file:///private"] }, { sources: ["https://secret@vendor.test/"] },
      { sources: ["https://vendor.test/?API_KEY=secret"] }, { researchedAt: "yesterday" }, { aliases: ["model", "model"] }, { aliases: ["vendor/model"] },
      { price: { input: 0 } }, { endpoint: "https://provider.test" }, { canonical: " vendor/model" },
    ]) expect(ModelCardSchema.safeParse({ ...card, ...change }).success).toBe(false)
    expect(ModelCatalogSchema.safeParse({ version: 1, models: [card, { ...card, canonical: "other", aliases: ["model"] }] }).success).toBe(false)
    expect(ModelCatalogSchema.safeParse({ version: 1, models: [card, { ...card, canonical: "model", aliases: [] }] }).success).toBe(false)
  })
})


it("does not equate a fixed Flash-RL checkpoint with the updated hosted Flash API identity", () => {
  expect(readBundledModelKnowledge({ providerID: "weights", id: "XiaomiMiMo/MiMo-V2.6-Flash-RL" })).toBeUndefined()
  expect(readBundledModelKnowledge({ providerID: "opencode", id: "mimo-v2.6-flash-free" })?.known).toBe(true)
})

const openAIIDs = ["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.2-astra"]

it("resolves each exact OpenAI identity without borrowing a neighboring release", () => {
  for (const id of openAIIDs) {
    const model = { providerID: "openai", id }
    const fact = readBundledModelKnowledge(model)
    expect(fact).toMatchObject({ model, known: true })
    expect(fact?.source?.split(", ")).toContain(`https://developers.openai.com/api/docs/models/${id}`)
    expect(readBundledModelKnowledge(model, { canonical: `openai/${id}`, transportID: id })).toEqual(fact)
    expect(readBundledModelKnowledge({ ...model, id: `${id}-unverified` })).toBeUndefined()
    const alias = { providerID: "fixture", id: "local-alias" }
    expect(readBundledModelKnowledge(alias, { transportID: id })).toEqual({ ...fact, model: alias })
    expect(readBundledModelKnowledge(model, { canonical: "openai/gpt-5.6-sol" })).toBeUndefined()
  }
})

it("includes bundled evidence in classification even with covered metadata and provenance-only local entries", async () => {
  const home = mkdtempSync(join(tmpdir(), "momo-openai-cards-"))
  try {
    const location = { directory: home }
    const context = {
      provider: { list: async () => ({ location, data: [{ id: "openai", activation: "enabled", package: "aisdk:@ai-sdk/openai" }] }) },
      model: { list: async () => ({ location, data: openAIIDs.map((id) => ({
        id, modelID: id, providerID: "openai", name: id, enabled: true, status: "active", cost: [],
        capabilities: { tools: true, input: ["text", "image"], output: ["text"] }, limit: {},
      })) }) },
    } as unknown as NativeCatalogContext
    const published = { source: "https://models.dev/api.json", description: "Existing published description." }
    const adapter = createNativeCatalogAdapter({
      homeDirectory: home, context,
      readPublishedModels: async () => new Map(openAIIDs.map(id => [`openai/${id}`, published])),
      fetchImpl: async () => { throw new Error("This test requires no network") },
    })
    for (const id of openAIIDs) adapter.knowledgeStore.upsert({
      providerID: "openai", id, sources: [published.source], researchedAt: "2026-01-01T00:00:00Z",
    })
    const { models } = await adapter.refresh()
    expect(models.map(model => model.id)).toEqual(openAIIDs)
    const definitions = createJobClassDefinitions()
    for (const model of models) {
      const ref = { providerID: model.providerID, id: model.id }
      const fact = await adapter.knowledge.get(ref)
      const bundled = readBundledModelKnowledge(ref)
      expect(fact).toEqual(bundled)
      if (!fact) throw new Error(`Missing bundled knowledge for ${ref.id}`)
      const previous = jobClassificationInput(model)
      const current = jobClassificationInput(model, fact)
      expect(previous.evidence.some(row => row.source === published.source)).toBe(true)
      expect(current.evidence).toContainEqual({
        source: bundled?.source,
        facts: { summary: bundled?.summary, strengths: [...(bundled?.strengths ?? [])].sort(), limitations: [...(bundled?.limitations ?? [])].sort() },
      })
      expect(jobClassificationFingerprint(definitions, current)).not.toBe(jobClassificationFingerprint(definitions, previous))
      const criteria = candidateCriteria([{ model: ref, role: "worker", facts: model, knowledge: fact }])
      expect(JSON.parse(criteria[`worker|openai/${ref.id}`] ?? "null")).toMatchObject({ knowledge: fact, published })
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

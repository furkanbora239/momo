// MODIFIED: validate public catalog joins without provider credentials or inference.
import { expect, test } from "bun:test"
import type { ModelInfo, ProviderInfo } from "@opencode/client"
import type { JevClient } from "@oh-my-opencode/decision-core"
import { selectJobClassModel } from "../native-routing/job-class-selection"
import { presentReferencePrice } from "./price-presentation"
import { parseSharedCatalogSnapshot } from "./shared-snapshot"
import { sharedSnapshotFacts } from "./shared-snapshot-facts"

const asOf = "2026-12-06T00:00:00Z"
const source = "https://example.test/catalog"
const sha256 = "a".repeat(64)
const offer = { providerID: "openai", modelID: "example-v1", releaseID: "openai/example-v1", inputUSDPerMillion: 0, outputUSDPerMillion: null, sourceID: "models.dev" }
const provenance = { url: "https://example.test/source", license: "Fixture", licenseURL: "https://example.test/license", attribution: "QA", collectedAt: asOf, sha256 }
const revision = "b".repeat(40)
const sources = [
  { ...provenance, id: "models.dev", revision },
  { ...provenance, id: "livebench", revision: sha256, cohort: "20261106", configurationCitation: provenance.url, configurationSHA256: sha256 },
  { ...provenance, id: "arena", revision, track: "text", split: "latest", styleControlled: false },
]
const runBase = { releaseID: offer.releaseID, score: 12, harness: null, label: "ExamPle", resultDate: null, configuration: "effort:max" }
const runs = [
  { ...runBase, sourceID: "livebench", benchmark: "coding", metric: "mean-task-score-0-100", version: "v2/20261106", publicationDate: null },
  { ...runBase, sourceID: "arena", benchmark: "coding", metric: "Bradley-Terry rating", version: revision, publicationDate: "2026-12-04" },
]
const snapshot = {
  schemaVersion: 1, asOf, producerRevision: revision, aliasTableSHA256: sha256,
  offers: [offer], sources, runs, releases: [{ releaseID: offer.releaseID }], registry: [],
  aliases: runs.map(run => ({ sourceID: run.sourceID, label: run.label, releaseID: run.releaseID, configuration: run.configuration,
    sourceRevision: run.sourceID === "livebench" ? sha256 : revision, sourceSHA256: sha256, citation: provenance.url })),
}
const provider = { id: "openai", package: "aisdk:@ai-sdk/openai", settings: { baseURL: "https://api.openai.com/v1" } } as ProviderInfo
const model = { providerID: "openai", id: "configured-menu-alias", modelID: offer.modelID } as ModelInfo

test("joins exact release observations without attesting runtime configuration", () => {
  const reading = { snapshot: parseSharedCatalogSnapshot(snapshot), source, checkedAt: Date.parse(asOf), stale: false,
    manifest: { schemaVersion: 1 as const, asOf, sha256, bytes: 100, path: `snapshots/${sha256}.json` } }
  const facts = sharedSnapshotFacts(reading, model, provider)
  expect(facts?.sharedCatalog).toMatchObject({ releaseID: offer.releaseID, revision: sha256, benchmarkRuns: [
    { applicability: "unverified-runtime-configuration", sourceID: "livebench", harness: null, version: "v2/20261106", score: 12, publicationDate: null },
    { applicability: "unverified-runtime-configuration", sourceID: "arena", harness: null, version: revision, score: 12, publicationDate: "2026-12-04" },
  ] })
  expect(presentReferencePrice(facts?.referencePrice, reading.checkedAt)).toMatchObject({ kind: "shared-catalog-reference", inputPerMillion: 0, outputPerMillion: undefined })
  expect(sharedSnapshotFacts(reading, { ...model, modelID: "ExamPle" }, provider)).toBeUndefined()
  expect(sharedSnapshotFacts(reading, { ...model, modelID: "example-v1-free" }, provider)).toBeUndefined()
  expect(sharedSnapshotFacts(reading, model, { ...provider, settings: { baseURL: "https://example.test/proxy" } })).toBeUndefined()
  expect(sharedSnapshotFacts(reading, { ...model, settings: { baseURL: "https://example.test/proxy" } }, provider)).toBeUndefined()
  expect(sharedSnapshotFacts(reading, model, { ...provider, settings: {} })).toBeUndefined()
})

test("rejects dangling or ambiguous rows even when other offers and scores look valid", () => {
  for (const invalid of [
    { ...snapshot, offers: [...snapshot.offers, offer] },
    { ...snapshot, runs: [...snapshot.runs, { ...runs[0], score: 0 }] },
    { ...snapshot, releases: [] },
    { ...snapshot, sources: sources.filter(row => row.id !== "models.dev") },
    { ...snapshot, offers: [{ ...offer, inputUSDPerMillion: -1 }] },
    { ...snapshot, runs: [{ ...runs[0], sourceID: "undeclared" }] },
    { ...snapshot, aliases: [...snapshot.aliases, snapshot.aliases[0]] },
    { ...snapshot, aliases: [{ ...snapshot.aliases[0], sourceSHA256: "9".repeat(64) }, snapshot.aliases[1]] },
  ]) expect(() => parseSharedCatalogSnapshot(invalid)).toThrow()
})

test("bounded scores and task applicability reach both preference and task adequacy without proving ability", async () => {
  const expanded = { ...snapshot, runs: [...runs,
    ...[25, 37, 48].map((score, index) => ({ ...runs[0]!, score, benchmark: `fixture-${index}` })),
    ...[1480, 1470, 1460].map((score, index) => ({ ...runs[1]!, score, benchmark: `fixture-${index}` })),
  ] }
  const reading = { snapshot: parseSharedCatalogSnapshot(expanded), source, checkedAt: Date.parse(asOf), stale: false,
    manifest: { schemaVersion: 1 as const, asOf, sha256, bytes: 100, path: `snapshots/${sha256}.json` } }
  const facts = sharedSnapshotFacts(reading, model, provider)!
  const ref = { providerID: model.providerID, id: model.id }
  const key = `worker|${ref.providerID}/${ref.id}`
  const stages: unknown[] = []
  const brief = { prompt: "Check a change against one acceptance test", scope: "Offline fixture", acceptance: "Report an observed failure" }
  const client: JevClient = { async ask(state, questions) {
    const [name] = Object.keys(questions)
    const choice = { jobClass: "coding", role: "worker", candidate: key, modelAdequacy: "unknown" }[name!]
    if (!choice) throw new Error("Unexpected stage")
    const question = questions[name!]!
    if (question.type !== "choice") throw new Error("Expected a choice")
    if (name === "candidate" || name === "modelAdequacy") {
      const data = JSON.parse(state)
      expect(data.brief).toEqual(brief)
      stages.push(name === "candidate" ? JSON.parse(question.criteria[key]!) : data.selectedCandidate)
    }
    return { answers: { [name!]: { type: "choice", choice, confidence: name === "candidate" ? 0.2 : 0.98, probabilities: { [choice]: 1 } } },
      model: "fixture", usage: { inputTokens: 0, outputTokens: 0 }, costUsd: 0, latencyMs: 0 }
  } }
  await expect(selectJobClassModel(client, {
    decisionId: "fixture", input: { ...brief, parentRole: "orchestrator", rootSessionID: "root", parentSessionID: "root", kind: "task", topology: "direct" },
    allowedRoles: ["worker"], candidates: [{ role: "worker", model: ref, facts: { ...ref, available: true, ...facts }, knowledge: { model: ref, known: false } }],
    knowledge: [], outcomes: [], instructions: "",
  }, {
    definitions: { version: "1", classifierVersion: "1", classes: [{ id: "coding", description: "Implementation" }] },
    readClassMembership: () => [{ classId: "coding", suitability: "suitable", confidence: 0.98 }],
  })).rejects.toMatchObject({ reason: "low_confidence" })
  expect(stages).toHaveLength(2)
  expect(stages[1]).toEqual(stages[0])
  expect(stages[0]).toMatchObject({
    pricesPerMillion: { input: "unknown", output: "unknown" }, capabilities: "unknown", knowledge: "unknown",
    sharedCatalog: { benchmarkRuns: [[12, "livebench"], [25, "livebench"], [12, "arena"], [1480, "arena"]]
      .map(([score, sourceID]) => expect.objectContaining({ score, sourceID, applicability: "unverified-runtime-configuration" })) },
  })
})

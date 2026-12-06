// MODIFIED: validate public catalog joins without provider credentials or inference.
import { expect, test } from "bun:test"
import type { ModelInfo, ProviderInfo } from "@opencode/client"
import { presentReferencePrice } from "./price-presentation"
import { parseSharedCatalogSnapshot } from "./shared-snapshot"
import { sharedSnapshotFacts } from "./shared-snapshot-facts"

const asOf = "2026-12-06T00:00:00Z"
const source = "https://example.test/catalog"
const sha256 = "a".repeat(64)
const offer = { providerID: "openai", modelID: "example-v1", releaseID: "openai/example-v1", inputUSDPerMillion: 0, outputUSDPerMillion: null, sourceID: "models.dev" }
const sources = ["models.dev", "livebench", "arena"].map(id => ({ id, url: `https://example.test/${id}`, license: "Fixture", attribution: id, asOf, sha256 }))
const runs = ["livebench", "arena"].map(sourceID => ({
  sourceID, releaseID: "openai/example-v1", benchmark: sourceID, metric: "raw", score: 12, version: "v4", harness: `${sourceID}-harness`, label: "ExamPle", asOf,
}))
const snapshot = {
  schemaVersion: 1, asOf, offers: [offer], sources, runs, releases: [{ releaseID: offer.releaseID }], registry: [],
  aliases: runs.map(run => ({ sourceID: run.sourceID, label: run.label, releaseID: run.releaseID })),
}
const provider = { id: "openai", package: "aisdk:@ai-sdk/openai", settings: { baseURL: "https://api.openai.com/v1" } } as ProviderInfo
const model = { providerID: "openai", id: "configured-menu-alias", modelID: offer.modelID } as ModelInfo

test("joins an exact official transport with partial rates but withholds unattested benchmark configurations", () => {
  const reading = { snapshot: parseSharedCatalogSnapshot(snapshot), source, checkedAt: Date.parse(asOf), stale: false,
    manifest: { schemaVersion: 1 as const, asOf, sha256, bytes: 100, path: `snapshots/${sha256}.json` } }
  const facts = sharedSnapshotFacts(reading, model, provider)
  expect(facts?.sharedCatalog).toMatchObject({ releaseID: offer.releaseID, revision: sha256, benchmarkRuns: "unknown" })
  expect(reading.snapshot.runs.get(offer.releaseID)).toMatchObject([
    { sourceID: "livebench", harness: "livebench-harness", version: "v4", score: 12 },
    { sourceID: "arena", harness: "arena-harness", version: "v4", score: 12 },
  ])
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
  ]) expect(() => parseSharedCatalogSnapshot(invalid)).toThrow()
})

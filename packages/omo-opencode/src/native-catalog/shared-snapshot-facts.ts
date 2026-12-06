// MODIFIED: join shared public evidence onto exact, live native transports.
import type { ModelInfo, ProviderInfo } from "@opencode/client"
import { matchesReferenceTransport, type SharedReferencePrice } from "./reference-prices"
import type { NativeSharedCatalogReading } from "./shared-snapshot"

export interface NativeSharedCatalogEvidence {
  readonly revision: string
  readonly source: string
  readonly asOf: string
  readonly checkedAt: number
  readonly stale: boolean
  readonly releaseID: string | null
  readonly benchmarkRuns: "unknown" | readonly {
    readonly applicability: "unverified-runtime-configuration"
    readonly sourceID: string
    readonly sourceRevision: string
    readonly sourceURL: string
    readonly sourceSHA256: string
    readonly version: string
    readonly benchmark: string
    readonly metric: string
    readonly score: number
    readonly configuration: string
    readonly harness: string | null
    readonly publicationDate: string | null
    readonly resultDate: string | null
  }[]
}

export function sharedSnapshotFacts(reading: NativeSharedCatalogReading | undefined, model: ModelInfo, provider: ProviderInfo | undefined) {
  if (!reading || !matchesReferenceTransport(model, provider, true)) return
  const { snapshot, manifest, source, stale, checkedAt } = reading
  const offer = snapshot.offers.get(`${model.providerID}/${model.modelID}`)
  if (!offer) return
  const releaseID = offer.releaseID
  // These are scoped observations about the exact release, not evidence that
  // the runtime offer uses the same harness, inference settings or variant.
  const observations: Exclude<NativeSharedCatalogEvidence["benchmarkRuns"], "unknown"> = releaseID === null ? [] :
    (["livebench", "arena"] as const).flatMap(sourceID => {
      const upstream = snapshot.sources.get(sourceID)
      if (!upstream) return []
      return (snapshot.runs.get(releaseID) ?? []).filter(run => run.sourceID === sourceID).slice(0, 2).map(run => ({
        applicability: "unverified-runtime-configuration" as const,
        sourceID, sourceRevision: upstream.revision, sourceURL: upstream.url, sourceSHA256: upstream.sha256,
        version: run.version, benchmark: run.benchmark, metric: run.metric, score: run.score,
        configuration: run.configuration, harness: run.harness, publicationDate: run.publicationDate, resultDate: run.resultDate,
      }))
    })
  const benchmarkRuns = observations.length ? observations : "unknown"
  const revision = manifest.sha256
  const upstream = snapshot.sources.get(offer.sourceID)
  const referencePrice: SharedReferencePrice | undefined =
    upstream && (offer.inputUSDPerMillion !== null || offer.outputUSDPerMillion !== null)
      ? { kind: "shared-catalog-reference", currency: "USD", source, revision, checkedAt, asOf: upstream.collectedAt, upstreamURL: upstream.url,
        inputPerMillion: offer.inputUSDPerMillion ?? undefined, outputPerMillion: offer.outputUSDPerMillion ?? undefined }
      : undefined
  return { sharedCatalog: { revision, source, asOf: manifest.asOf, checkedAt, stale, releaseID, benchmarkRuns } satisfies NativeSharedCatalogEvidence, referencePrice }
}

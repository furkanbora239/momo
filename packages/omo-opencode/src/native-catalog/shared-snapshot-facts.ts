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
  readonly benchmarkRuns: "unknown"
}

export function sharedSnapshotFacts(reading: NativeSharedCatalogReading | undefined, model: ModelInfo, provider: ProviderInfo | undefined) {
  if (!reading || !matchesReferenceTransport(model, provider, true)) return
  const { snapshot, manifest, source, stale, checkedAt } = reading
  const offer = snapshot.offers.get(`${model.providerID}/${model.modelID}`)
  if (!offer) return
  const releaseID = offer.releaseID
  // The provisional v1 contract does not attest that a benchmark harness
  // configuration applies to the exact runtime offer. Release mapping alone
  // is not such an attestation. Keep benchmark evidence unknown.
  const benchmarkRuns = "unknown"
  const revision = manifest.sha256
  const upstream = snapshot.sources.get(offer.sourceID)
  const referencePrice: SharedReferencePrice | undefined =
    upstream && (offer.inputUSDPerMillion !== null || offer.outputUSDPerMillion !== null)
      ? { kind: "shared-catalog-reference", currency: "USD", source, revision, checkedAt, asOf: upstream.asOf, upstreamURL: upstream.url,
        inputPerMillion: offer.inputUSDPerMillion ?? undefined, outputPerMillion: offer.outputUSDPerMillion ?? undefined }
      : undefined
  return { sharedCatalog: { revision, source, asOf: manifest.asOf, checkedAt, stale, releaseID, benchmarkRuns } satisfies NativeSharedCatalogEvidence, referencePrice }
}

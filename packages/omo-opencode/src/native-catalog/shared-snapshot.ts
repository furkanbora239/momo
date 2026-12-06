// MODIFIED: native reader for public, versioned momo catalog facts.
import { join } from "node:path"
import { z } from "zod"
import { createSharedSnapshotReader, type SharedSnapshotReading } from "./shared-snapshot-reader"
import { sharedManifestURL } from "./shared-snapshot-source"

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,179}$/)
const providerID = id.refine(value => !value.includes("/"))
const label = z.string().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/)
const date = z.iso.datetime()
const rate = z.number().finite().nonnegative().nullable()
const sha1 = z.string().regex(/^[a-f0-9]{40}$/)
const sha256 = z.string().regex(/^[a-f0-9]{64}$/)
const url = z.url({ protocol: /^https$/ }).max(2048).refine(value => {
  const parsed = new URL(value)
  return !parsed.username && !parsed.password && !parsed.search
})
const sourceFields = { url, attribution: label, license: label, licenseURL: url, collectedAt: date, sha256 }
const runSource = z.enum(["livebench", "arena"])
const source = z.discriminatedUnion("id", [
  z.strictObject({ ...sourceFields, id: z.literal("models.dev"), revision: sha1 }),
  z.strictObject({ ...sourceFields, id: z.literal("livebench"), revision: sha256, cohort: z.string().regex(/^\d{8}$/), configurationCitation: url, configurationSHA256: sha256 }),
  z.strictObject({ ...sourceFields, id: z.literal("arena"), revision: sha1, track: z.literal("text"), split: z.literal("latest"), styleControlled: z.literal(false) }),
])
const releaseID = id.refine(value => value.indexOf("/") > 0 && !value.endsWith("/"))
const release = z.strictObject({ releaseID })
const offer = z.strictObject({ providerID, modelID: id, releaseID: releaseID.nullable(), inputUSDPerMillion: rate, outputUSDPerMillion: rate, sourceID: z.literal("models.dev") })
const run = z.strictObject({ sourceID: runSource, releaseID: releaseID.nullable(), benchmark: label, version: label, harness: label.nullable(),
  metric: label, score: z.number().finite().nonnegative(), configuration: label, publicationDate: z.iso.date().nullable(), resultDate: z.iso.date().nullable(), label })
const alias = z.strictObject({ sourceID: runSource, sourceRevision: z.union([sha1, sha256]), sourceSHA256: sha256, label, releaseID, configuration: label, citation: url })
const registry = z.strictObject({ family: label, status: z.literal("not-ingested"), reason: label })
const snapshot = z.strictObject({
  schemaVersion: z.literal(1),
  asOf: date,
  producerRevision: sha1,
  aliasTableSHA256: sha256,
  sources: z.array(source).length(3),
  offers: z.array(offer).min(1).max(20_000),
  releases: z.array(release).max(20_000),
  runs: z.array(run).max(5_000),
  aliases: z.array(alias).max(20_000),
  registry: z.array(registry).max(100),
})
type SharedSnapshot = z.infer<typeof snapshot>
type Source = z.infer<typeof source>
type Offer = z.infer<typeof offer>
type Run = z.infer<typeof run>

function insert<T>(target: Map<string, T>, key: string, row: T) {
  if (target.has(key)) throw new Error("Duplicate shared catalog identity")
  target.set(key, row)
}

function indexSnapshot(data: SharedSnapshot) {
  const sources = new Map<string, Source>()
  const releases = new Map<string, z.infer<typeof release>>()
  const aliases = new Map<string, z.infer<typeof alias>>()
  const offers = new Map<string, Offer>()
  const runs = new Map<string, Run[]>()
  const runKeys = new Set<string>()
  for (const row of data.sources) {
    if (row.collectedAt !== data.asOf || row.id === "livebench" && row.revision !== row.sha256) throw new Error("Invalid shared catalog source revision")
    insert(sources, row.id, row)
  }
  for (const row of data.releases) insert(releases, row.releaseID, row)
  for (const row of data.aliases) {
    const associatedSource = sources.get(row.sourceID)
    if (row.sourceRevision !== associatedSource?.revision || row.sourceSHA256 !== associatedSource?.sha256 ||
      !releases.has(row.releaseID) || row.configuration === "unknown") throw new Error("Invalid shared catalog alias reference")
    insert(aliases, JSON.stringify([row.sourceID, row.label]), row)
  }
  for (const row of data.offers) {
    if (!sources.has(row.sourceID) || row.releaseID !== null && (!releases.has(row.releaseID) ||
      `${row.providerID}/${row.modelID}` !== row.releaseID)) throw new Error("Invalid shared catalog offer reference")
    insert(offers, `${row.providerID}/${row.modelID}`, row)
  }
  for (const row of data.runs) {
    const key = JSON.stringify([row.sourceID, row.label, row.benchmark])
    const linked = aliases.get(JSON.stringify([row.sourceID, row.label]))
    const upstream = sources.get(row.sourceID)
    if (runKeys.has(key) || !upstream || row.releaseID !== (linked?.releaseID ?? null) || row.configuration !== (linked?.configuration ?? "unknown") ||
      [row.publicationDate, row.resultDate].some(stamp => stamp !== null && stamp > data.asOf.slice(0, 10)) ||
      (upstream.id === "livebench" && (row.version !== `v2/${upstream.cohort}` || row.metric !== "mean-task-score-0-100" || row.score > 100)) ||
      (upstream.id === "arena" && (row.version !== upstream.revision || row.metric !== "Bradley-Terry rating" || row.publicationDate === null))) throw new Error("Invalid shared catalog benchmark run")
    runKeys.add(key)
    if (row.releaseID === null) continue
    const existing = runs.get(row.releaseID)
    if (existing) existing.push(row)
    else runs.set(row.releaseID, [row])
  }
  return { asOf: data.asOf, producerRevision: data.producerRevision, aliasTableSHA256: data.aliasTableSHA256, sources, offers, runs }
}

export function parseSharedCatalogSnapshot(input: unknown) { return indexSnapshot(snapshot.parse(input)) }
export type NativeSharedCatalogReading = SharedSnapshotReading<ReturnType<typeof parseSharedCatalogSnapshot>>
const readers = new Map<string, ReturnType<typeof createSharedSnapshotReader<ReturnType<typeof parseSharedCatalogSnapshot>>>>()

export function readNativeSharedCatalog(home: string, network: boolean) {
  const cachePath = join(home, ".omo", "native", "shared-catalog-v1.json")
  let reader = readers.get(cachePath)
  if (!reader) {
    reader = createSharedSnapshotReader({ manifestURL: sharedManifestURL, cachePath, decode: parseSharedCatalogSnapshot,
      onReject: phase => console.warn(`[momo catalog] Shared snapshot rejected (${phase}); keeping last good evidence when available`) })
    readers.set(cachePath, reader)
  }
  const disabled = [process.env.MOMO_DISABLE_SHARED_CATALOG_FETCH, process.env.MOMO_DISABLE_PRICE_CATALOG_FETCH]
    .some(value => value === "1" || value?.toLowerCase() === "true")
  return reader.read(network && !disabled)
}

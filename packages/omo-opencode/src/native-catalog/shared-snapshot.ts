// MODIFIED: native reader for public, versioned momo catalog facts.
import { join } from "node:path"
import { z } from "zod"
import { createSharedSnapshotReader, type SharedSnapshotReading } from "./shared-snapshot-reader"

const manifestURL = "https://raw.githubusercontent.com/furkanbora239/momo-model-catalog/model-catalog-v1/manifest.json"
export const sharedSnapshotURL = (sha256: string) => new URL(`snapshots/${sha256}.json`, manifestURL).href
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,179}$/)
const providerID = id.refine(value => !value.includes("/"))
const label = z.string().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/)
const date = z.iso.datetime()
const rate = z.number().finite().nonnegative().nullable()
const source = z.strictObject({
  id, url: z.url({ protocol: /^https$/ }).max(2048).refine(value => {
    const url = new URL(value)
    return !url.username && !url.password && !url.search
  }),
  attribution: label, license: label, sha256: z.string().regex(/^[a-f0-9]{64}$/), asOf: date,
})
const releaseID = id.refine(value => value.indexOf("/") > 0 && !value.endsWith("/"))
const release = z.strictObject({ releaseID })
const offer = z.strictObject({ providerID, modelID: id, releaseID: releaseID.nullable(), inputUSDPerMillion: rate, outputUSDPerMillion: rate, sourceID: z.literal("models.dev") })
const run = z.strictObject({ sourceID: id, releaseID: releaseID.nullable(), benchmark: label, version: label, harness: label, metric: label, score: z.number().finite().nonnegative(), asOf: date, label })
const alias = z.strictObject({ sourceID: id, label, releaseID })
const registry = z.strictObject({ family: label, status: z.literal("not-ingested"), reason: label })
const snapshot = z.strictObject({
  schemaVersion: z.literal(1),
  asOf: date,
  sources: z.array(source).max(64),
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
  const aliases = new Map<string, string>()
  const offers = new Map<string, Offer>()
  const runs = new Map<string, Run[]>()
  const runKeys = new Set<string>()
  for (const row of data.sources) {
    if (Date.parse(row.asOf) > Date.parse(data.asOf)) throw new Error("Invalid shared catalog source timestamp")
    insert(sources, row.id, row)
  }
  for (const row of data.releases) insert(releases, row.releaseID, row)
  for (const row of data.aliases) {
    if (!sources.has(row.sourceID) || !releases.has(row.releaseID)) throw new Error("Invalid shared catalog alias reference")
    insert(aliases, JSON.stringify([row.sourceID, row.label]), row.releaseID)
  }
  for (const row of data.offers) {
    if (!sources.has(row.sourceID) || row.releaseID !== null && (!releases.has(row.releaseID) ||
      row.modelID !== row.releaseID && row.modelID !== row.releaseID.slice(row.releaseID.indexOf("/") + 1))) throw new Error("Invalid shared catalog offer reference")
    insert(offers, `${row.providerID}/${row.modelID}`, row)
  }
  for (const row of data.runs) {
    const key = JSON.stringify([row.sourceID, row.releaseID, row.benchmark, row.version, row.harness, row.metric, row.asOf, row.label])
    if (runKeys.has(key) || !sources.has(row.sourceID) || row.releaseID !== (aliases.get(JSON.stringify([row.sourceID, row.label])) ?? null) ||
      Date.parse(row.asOf) > Date.parse(data.asOf)) throw new Error("Invalid shared catalog benchmark run")
    runKeys.add(key)
    if (row.releaseID === null) continue
    const existing = runs.get(row.releaseID)
    if (existing) existing.push(row)
    else runs.set(row.releaseID, [row])
  }
  return { asOf: data.asOf, sources, offers, runs }
}

export function parseSharedCatalogSnapshot(input: unknown) { return indexSnapshot(snapshot.parse(input)) }
export type NativeSharedCatalogReading = SharedSnapshotReading<ReturnType<typeof parseSharedCatalogSnapshot>>
const readers = new Map<string, ReturnType<typeof createSharedSnapshotReader<ReturnType<typeof parseSharedCatalogSnapshot>>>>()

export function readNativeSharedCatalog(home: string, network: boolean) {
  const cachePath = join(home, ".omo", "native", "shared-catalog-v1.json")
  let reader = readers.get(cachePath)
  if (!reader) {
    reader = createSharedSnapshotReader({ manifestURL, cachePath, decode: parseSharedCatalogSnapshot })
    readers.set(cachePath, reader)
  }
  const disabled = [process.env.MOMO_DISABLE_SHARED_CATALOG_FETCH, process.env.MOMO_DISABLE_PRICE_CATALOG_FETCH]
    .some(value => value === "1" || value?.toLowerCase() === "true")
  return reader.read(network && !disabled)
}

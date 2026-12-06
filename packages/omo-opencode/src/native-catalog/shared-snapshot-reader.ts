// MODIFIED: bounded download and durable last-good cache for the shared momo catalog.
import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { mkdir, open, rename, rm, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { z } from "zod"

const maxManifestBytes = 8 * 1024
const maxSnapshotBytes = 8 * 1024 * 1024
const maxCacheBytes = Math.ceil(maxSnapshotBytes / 3) * 4 + maxManifestBytes
const freshMs = 24 * 60 * 60 * 1000
const maxOfflineMs = 30 * freshMs
const retryMs = 60 * 60 * 1000
const maxClockSkewMs = 5 * 60 * 1000
const schema = z.strictObject({
  schemaVersion: z.literal(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().min(1).max(maxSnapshotBytes),
  path: z.string().max(80),
  asOf: z.iso.datetime(),
}).refine(manifest => manifest.path === `snapshots/${manifest.sha256}.json`)
const etagSchema = z.string().max(512).regex(/^(?:W\/)?"[\x21\x23-\x7e]*"$/)
const cacheSchema = z.strictObject({
  manifestURL: z.string(),
  manifest: schema,
  etag: etagSchema.optional(),
  checkedAt: z.number().int().nonnegative(),
  payload: z.string(),
})

type Manifest = z.infer<typeof schema>
type Snapshot = { readonly asOf: string }
export interface SharedSnapshotReading<T> {
  readonly snapshot: T
  readonly manifest: Manifest
  readonly checkedAt: number
  readonly source: string
  readonly stale: boolean
}
interface Cache<T> {
  manifest: Manifest
  checkedAt: number
  etag?: string
  payload: Buffer
  snapshot: T
}

function json(bytes: Uint8Array): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
}

async function download(response: Response, limit: number): Promise<Buffer> {
  if (response.status !== 200 || !response.body || Number(response.headers.get("content-length")) > limit) {
    void response.body?.cancel().catch(() => undefined)
    throw new Error("Shared catalog HTTP response rejected")
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) return Buffer.concat(chunks, size)
      size += chunk.value.byteLength
      if (size > limit) throw new Error("Shared catalog byte limit exceeded")
      chunks.push(chunk.value)
    }
  } finally {
    void reader.cancel().catch(() => undefined)
  }
}

async function readCacheFile(path: string): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size < 1 || info.size > maxCacheBytes) throw new Error("Invalid shared catalog cache size")
    const bytes = Buffer.alloc(info.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== info.size) throw new Error("Shared catalog cache changed during read")
    return bytes.subarray(0, offset)
  } finally { await file.close() }
}

export function createSharedSnapshotReader<T extends Snapshot>(options: {
  readonly manifestURL: string
  readonly cachePath: string
  readonly decode: (input: unknown) => T
  readonly fetchImpl?: typeof fetch
  readonly now?: () => number
}) {
  const now = options.now ?? Date.now
  const sourceURL = (manifest: Manifest) => new URL(manifest.path, options.manifestURL).href
  let cache: Cache<T> | undefined
  let retryAt = -Infinity
  let pending: Promise<void> | undefined
  let load: Promise<void> | undefined

  function validate(manifest: Manifest, payload: Buffer): T {
    if (Date.parse(manifest.asOf) > now() + maxClockSkewMs || payload.length !== manifest.bytes ||
      createHash("sha256").update(payload).digest("hex") !== manifest.sha256) throw new Error("Shared catalog integrity check failed")
    const snapshot = options.decode(json(payload))
    if (snapshot.asOf !== manifest.asOf) throw new Error("Shared catalog timestamps disagree")
    return snapshot
  }

  async function readDisk() {
    try {
      const metadata = cacheSchema.parse(json(await readCacheFile(options.cachePath)))
      if (metadata.manifestURL !== options.manifestURL || metadata.checkedAt > now() ||
        metadata.payload.length !== Math.ceil(metadata.manifest.bytes / 3) * 4) return
      const payload = Buffer.from(metadata.payload, "base64")
      const snapshot = validate(metadata.manifest, payload)
      return { ...metadata, payload, snapshot }
    } catch {
      // Unreadable or invalid cache is a cache miss, never a source of facts.
      return undefined
    }
  }

  async function save(value: Cache<T>) {
    // A process that started earlier must not normally replace a newer revision.
    const disk = await readDisk()
    if (disk && Date.parse(disk.manifest.asOf) > Date.parse(value.manifest.asOf)) { cache = disk; return }
    const temporary = `${options.cachePath}.${randomUUID()}.tmp`
    try {
      await mkdir(dirname(options.cachePath), { recursive: true, mode: 0o700 })
      const { manifest, etag, checkedAt, payload } = value
      await writeFile(temporary, JSON.stringify({ manifestURL: options.manifestURL, manifest, etag, checkedAt, payload: payload.toString("base64") }), { mode: 0o600, flag: "wx" })
      await rename(temporary, options.cachePath)
    } finally { await rm(temporary, { force: true }).catch(() => undefined) }
  }

  async function refresh() {
    if (now() < retryAt || cache && now() >= cache.checkedAt && now() - cache.checkedAt < freshMs) return
    retryAt = now() + retryMs
    const signal = AbortSignal.timeout(4000)
    const fetcher = options.fetchImpl ?? fetch
    const etag = cache?.etag
    const request = { redirect: "error", credentials: "omit", cache: "no-store", signal } as const
    const response = await fetcher(options.manifestURL, { ...request, headers: etag ? { "If-None-Match": etag } : undefined })
    if (response.status === 304) {
      if (!cache || !etag) throw new Error("Unexpected catalog not-modified response")
      const validator = response.headers.get("etag")
      if (validator !== null && validator.replace(/^W\//, "") !== etag.replace(/^W\//, "")) throw new Error("Catalog 304 validator changed")
      cache = { ...cache, checkedAt: now() }
    } else {
      const manifest = schema.parse(json(await download(response, maxManifestBytes)))
      if (cache && Date.parse(manifest.asOf) < Date.parse(cache.manifest.asOf)) throw new Error("Catalog snapshot rolled back")
      const payload = manifest.sha256 === cache?.manifest.sha256 ? cache.payload :
        await download(await fetcher(sourceURL(manifest), request), manifest.bytes)
      const snapshot = validate(manifest, payload)
      cache = { manifest, payload, snapshot, etag: etagSchema.safeParse(response.headers.get("etag")).data, checkedAt: now() }
    }
    await save(cache)
  }

  return {
    async read(network = true): Promise<SharedSnapshotReading<T> | undefined> {
      load ??= readDisk().then(value => { cache = value })
      await load
      if (network) {
        pending ??= refresh().catch(() => undefined).finally(() => { pending = undefined })
        await pending
      }
      if (!cache) return
      const age = now() - cache.checkedAt
      if (age < 0 || age >= maxOfflineMs) return
      return { snapshot: cache.snapshot, manifest: cache.manifest, source: sourceURL(cache.manifest), checkedAt: cache.checkedAt, stale: age >= freshMs }
    },
  }
}

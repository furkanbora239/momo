#!/usr/bin/env bun
// MODIFIED: test the consumer against an independently built producer output directory.
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createSharedSnapshotReader } from "../../packages/omo-opencode/src/native-catalog/shared-snapshot-reader"
import { parseSharedCatalogSnapshot } from "../../packages/omo-opencode/src/native-catalog/shared-snapshot"

assert(process.argv[2], "Pass a deterministic producer output directory")
const source = resolve(process.argv[2])
const manifestPath = join(source, "manifest.json")
assert((await stat(manifestPath)).size <= 8192)
const manifestBytes = await readFile(manifestPath)
const manifest = JSON.parse(manifestBytes.toString()) as { path: string; sha256: string; bytes: number }
assert(/^[a-f0-9]{64}$/.test(manifest.sha256) && manifest.path === `snapshots/${manifest.sha256}.json`)
const assetPath = join(source, manifest.path)
assert((await stat(assetPath)).size === manifest.bytes && manifest.bytes < 8 * 1024 * 1024)
const assetBytes = await readFile(assetPath)
let requests = 0
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
  const path = new URL(request.url).pathname
  requests++
  if (path === "/manifest.json") return new Response(manifestBytes)
  if (path === `/${manifest.path}`) return new Response(assetBytes)
  return new Response(null, { status: 404 })
} })
const evidence = resolve(".omo/evidence/20261206-shared-snapshot")
await mkdir(evidence, { recursive: true })
const sandbox = await mkdtemp(join(evidence, "contract-check."))
try {
  const cachePath = join(sandbox, "catalog.json")
  const create = () => createSharedSnapshotReader({ cachePath, manifestURL: `${server.url}manifest.json`, decode: parseSharedCatalogSnapshot })
  const loaded = await create().read()
  assert(loaded, "Producer output did not validate in native consumer")
  assert.equal(loaded.manifest.sha256, manifest.sha256)
  assert.equal((await create().read(false))?.manifest.sha256, manifest.sha256)
  assert.equal(requests, 2)
  console.log(JSON.stringify({ producerRevision: loaded.snapshot.producerRevision, sha256: manifest.sha256, bytes: manifest.bytes,
    offers: loaded.snapshot.offers.size, releasesWithObservations: loaded.snapshot.runs.size,
    mappedOffers: [...loaded.snapshot.offers.values()].filter(offer => offer.releaseID !== null).length }))
} finally {
  server.stop(true)
  await rm(sandbox, { recursive: true, force: true })
}

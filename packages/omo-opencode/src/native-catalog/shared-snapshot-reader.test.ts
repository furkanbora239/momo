// MODIFIED: exercise shared catalog integrity checks and fallback without network credentials.
import { afterEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { createSharedSnapshotReader } from "./shared-snapshot-reader"

const cleanups: string[] = []
afterEach(async () => { await Promise.all(cleanups.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })
const decode = (value: unknown) => z.strictObject({ schemaVersion: z.literal(1), asOf: z.iso.datetime(), known: z.boolean() }).parse(value)
const url = "https://example.test/catalog/manifest.json"
const day = 86_400_000
const today = Date.parse("2026-12-06T00:00:00Z")
function pair(asOf: number, known: boolean) {
  const snapshot = { schemaVersion: 1, asOf: new Date(asOf).toISOString(), known }
  const bytes = JSON.stringify(snapshot) + "\n"
  const sha256 = createHash("sha256").update(bytes).digest("hex")
  return { snapshot, bytes, manifest: { schemaVersion: 1, sha256, bytes: Buffer.byteLength(bytes), path: `snapshots/${sha256}.json`, asOf: snapshot.asOf } }
}
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "momo-shared-reader-"))
  cleanups.push(dir)
  const cachePath = join(dir, "catalog.json"), requests: [string, string | null][] = []
  let current = today
  let reply: (path: string, etag: string | null) => Response = () => new Response(null, { status: 503 })
  const reader = () => createSharedSnapshotReader({
    manifestURL: url, cachePath, decode, now: () => current,
    fetchImpl: Object.assign(async (requested: Parameters<typeof fetch>[0], init?: RequestInit) => {
      expect(init?.redirect).toBe("error")
      expect(init?.credentials).toBe("omit")
      expect(new Headers(init?.headers).has("Authorization")).toBe(false)
      const path = new URL(String(requested)).pathname
      const header = new Headers(init?.headers).get("If-None-Match")
      requests.push([path, header])
      return reply(path, header)
    }, { preconnect: fetch.preconnect }),
  })
  return { reader, cachePath, requests, advance: (ms: number) => { current += ms }, setReply: (fn: typeof reply) => { reply = fn } }
}

test("deduplicates concurrent reads, checks ETag, then accepts a new immutable revision", async () => {
  const { reader, requests, advance, setReply, cachePath } = await fixture()
  const first = pair(today, true)
  setReply(path => path.endsWith("/manifest.json") ? Response.json(first.manifest, { headers: { etag: 'W/"first"' } }) : new Response(first.bytes))
  const instance = reader()
  expect((await Promise.all([instance.read(), instance.read(), instance.read()])).map(row => row?.snapshot)).toEqual(Array(3).fill(first.snapshot))
  expect(requests).toEqual([["/catalog/manifest.json", null], [`/catalog/${first.manifest.path}`, null]])
  advance(day)
  setReply((_path, etag) => new Response(null, { status: etag === 'W/"first"' ? 304 : 500 }))
  expect((await reader().read())?.checkedAt).toBe(today + day)
  expect(requests.at(-1)).toEqual(["/catalog/manifest.json", 'W/"first"'])
  const second = pair(today + 2 * day, false)
  advance(day)
  setReply(path => path.endsWith("/manifest.json") ? Response.json(second.manifest, { headers: { etag: '"second"' } }) : new Response(second.bytes))
  expect((await reader().read())?.snapshot).toEqual(second.snapshot)
  const saved = JSON.parse(await readFile(cachePath, "utf8")) as { payload: string }
  expect(Buffer.from(saved.payload, "base64").toString()).toBe(second.bytes)
  expect(requests).toHaveLength(5)
})

test("corrupt, oversized, malformed and offline downloads never replace the last-good snapshot", async () => {
  const { reader, requests, cachePath, advance, setReply } = await fixture()
  const first = pair(today, true), next = pair(today + day, false)
  setReply(path => path.endsWith("/manifest.json") ? Response.json(first.manifest, { headers: { etag: '"first"' } }) : new Response(first.bytes))
  expect((await reader().read())?.snapshot).toEqual(first.snapshot)
  const saved = await readFile(cachePath, "utf8")
  advance(day)
  const badCases = [
    () => new Response(null, { status: 503 }),
    () => new Response("x".repeat(8193)),
    () => Response.json({ ...next.manifest, path: `https://example.test/${next.manifest.path}` }),
    () => Response.json({ ...next.manifest, schemaVersion: 2 }),
    () => Response.json(pair(today - day, true).manifest),
    () => new Response(null, { status: 304, headers: { etag: '"different"' } }),
    (path: string) => path.endsWith(".json") && path.includes("manifest") ? Response.json(next.manifest) : new Response(first.bytes),
    (path: string) => path.endsWith("/manifest.json") ? Response.json(next.manifest) : new Response(next.bytes + "over limit"),
  ]
  for (const [index, reply] of badCases.entries()) {
    const before = requests.length
    setReply(reply)
    expect(await reader().read()).toMatchObject({ snapshot: first.snapshot, stale: true })
    expect(await readFile(cachePath, "utf8")).toBe(saved)
    expect(requests.length - before).toBe(index < 6 ? 1 : 2)
  }
  const cold = reader()
  await writeFile(cachePath, saved.replace(JSON.parse(saved).payload, Buffer.from(next.bytes).toString("base64")))
  expect(await cold.read(false)).toBeUndefined()
  await writeFile(cachePath, saved)
  advance(30 * day)
  expect(await reader().read(false)).toBeUndefined()
})

test("rejects 304 without validated cache, and backs off without a secondary source", async () => {
  const { reader, requests, setReply } = await fixture()
  setReply(() => new Response(null, { status: 304 }))
  const instance = reader()
  expect(await instance.read(false)).toBeUndefined()
  expect(requests).toEqual([])
  expect(await instance.read()).toBeUndefined()
  expect(await instance.read()).toBeUndefined()
  expect(requests).toEqual([["/catalog/manifest.json", null]])
})

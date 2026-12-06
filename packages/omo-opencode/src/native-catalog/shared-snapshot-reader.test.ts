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
      expect(init?.redirect).toBe("manual")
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

test("Bun HTTP receives a real 304 without following redirects and persists the new check time", async () => {
  const { cachePath } = await fixture(), first = pair(today, true)
  let at = today, conditional = false, servedAssets = 0, redirect = false
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    if (new URL(request.url).pathname.endsWith("/manifest.json")) {
      if (redirect) return Response.redirect(new URL(first.manifest.path, request.url))
      if (conditional) {
        expect(request.headers.get("if-none-match")).toBe('"real"')
        return new Response(null, { status: 304, headers: { etag: '"real"' } })
      }
      return Response.json(first.manifest, { headers: { etag: '"real"' } })
    }
    servedAssets++
    return new Response(first.bytes)
  } })
  const reader = () => createSharedSnapshotReader({ cachePath, decode, manifestURL: `${server.url}manifest.json`, now: () => at })
  try {
    expect((await reader().read())?.checkedAt).toBe(today)
    at += day; conditional = true
    expect((await reader().read())?.checkedAt).toBe(at)
    expect((await reader().read(false))?.checkedAt).toBe(at)
    at += day; redirect = true
    expect((await reader().read())?.checkedAt).toBe(at - day)
    expect(servedAssets).toBe(1)
  } finally { server.stop(true) }
})

test("older writer in another Bun process cannot overwrite a newer cache; offline readers reload", async () => {
  const { cachePath } = await fixture(), older = pair(today, true), newer = pair(today + 1000, false)
  const started = Promise.withResolvers<void>(), continueOlder = Promise.withResolvers<void>()
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname
    if (path === "/old/manifest.json") return Response.json(older.manifest)
    if (path === `/old/${older.manifest.path}`) {
      started.resolve()
      await continueOlder.promise
      return new Response(older.bytes)
    }
    if (path === "/manifest.json") return Response.json(newer.manifest)
    return new Response(newer.bytes)
  } })
  const manifestURL = `${server.url}manifest.json`
  const reader = () => createSharedSnapshotReader({ manifestURL, cachePath, decode, now: () => today + 1000 })
  const child = Bun.spawn([process.execPath, "-e", `
    import { createSharedSnapshotReader } from ${JSON.stringify(import.meta.resolve("./shared-snapshot-reader.ts"))}
    const [manifestURL, cachePath] = process.argv.slice(1)
    const fetchImpl = (input, options) => fetch(new URL("old" + new URL(input).pathname, manifestURL), options)
    const out = await createSharedSnapshotReader({ manifestURL, cachePath, fetchImpl, now: () => ${today + 1000}, decode: value => value }).read()
    console.log(out?.manifest.sha256)
  `, manifestURL, cachePath], { env: { PATH: process.env.PATH ?? "" }, stdout: "pipe", stderr: "inherit" })
  const offline = reader()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("older writer did not reach HTTP fixture")), 3000)
  })
  try {
    expect(await offline.read(false)).toBeUndefined()
    await Promise.race([started.promise, timeout])
    expect((await reader().read())?.manifest.sha256).toBe(newer.manifest.sha256)
    continueOlder.resolve()
    expect(await child.exited).toBe(0)
    expect((await new Response(child.stdout).text()).trim()).toBe(newer.manifest.sha256)
    expect((await reader().read(false))?.manifest.sha256).toBe(newer.manifest.sha256)
    expect((await offline.read(false))?.manifest.sha256).toBe(newer.manifest.sha256)
  } finally {
    clearTimeout(timer)
    continueOlder.resolve()
    if (child.exitCode === null) child.kill()
    await child.exited
    server.stop(true)
  }
})

test("concurrent readers share one failing HTTP refresh and keep the validated bytes", async () => {
  const { cachePath } = await fixture(), first = pair(today, true)
  let at = today, failures = 0
  const gate = Promise.withResolvers<void>(), started = Promise.withResolvers<void>()
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (!new URL(request.url).pathname.endsWith("manifest.json")) return new Response(first.bytes)
    if (at === today) return Response.json(first.manifest, { headers: { etag: '"original"' } })
    expect(request.headers.get("if-none-match")).toBe('"original"')
    failures++
    started.resolve()
    await gate.promise
    return new Response(null, { status: 503 })
  } })
  try {
    const reader = createSharedSnapshotReader({ cachePath, decode, manifestURL: `${server.url}manifest.json`, now: () => at })
    expect((await reader.read())?.snapshot).toEqual(first.snapshot)
    const original = await readFile(cachePath, "utf8")
    at += day
    const initial = reader.read()
    await Promise.race([started.promise, initial.then(() => { throw new Error("Expected held HTTP refresh") })])
    const joined = [reader.read(), reader.read()]
    gate.resolve()
    for (const result of await Promise.all([initial, ...joined])) {
      expect(result).toMatchObject({ snapshot: first.snapshot, checkedAt: today, stale: true })
    }
    expect((await reader.read())?.stale).toBe(true)
    expect(failures).toBe(1)
    expect(await readFile(cachePath, "utf8")).toBe(original)
  } finally {
    gate.resolve()
    server.stop(true)
  }
})

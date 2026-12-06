#!/usr/bin/env bun
// MODIFIED: narrow isolated real-server named profile lifecycle QA.
import assert from "node:assert/strict"
import { copyFile, mkdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { routingStatus } from "../../packages/omo-opencode/src/native-runtime/routing-profile-rpc"
import { harness } from "./momo-native-job-classification-harness"
import { contractFixture } from "./momo-native-tool-contract-fixture"
import { assertLoopbackOnly } from "./momo-native-decisions-fixture"

assertLoopbackOnly()
const binary = process.env.MOMO_NATIVE_OPENCODE_BIN
const bundle = process.env.MOMO_NATIVE_BUNDLE_DIR
assert(binary && bundle)
const evidence = resolve(process.env.MOMO_NATIVE_EVIDENCE_DIR ?? ".omo/evidence/20261126-named-momo-profiles/retry-02")
await mkdir(evidence, { recursive: true })
const qa = await harness(binary, evidence, { allowConcurrentMessageWrites: true })
const report: Record<string, unknown> = { status: "running", liveProviderCalls: false, stages: [] }
const stages = report.stages as string[]
const unexpected: string[] = []
const catalog = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
  if (request.method === "GET" && new URL(request.url).pathname === "/contract/v1/models")
    return Response.json({ data: ["root", "worker", "advisor"].map(id => ({ id })) })
  unexpected.push(request.method + " " + new URL(request.url).pathname)
  return new Response(null, { status: 404 })
} })
try {
  await writeFile(join(qa.plugin, "package.json"), JSON.stringify({ name: "momo-named-profile-qa", type: "module", exports: { ".": "./index.js" } }))
  const fixture = contractFixture(join(bundle, "index.js"), `http://127.0.0.1:${catalog.port}`)
    .replace("modelID:id,providerID:", 'modelID:id,type:"chat",providerID:')
  await writeFile(join(qa.plugin, "index.js"), fixture)
  await writeFile(join(evidence, "fixture-wrapper.js"), fixture)
  await writeFile(join(qa.env.OPENCODE_CONFIG_DIR!, "service.json"), JSON.stringify({ password: "local-qa" }))
  await writeFile(join(qa.env.OPENCODE_CONFIG_DIR!, "opencode.json"), JSON.stringify({ plugins: [`file:${qa.plugin}`], model: "contract/root" }))
  await writeFile(join(qa.project, ".omo/omo.jsonc"), JSON.stringify({ "[opencode]": { catalog: { auto_research: false }, manager: { jev: { provider_id: "missing-jev", base_url: "http://127.0.0.1:1/jev/v1", model: "unavailable", max_attempts: 1 } } } }))
  let client = await qa.start()
  report.version = (await client.server.info()).version
  const rpc = async (method: string, input: Parameters<typeof client.rpc.call>[0]["input"] = {}) => (await client.rpc.call({ rpcID: "momo.routing", method, input, location: { directory: qa.project } })).output
  const snapshot = async () => routingStatus.parse(await rpc("snapshot"))
  let s = await snapshot()
  assert.equal(s.openAIDecisions, undefined)
  await rpc("profileCreate", { revision: s.revision, profileID: "qa-one", label: "日本語 🌱" })
  s = await snapshot(); assert.equal(s.labels["qa-one"], "日本語 🌱")
  await rpc("profileRename", { revision: s.revision, profileID: "qa-one", label: "İstanbul 東京" })
  s = await snapshot(); assert.equal(s.labels["qa-one"], "İstanbul 東京")
  const profile = { decision: { kind: "manual" }, pool: { mode: "allowlist", models: [{ providerID: "contract", id: "worker" }] }, advisors: [], research: { kind: "off" } }
  await rpc("save", { revision: s.revision, profileID: "qa-one", profile, activate: false })
  s = await snapshot(); assert.deepEqual(s.profiles["qa-one"], profile)
  await rpc("profileCreate", { revision: s.revision, profileID: "qa-copy", label: "コピー", copyFrom: "qa-one" })
  s = await snapshot(); assert.deepEqual(s.profiles["qa-copy"], profile)
  await rpc("profileActivate", { revision: s.revision, profileID: "qa-copy" })
  s = await snapshot(); assert.equal(s.active, "qa-copy")
  await rpc("profileStartup", { revision: s.revision, showOnStartup: false })
  s = await snapshot(); assert.equal(s.showOnStartup, false)
  stages.push("create Unicode, rename, save manual settings, copy, activate, startup false via RPC")
  await qa.stop(); client = await qa.start(); s = await snapshot()
  assert.equal(s.active, "qa-copy"); assert.equal(s.showOnStartup, false); assert.equal(s.labels["qa-one"], "İstanbul 東京"); assert.equal(s.labels["qa-copy"], "コピー"); assert.deepEqual(s.profiles["qa-copy"], profile)
  report.persistedSnapshot = s
  stages.push("named profile pointer, labels, content and startup persist across server restart")
  assert.deepEqual(unexpected, [])
  report.status = "passed"
} catch (error) {
  report.status = "failed"; report.error = String(error)
  await copyFile(join(qa.env.XDG_DATA_HOME!, "opencode/log/opencode.log"), join(evidence, "isolated-opencode.log")).catch(() => undefined)
  throw error
} finally {
  catalog.stop(true)
  try { report.cleanup = await qa.cleanup() }
  catch (error) { report.status = "cleanup-failed"; report.cleanupError = String(error); throw error }
  finally { await writeFile(join(evidence, "receipt.json"), JSON.stringify(report, null, 2) + "\n") }
}
console.log(JSON.stringify(report, null, 2))

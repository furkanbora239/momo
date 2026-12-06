#!/usr/bin/env bun
// MODIFIED: isolated real TUI -> saved OpenAI key binding -> local transport.
import assert from "node:assert/strict"
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { routingStatus } from "../../packages/omo-opencode/src/native-runtime/routing-profile-rpc"
import { customApiTui } from "./momo-custom-api-decisions-tui"
import { assertLoopbackOnly, fixture, integrationID, leakCheck, mockDecisions, scanNativeArtifacts, secret } from "./momo-native-decisions-fixture"
import { harness, until } from "./momo-native-job-classification-harness"

// Historical driver: keep the old scenario for reference, never run it as current acceptance.
if (import.meta.main) throw new Error("Retired Decisions profile QA; run momo-free-jev-setup.ts and momo-native-named-profile-qa.ts instead")
assertLoopbackOnly()
const binary = process.env.MOMO_NATIVE_OPENCODE_BIN
const bundle = process.env.MOMO_NATIVE_BUNDLE_DIR
assert(binary && bundle, "Point QA at the ELF executable and a disposable QA bundle")
const file = await open(binary)
try {
  const signature = Buffer.alloc(4)
  await file.read(signature, 0, 4, 0)
  assert(signature.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])), "Do not run the user's wrapper")
} finally { await file.close() }
const evidence = resolve(".omo/evidence/20261127-custom-api-decisions")
const scratch = await mkdtemp("/tmp/opencode/custom-api-decisions-")
const qa = await harness(binary, scratch, { allowConcurrentMessageWrites: true })
qa.env.MOMO_QA_TRANSPORT_ONLY = "1"
qa.env.MOMO_QA_ENABLE_DECISIONS = "1"
const key = secret(), oauth = secret(), refresh = secret()
const inspect = leakCheck([key, oauth, refresh])
const mock = mockDecisions(new Map(["QA_SELECTED", "QA_RESTART"].map(prompt => [prompt, { key, label: "saved-openai" }])))
const stages: string[] = []
const report: Record<string, unknown> = { status: "failed", stages, realProviderCalls: false }
const location = { directory: qa.project }
let client: Awaited<ReturnType<typeof qa.start>>
async function rpc(method: string, input: Parameters<typeof client.rpc.call>[0]["input"] = {}, rpcID = "momo.routing") {
  inspect("RPC input", input)
  const { output } = await client.rpc.call({ rpcID, method, input, location })
  inspect("RPC output", output)
  return output
}
const snapshot = async () => routingStatus.parse(await rpc("snapshot"))
const active = async () => await rpc("active", { integrationID: "openai" }, "qa.decisions") as { connection: { id: string; method: string } | null }
const native = async (id: string) => {
  const { data } = await client.integration.get({ integrationID: id, location })
  inspect("public integration metadata", data)
  return data
}
const metadata = async () => ({
  openai: await native("openai"), dedicated: await native(integrationID), active: await active(),
  integrations: (await client.integration.list({ location })).data.map(row => row.id),
  providers: (await client.provider.list({ location })).data.map(row => row.id).sort(),
  models: (await client.model.list({ location })).data.map(row => `${row.providerID}/${row.id}`).sort(),
})
const saved = ({ profiles, labels, active, showOnStartup }: Awaited<ReturnType<typeof snapshot>>) => ({ profiles, labels, active, showOnStartup })
const same = (actual: unknown, expected: unknown, label: string) => assert.deepEqual(actual, expected, label)
const noTransport = () => {
  assert.equal(mock.attempts.length, 0, "Setup must not test billing")
  assert(Object.values(mock.counts).every(count => count === 0), "Setup contacted a mock endpoint")
}
const stage = (step: string) => { stages.push(step) }
async function route(marker: string, allowed: boolean) {
  const root = await client.session.create({ location, agent: "momo-orchestrator", model: { providerID: "contract", id: "root" } })
  await rpc("createTask", { sessionID: root.id, prompt: "QA_" + marker }, "qa.decisions")
  const { lastDecision } = await snapshot()
  assert(lastDecision)
  if (allowed) {
    same(lastDecision.selected, { by: "openai-decisions", role: "worker", model: { providerID: "contract", id: "worker" } }, "production callback should select control worker")
  } else {
    assert.equal(lastDecision.status, "awaiting_selection")
    assert.equal(lastDecision.selected, undefined)
    assert.match(lastDecision.reason ?? "", /saved.*(?:unavailable|ineligible|missing|no longer)|selected.*(?:unavailable|ineligible|missing|no longer)/i)
  }
}

try {
  report.bundleSHA256 = Object.fromEntries(await Promise.all(["index.js", "tui.js"].map(async name =>
    [name, new Bun.CryptoHasher("sha256").update(await readFile(join(bundle, name))).digest("hex")])))
  await writeFile(join(qa.plugin, "package.json"), JSON.stringify({ name: "momo-custom-api-decisions-qa", type: "module", exports: { ".": "./index.js", "./tui": "./tui.js" } }))
  await writeFile(join(qa.plugin, "index.js"), fixture(join(bundle, "index.js"), mock.url))
  await writeFile(join(qa.plugin, "tui.js"), `export {default} from ${JSON.stringify(join(bundle, "tui.js"))}`)
  await writeFile(join(qa.env.OPENCODE_CONFIG_DIR!, "service.json"), JSON.stringify({ password: "local-qa" }))
  await writeFile(join(qa.env.OPENCODE_CONFIG_DIR!, "opencode.json"), JSON.stringify({ plugins: [`file:${qa.plugin}`], model: "contract/root" }))
  await writeFile(join(qa.project, ".omo/omo.jsonc"), JSON.stringify({ "[opencode]": { catalog: { auto_research: false }, manager: { jev: { provider_id: "qa-missing-jev", base_url: mock.url + "/jev/v1", model: "unavailable", max_attempts: 1 } } } }))
  client = await qa.start()
  report.version = (await client.server.info()).version
  assert.match(String(report.version), /^v?2\.4\.2$/)
  const method = (await native("openai")).methods.find(method => method.type === "oauth")
  assert(method && method.type === "oauth", "Missing built-in OpenAI OAuth method")
  const { id: oauthID } = await client.credential.create({ integrationID: "openai", label: "QA active OAuth", activate: true, value: { type: "oauth", methodID: method.id, access: oauth, refresh, expires: 4102444800000 } })
  const { id: credentialID } = await client.credential.create({ integrationID: "openai", label: "QA preexisting inactive key", activate: false, value: { type: "key", key } })
  const baselineMetadata = await metadata()
  same(baselineMetadata.active.connection?.id, oauthID, "ordinary OpenAI OAuth must remain active")
  assert.equal(baselineMetadata.active.connection?.method, "oauth")
  const keys = baselineMetadata.openai.connections.filter(row => row.type === "credential").filter(row => row.method === "key")
  same(keys.map(row => row.id), [credentialID], "fixture must contain exactly one ordinary OpenAI key")
  assert(!keys[0]?.status, "fixture key must not have a native error status")
  same(baselineMetadata.dedicated.connections, [], "dedicated integration must start with no accounts")
  stage("real metadata: one ordinary key, active ordinary OAuth, empty dedicated integration")
  for (const profileID of ["qa-peer", "qa-current"]) {
    await rpc("profileCreate", { revision: (await snapshot()).revision, profileID, label: profileID })
    await rpc("save", { revision: (await snapshot()).revision, profileID, activate: true, profile: {
      decision: { kind: "manual" }, pool: { mode: "allowlist", models: [{ providerID: "contract", id: "worker" }] },
      advisors: [], research: { kind: "off" },
    } })
  }
  await rpc("profileStartup", { revision: (await snapshot()).revision, showOnStartup: false })
  const before = await snapshot()
  assert.equal(before.active, "qa-current")
  const current = before.profiles["qa-current"]
  assert(current)
  const expected = {
    ...saved(before),
    profiles: { ...before.profiles, "qa-current": { ...current, decision: { kind: "openai-decisions", source: "saved-openai", credentialID } } },
  }
  const profileFiles = (await scanNativeArtifacts(qa.root, inspect)).filter(path => path.endsWith("/routing-profiles.json"))
  assert.equal(profileFiles.length, 1)
  const readProfiles = async (): Promise<Record<string, unknown>> => {
    const contents = await readFile(join(qa.root, profileFiles[0]!), "utf8")
    inspect("persisted profiles", contents)
    return JSON.parse(contents)
  }
  const storedBefore = await readProfiles()
  report.tuiRequests = await customApiTui(binary, qa, inspect, async step => {
    const after = await snapshot()
    same(await metadata(), baselineMetadata, "native integration metadata and connection order, OAuth and inventories must not change")
    noTransport()
    if (step === "confirmed") {
      same(saved(after), expected, "only current profile's decision changed")
      assert.notEqual(after.revision, before.revision, "expected a profile save")
      assert(after.openAIDecisions?.available, "saved binding not available")
      same(await readProfiles(), { ...storedBefore, profiles: expected.profiles, revision: after.revision }, "persisted file contains only the decision and revision changes")
    } else {
      same(saved(after), saved(before), "profile state must not change until confirmation")
      assert.equal(after.revision, before.revision, "no profile writes before confirmation")
      same(await readProfiles(), storedBefore, "no persisted profile change before confirmation")
    }
    stage(`TUI ${step}: profile and native metadata assertions passed`)
  })
  stage("TUI HTTP observation: exactly one profile save, no native credential or custom provider mutation")
  report.tuiPassed = true
  await route("SELECTED", true)
  await qa.stop(); client = await qa.start()
  same(saved(await snapshot()), expected, "saved binding and both profiles survive restart")
  same(await metadata(), baselineMetadata, "native accounts unchanged after restart")
  await route("RESTART", true)
  same(mock.attempts.map(({ prompt, status, headerMatched }) => ({ prompt, status, headerMatched })), ["QA_SELECTED", "QA_RESTART"].map(prompt => ({ prompt, status: 200, headerMatched: true })), "exact selected key on both local requests")
  stage("registered production task callback used exact saved key at local mock before and after restart")
  await client.credential.remove({ credentialID })
  const removed = await until(snapshot, value => value.openAIDecisions?.available === false, "selected key unavailable after removal", 5000)
  same(saved(removed), expected, "removing source must not rewrite profile")
  same(await active(), baselineMetadata.active, "OAuth remains active after removal")
  await route("REMOVED", false)
  await qa.stop(); client = await qa.start()
  same(saved(await snapshot()), expected, "missing-source binding remains pinned after restart")
  await route("REMOVED_RESTART", false)
  assert.equal(mock.attempts.length, 2, "no fallback Decisions call after source removal")
  assert(Object.values(mock.counts).every(count => count === 0), "no fallback Jev/chat calls")
  stage("deleted key: no fallback and caller selection before and after restart")
  report.status = "passed"
} catch (error) {
  report.error = String(error).replace(/sk-qa-[a-z0-9-]+/gi, "[REDACTED]").slice(0, 1800)
  process.exitCode = 1
} finally {
  mock.server.stop(true)
  report.mockRequests = mock.attempts
  report.otherMockCalls = mock.counts
  try {
    await qa.stop()
    const files = await scanNativeArtifacts(qa.root, inspect)
    report.scannedNativeArtifacts = files.map(file => file.split("/").at(-1))
    if (report.status === "passed") {
      for (const name of ["opencode.log", "routing-profiles.json", "routing-ledger.jsonl"]) assert(files.some(file => file.endsWith("/" + name)), `Missing checked artifact ${name}`)
    }
  } catch (error) {
    report.status = "artifact-check-failed"
    report.scanError = String(error).replace(/sk-qa-[a-z0-9-]+/gi, "[REDACTED]")
    process.exitCode = 1
  }
  try {
    const receipt = await qa.cleanup()
    inspect("service stdio", await readFile(join(scratch, "service.log")))
    report.isolation = { groupsGone: receipt.groupsGone, disposableRootRemoved: receipt.disposableRootRemoved,
      openedIsolatedDBs: receipt.openedDatabases.length, liveSessionCountsUnchanged: receipt.unchangedSessions,
      liveMessageCountUnchanged: receipt.unchanged }
  } catch (error) {
    report.status = "cleanup-or-stdio-check-failed"
    report.cleanupError = String(error).replace(/sk-qa-[a-z0-9-]+/gi, "[REDACTED]")
    process.exitCode = 1
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
  const result = JSON.stringify(report, null, 2) + "\n"
  inspect("final evidence", result)
  await mkdir(evidence, { recursive: true })
  await writeFile(join(evidence, "tui-and-transport.json"), result)
  console.log(result)
}

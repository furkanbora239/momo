#!/usr/bin/env bun
// MODIFIED: prove automatic effort selection at the native session and HTTP boundaries.
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { patchNodeRequireShim } from "../patch-node-require-shim"
import { assertLoopbackOnly, integrationID, leakCheck, secret } from "./momo-native-decisions-fixture"
import { harness, until } from "./momo-native-job-classification-harness"
import { merchant, plugin, variants } from "./momo-decisions-effort-fixture"

// Historical driver: keep the old scenario for reference, never run it as current acceptance.
if (import.meta.main) throw new Error("Retired Decisions profile QA; run momo-free-jev-setup.ts and momo-native-named-profile-qa.ts instead")
assertLoopbackOnly()
process.env.TMPDIR = "/tmp/opencode"
const build = await mkdtemp("/tmp/opencode/decisions-effort-")
const evidence = join(process.cwd(), ".omo/evidence/20261127-decisions-effort", build.split("/").at(-1)!)
const binary = join(process.env.HOME!, ".opencode/bin/opencode")
assert.equal((await Bun.file(binary).slice(0, 4).bytes()).toHex(), "7f454c46")
const hash = (data: Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex")
const save = (p: string, data: unknown) => writeFile(p, JSON.stringify(data, null, 2) + "\n")
await mkdir(evidence, { recursive: true })
const bundles: Record<string, string> = {}
for (const [name, src, ...externals] of [
  ["index", "packages/omo-opencode/src/index.ts", "zod", "cross-spawn"],
  ["tui", "packages/omo-opencode/src/v2/tui/index.ts", "@opentui/core", "@opentui/keymap", "@opentui/solid"],
] as const) {
  const path = join(build, name + ".js")
  const meta = join(build, name + ".meta.json")
  const proc = Bun.spawnSync([process.execPath, "build", src, `--metafile=${meta}`, "--outfile", path, "--target", "bun", "--format", "esm", ...externals.flatMap(id => ["--external", id])])
  assert.equal(proc.exitCode, 0, proc.stderr.toString())
  const paths = Object.keys((await Bun.file(meta).json()).inputs).filter(p => p.startsWith("packages/") && !p.includes("/node_modules/")).sort()
  assert(paths.includes(src), "Bundle input manifest must contain entrypoint")
  await save(join(evidence, name + "-inputs.json"), Object.fromEntries(await Promise.all(paths.map(async p => [p, hash(await readFile(p))]))))
  if (name === "index") await writeFile(path, patchNodeRequireShim(await readFile(path, "utf8"), path).content)
  bundles[name] = hash(await readFile(path))
}
await symlink(join(process.cwd(), "node_modules"), join(build, "node_modules"))
const key = secret(), inspect = leakCheck([key]), mock = merchant(key)
const qa = await harness(binary, build, { allowConcurrentMessageWrites: true })
qa.env.MOMO_QA_ENABLE_DECISIONS = "1"
const results: unknown[] = []
const report: Record<string, unknown> = { build, bundles, binarySha256: hash(await readFile(binary)), results,
  decisions: mock.decisions, childRequests: mock.children, fixtureErrors: mock.errors, status: "failed" }
const location = { directory: qa.project }
type Task = { id: string; sessionID: string; state: string; role: string; decisionId: string }
let client: Awaited<ReturnType<typeof qa.start>>
async function rpc(method: string, input: Parameters<typeof client.rpc.call>[0]["input"], rpcID = "momo.routing") {
  return (await client.rpc.call({ rpcID, method, location, input })).output
}
async function tasks(rootSessionID: string) {
  return ((await rpc("tasks", { rootSessionID }, "momo.native")) as { tasks: Task[] }).tasks
}
async function revision() { return ((await rpc("snapshot", {})) as { revision: string }).revision }
async function ledger() { return ((await rpc("exportDecisions", {}, "momo.native")) as { lines: string[] }).lines }
try {
  await writeFile(join(qa.plugin, "index.js"), plugin(join(build, "index.js"), mock.url))
  await save(join(qa.plugin, "package.json"), { name: "momo-effort-qa", type: "module", exports: { ".": "./index.js" } })
  await save(join(qa.env.OPENCODE_CONFIG_DIR!, "opencode.json"), { plugins: [`file:${qa.plugin}`], model: "contract/root" })
  await save(join(qa.env.OPENCODE_CONFIG_DIR!, "service.json"), { password: "local-qa" })
  await save(join(qa.project, ".omo/omo.jsonc"), { "[opencode]": { catalog: { auto_research: false }, manager: {
    jev: { provider_id: "qa-missing-jev", base_url: mock.url + "/jev/v1", model: "unavailable", max_attempts: 1 },
  } } })
  client = await qa.start()
  report.version = (await client.server.info()).version
  assert.equal(report.version, "2.4.2")
  const oauth = (await client.integration.get({ integrationID: "openai", location })).data.methods.find(m => m.type === "oauth")
  assert(oauth)
  await client.credential.create({ integrationID: "openai", label: "QA active", activate: true,
    value: { type: "oauth", methodID: oauth.id, access: "qa-not-real", refresh: "qa-not-real", expires: 4102444800000 } })
  await client.integration.connect.key({ location, integrationID, key, label: "QA only" })
  const { accounts } = await rpc("decisionsAccounts", {}) as { accounts: { id: string }[] }
  assert.equal(accounts.length, 1)
  await rpc("profileCreate", { revision: await revision(), profileID: "qa", label: "QA" })
  const roots = []
  for (const mode of ["PLAIN", "LOW", "HIGH", "REJECT", "UNCERTAIN", "INVALID", "DEFAULT"]) {
    const id = mode === "PLAIN" ? "advisor" : "worker"
    const spec = { providerID: "contract", id }
    const model = (await client.model.list({ location })).data.find(m => m.id === id && m.providerID === "contract")
    assert.deepEqual(model?.variants.map(v => v.id).sort(), variants[id].map(v => v.id).sort())
    await rpc("save", { revision: await revision(), profileID: "qa", activate: true, profile: {
      decision: { kind: "openai-decisions", source: "native", credentialID: accounts[0]!.id },
      pool: { mode: "allowlist", models: [spec] }, research: { kind: "off" }, advisors: [],
    } })
    mock.select(mode, id)
    const root = await client.session.create({ location, agent: "momo-orchestrator", model: { providerID: "contract", id: "root" } })
    roots.push(root.id)
    await client.session.prompt({ sessionID: root.id, text: `EFFORT_ROUTE_${mode}`, resume: true })
    const task = await until(async () => (await tasks(root.id))[0], row => !!row && ["succeeded", "failed", "awaiting_selection"].includes(row.state), mode + " terminal task", 20000)
    if (task?.state !== "succeeded") report.lastDecision = ((await rpc("snapshot", {})) as { lastDecision?: unknown }).lastDecision
    assert.equal(task?.state, "succeeded")
    assert.equal(task.role, "worker")
    const session = await client.session.get({ sessionID: task.sessionID })
    const calls = mock.decisions.filter(d => d.mode === mode)
    const bodies = mock.children.filter(d => d.mode === mode)
    results.push({ mode, root: root.id, task: task.id, decisionId: task.decisionId, session: session.id, model: session.model, nativeVariants: model?.variants })
    const receipts = await ledger()
    inspect("ledger", receipts)
    const completed = receipts.map(line => JSON.parse(line)).filter(row => row.type === "jev_call" && row.status === "complete")
    const routeCharges = completed.filter(row => row.callId === "routing:" + task.decisionId)
    assert.equal(routeCharges.length, 1)
    assert.equal(routeCharges[0].usage.inputTokens, 17)
    const efforts = completed.filter(row => row.callId === "effort:" + task.decisionId)
    assert.equal(efforts.length, mode === "PLAIN" ? 0 : 1)
    if (efforts.length && mode !== "REJECT") assert.equal(efforts[0].usage.inputTokens, 13)
    assert.deepEqual(mock.errors, [])
    assert.equal(calls[0]?.question.name, "route")
    assert.equal(calls.length, mode === "PLAIN" ? 1 : 2)
    if (calls[1]) assert.notEqual(calls[1].question.name, "route")
    const selected = ["HIGH", "LOW"].includes(mode) ? mode.toLowerCase() : null
    assert.deepEqual(session.model, { ...spec, variant: selected ?? "default" })
    assert.deepEqual(bodies, [{ mode, model: id, marker: true, ...(selected && { reasoning_effort: selected }) }])
  }
  const lines = await ledger()
  inspect("ledger", lines)
  await save(join(evidence, "merchant-ledger.json"), lines.map(line => JSON.parse(line)).filter(row =>
    row.type === "jev_call" && ["effort", "routing"].includes(row.purpose)))
  const before = [mock.decisions.length, mock.children.length]
  await qa.stop()
  client = await qa.start()
  for (const root of roots) assert.equal((await tasks(root))[0]?.state, "succeeded")
  assert.deepEqual(await ledger(), lines)
  assert.deepEqual([mock.decisions.length, mock.children.length], before)
  report.recovery = { completedTasks: roots.length, before, after: [mock.decisions.length, mock.children.length], ledgerLines: lines.length }
  report.status = "passed"
} catch (error) {
  report.error = String(error)
  process.exitCode = 1
} finally {
  try { report.isolation = await qa.cleanup() } catch (error) { report.cleanupError = String(error); report.status = "failed"; process.exitCode = 1 }
  mock.server.stop(true)
  inspect("receipt", report)
  await save(join(evidence, "receipt.json"), report)
  console.log(evidence, report.status, report.error ?? "")
}

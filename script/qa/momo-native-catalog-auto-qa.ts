#!/usr/bin/env bun
// MODIFIED: read-only native inventory and isolated catalog policy acceptance.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { OpenCode } from "../../packages/omo-opencode/node_modules/@opencode/client/dist/promise/index.js"
import { patchNodeRequireShim } from "../patch-node-require-shim"
import { harness, until } from "./momo-native-job-classification-harness"
import { assertLoopbackOnly } from "./momo-native-decisions-fixture"
import { researchResponse, researchEntry, sharedCatalogFixture } from "./momo-native-shared-catalog-fixture"
import { contractResponse, type ContractRequest } from "./momo-native-tool-contract-fixture"

const repo = process.cwd(), home = process.env.HOME!
const evidence = join(repo, ".omo/evidence/20261127-catalog-research-pipeline/qa")
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex")
const projectState = (home: string, project: string) => join(home, ".omo/native/projects", hash(project).slice(0, 24))
const save = (path: string, value: unknown) => writeFile(path, JSON.stringify(value, null, 2) + "\n")
await mkdir(evidence, { recursive: true })
type Model = { providerID: string; id: string }
async function preflight() {
  const service = await Bun.file(join(home, ".local/state/opencode/service.json")).json()
  assert.equal(new URL(service.url).hostname, "127.0.0.1")
  const client = OpenCode.make({ baseUrl: service.url, headers: { authorization: "Basic " + Buffer.from("opencode:" + service.password).toString("base64") } })
  const state = projectState(home, repo)
  const profiles = await Bun.file(join(state, "routing-profiles.json")).json()
  const ids: Model[] = profiles.profiles[profiles.active].pool.models.filter((row: Model) => row.providerID === "opencode")
  assert.equal(new Set(ids.map(row => row.id)).size, 10)
  const { output } = await client.rpc.call({ rpcID: "momo.native", method: "catalogSnapshot", input: {}, location: { directory: repo } })
  const { snapshot } = output as { snapshot: { fetchedAt: string; models: (Model & { available: boolean; toolCall?: boolean; priceSource?: string; priceOrigin?: string; inputPricePerMillion?: number; outputPricePerMillion?: number })[] } }
  const health = await Bun.file(join(state, "model-policy-health.json")).json()
  const now = Date.now()
  await save(join(evidence, "live-preflight.json"), { observedAt: new Date(now), version: service.version, fetchedAt: snapshot.fetchedAt, research: profiles.profiles[profiles.active].research.kind, inferenceProbed: false,
    candidates: ids.map(({ id }) => {
      const model = snapshot.models.find(row => row.providerID === "opencode" && row.id === id)
      const entry = health.entries.find((row: { model: Model; quota?: { status?: number } }) => row.model.providerID === "opencode" && row.model.id === id && row.quota?.status === 429)
      return { id, present: !!model, available: model?.available, toolCall: model?.toolCall, priceSource: model?.priceSource, origin: model?.priceOrigin, input: model?.inputPricePerMillion, output: model?.outputPricePerMillion,
        observed429: entry ? { status: 429, type: entry.quota.type, at: new Date(entry.observedAt), reset: new Date(entry.unavailableUntil), active: entry.unavailableUntil > now } : null }
    }) })
}
if (process.argv.includes("--preflight")) { await preflight(); process.exit(0) }

// unshare -Urn sh -c 'ip link set lo up && bun script/qa/momo-native-catalog-auto-qa.ts'
assertLoopbackOnly()
const build = await mkdtemp("/tmp/opencode/catalog-auto-")
const entry = join(build, "index.js"), binary = join(home, ".opencode/bin/opencode")
const args = ["build", "packages/omo-opencode/src/index.ts", "--outdir", build, "--target", "bun", "--format", "esm", "--external", "zod", "--external", "cross-spawn"]
assert.equal(Bun.spawnSync([process.execPath, ...args]).exitCode, 0, "Plugin bundle build failed")
await writeFile(entry, patchNodeRequireShim(await readFile(entry, "utf8"), entry).content)
const tui = join(build, "tui.js")
const tuiArgs = ["build", "packages/omo-opencode/src/v2/tui/index.ts", "--outfile", tui, "--target", "bun", "--format", "esm", ...["@opentui/core", "@opentui/keymap", "@opentui/solid"].flatMap(name => ["--external", name])]
assert.equal(Bun.spawnSync([process.execPath, ...tuiArgs]).exitCode, 0, "TUI bundle build failed")
await symlink(join(repo, "node_modules"), join(build, "node_modules"))
await save(join(evidence, "bundle.json"), { entry, args, sha256: hash(await readFile(entry)), tui, tuiArgs, tuiSha256: hash(await readFile(tui)), binary, binarySha256: hash(await readFile(binary)) })
process.env.TMPDIR = "/tmp/opencode"

async function scenario(mode: "free-first" | "cheap-fallback" | "quota") {
  const out = join(evidence, build.split("/").at(-1)!, mode)
  const qa = await harness(binary, out, { allowConcurrentMessageWrites: true })
  const state = projectState(qa.env.HOME!, qa.project)
  const maintenance = join(state, "catalog-maintenance.json")
  const knowledge = join(qa.env.HOME!, ".omo/native/catalog-knowledge.json")
  const json = async (path: string) => JSON.parse(await readFile(path, "utf8"))
  const models = [
    { providerID: "qa-expensive", id: "mimo-v2.6-flash-free", price: 5 },
    { providerID: "qa-new", id: researchEntry.id, price: 8 },
    { providerID: "qa-cheap", id: "mimo-v2.6-flash-free", price: 0.1 },
    { providerID: "qa-free", id: "mimo-v2.6-flash-free", price: 0 },
    ...(mode === "quota" ? [{ providerID: "qa-free-b", id: "mimo-v2.6-flash-free", price: 0 }] : []),
  ]
  const expected = mode === "free-first" ? "qa-free" : "qa-cheap"
  const calls: { path: string; kind: string }[] = []
  let created = false, unexpected = false, offlineProbes = 0
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname, provider = path.split("/")[1]
    if (path === "/qa-free/v1/models" && mode === "cheap-fallback") {
      offlineProbes++
      return new Response("fixture offline", { status: 503 })
    }
    if (path.endsWith("/models")) return Response.json({ data: models.filter(row => row.providerID === provider).map(({ id }) => ({ id })) })
    const body = await request.json() as ContractRequest
    if (mode === "quota" && ["/qa-free/v1/chat/completions", "/qa-free-b/v1/chat/completions"].includes(path)) {
      calls.push({ path, kind: "fixture-429" })
      return Response.json({ error: { name: "FreeUsageLimitError", code: "insufficient_quota", message: "Free usage limit reached" } }, { status: 429, headers: { "retry-after": "600" } })
    }
    if (!body.tools?.length && !body.messages.some(row => row.role === "tool")) {
      calls.push({ path, kind: "auxiliary" })
      return contractResponse(body.model, { text: "Catalog QA" })
    }
    if (path === "/qa-expensive/v1/chat/completions" && JSON.stringify(body.messages).includes("MAKE_PENDING")) {
      calls.push({ path, kind: "root" })
      if (!created && body.tools?.some(tool => tool.function?.name === "execute")) {
        created = true
        return contractResponse(body.model, { code: `return await tools.momo_task({action:"create",prompt:"Inspect the fixture",scope:"Read only",acceptance:"Return fixture identity",view:"brief"})` })
      }
      return contractResponse(body.model, { text: "Fixture pending selection" })
    }
    if (path === `/${expected}/v1/chat/completions`) {
      calls.push({ path, kind: body.messages.some(row => row.role === "tool") ? "tool-result" : "enrich-call" })
      return researchResponse(body)
    }
    if (path === "/qa-expensive/v1/chat/completions" && JSON.stringify(body.messages.at(-1)).includes("ntask_maintenance_") && JSON.stringify(body.messages.at(-1)).includes("background-result")) {
      calls.push({ path, kind: "native-maintenance-parent-wakeup" })
      return contractResponse(body.model, { text: "Maintenance result received" })
    }
    calls.push({ path, kind: "unexpected" }); unexpected = true
    return Response.json({ error: "unexpected fixture call" }, { status: 400 })
  } })
  const receipt: Record<string, unknown> = { mode, expected, calls, network: "loopback-only namespace", bundle: entry }
  async function profile(kind: string) {
    await save(join(state, "routing-profiles.json"), { version: 1, revision: crypto.randomUUID(), active: "qa", profiles: { qa: { decision: { kind: "manual" }, pool: { mode: "all", models: [] }, advisors: [], research: { kind } } } })
  }
  try {
    await mkdir(state, { recursive: true })
    await profile("off")
    const file = join(qa.root, "models.json")
    await save(file, models)
    const base = `http://127.0.0.1:${server.port}`
    const fixture = sharedCatalogFixture(entry, base, file)
      .replace("aisdk:@ai-sdk/openai-compatible", "@opencode/ai/providers/openai-compatible")
      .replace("modelID:row.id,providerID:", "modelID:row.id,type:'chat',providerID:")
    // Reject all non-loopback fetches instead of relying on credentials being absent.
    await writeFile(join(qa.plugin, "index.js"), fixture.replace("const original=globalThis.fetch;", `const raw=globalThis.fetch;const original=Object.assign((input,init)=>{const u=new URL(input.url??input);if(u.hostname!=="127.0.0.1")throw Error("non-loopback fetch denied");return raw(input,init)},{preconnect:raw.preconnect});`))
    await save(join(qa.plugin, "package.json"), { name: "momo-catalog-auto-qa", type: "module", exports: { ".": "./index.js" } })
    await save(join(qa.env.OPENCODE_CONFIG_DIR!, "opencode.json"), { plugins: [`file:${qa.plugin}`], model: "qa-expensive/mimo-v2.6-flash-free" })
    await save(join(qa.env.OPENCODE_CONFIG_DIR!, "service.json"), { password: "local-qa" })
    let client = await qa.start()
    receipt.version = (await client.server.info()).version
    assert(["2.4.2", "2.4.5"].includes(String(receipt.version)), `Unsupported fixture version: ${receipt.version}`)
    const root = await client.session.create({ location: { directory: qa.project }, agent: "momo-orchestrator", model: { providerID: "qa-expensive", id: models[0]!.id } })
    await client.session.prompt({ sessionID: root.id, text: "MAKE_PENDING", resume: true })
    const pending = async () => {
      const { output } = await client.rpc.call({ rpcID: "momo.native", method: "tasks", input: { rootSessionID: root.id }, location: { directory: qa.project } })
      return (output as { tasks: { id: string; state: string }[] }).tasks.find(row => row.state === "awaiting_selection")?.id
    }
    const pendingID = await until(pending, Boolean, "manual task awaiting selection")
    await client.session.wait({ sessionID: root.id })
    assert(!calls.some(row => !["root", "auxiliary"].includes(row.kind)) && !(await Bun.file(knowledge).exists()))
    receipt.off = { pendingID, noResearch: true }
    await qa.stop()
    await profile("cheapest")
    client = await qa.start()
    const completed = await until(async () => await Bun.file(maintenance).exists() ? await json(maintenance) : null,
      data => data?.entries?.some((row: { status: string }) => row.status === "completed"), "maintenance completed despite awaiting_selection", 45000)
    assert.equal(completed.entries.length, 1)
    assert.equal(completed.entries[0].executor.providerID, expected)
    if (mode === "quota") {
      assert.equal(completed.entries[0].quotaExecutor.providerID, "qa-free")
      const health = (await json(join(state, "model-policy-health.json"))).entries
      assert.deepEqual(health.map((row: {model: Model}) => row.model.providerID).sort(), ["qa-free", "qa-free-b"])
      for (const row of health) {
        assert.equal(row.quota.type, "provider.free-limit")
        assert.equal(row.quota.status, 429)
      }
      assert.equal(completed.entries[0].attempt, 3)
      assert.equal(new Set([...health.map((row: { taskID: string }) => row.taskID), completed.entries[0].taskID]).size, 3)
      assert.deepEqual(calls.filter(row => row.kind === "fixture-429").map(row => row.path), ["/qa-free/v1/chat/completions", "/qa-free-b/v1/chat/completions"])
      await save(join(out, "observed-quota.json"), health)
    }
    assert.equal(await pending(), pendingID)
    if (mode === "cheap-fallback") assert(offlineProbes > 0)
    receipt.offlineModelProbes = offlineProbes
    const card = (await json(knowledge)).entries["qa-new/unresearched-v1"]
    assert.equal(card.summary, researchEntry.summary)
    assert.deepEqual(card.sources, researchEntry.sources)
    assert(calls.some(row => row.kind === "tool-result"))
    await save(join(out, "persisted-card.json"), card)
    await save(join(out, "maintenance.json"), completed)
    const db = join(qa.env.XDG_DATA_HOME!, "opencode/opencode.db")
    const rows = JSON.parse(execFileSync("sqlite3", ["-readonly", "-json", db, `select s.agent, s.id as sessionID, s.parent_id as parentID, p.data from session_part p join session_v2 s on s.id=p.session_id where p.type='tool' and s.agent='momo-catalog-researcher'`], { encoding: "utf8" }) || "[]") as { agent: string; sessionID: string; parentID: string | null; data: string }[]
    const tools = rows.flatMap(row => {
      const part = JSON.parse(row.data)
      const called: { tool: string; status: string }[] = part.state.metadata?.toolCalls ?? [{ tool: part.name, status: part.state.status }]
      return called.map(({ tool, status }) => ({ sessionID: row.sessionID, parentID: row.parentID, agent: row.agent, tool, status }))
    })
    assert.equal(tools.filter(row => row.tool === "momo_catalog_enrich" && row.status === "completed").length, 1)
    await save(join(out, "tool-executions.json"), tools)
    assert(tools.every(row => row.parentID === null), "Research session attached to a generating native parent")
    await Bun.sleep(500)
    const before = calls.length
    await qa.stop()
    client = await qa.start()
    await client.rpc.call({ rpcID: "momo.native", method: "catalogSnapshot", input: {}, location: { directory: qa.project } })
    await Bun.sleep(2500)
    assert.equal(calls.length, before)
    assert.deepEqual(await json(maintenance), completed)
    assert.deepEqual((await json(knowledge)).entries["qa-new/unresearched-v1"], card)
    assert.equal(await pending(), pendingID)
    assert(!unexpected)
    receipt.restart = { unchangedMaintenance: true, additionalCalls: 0 }
    receipt.maintenanceParentWakeups = calls.filter(row => row.kind === "native-maintenance-parent-wakeup").length
    assert.equal(receipt.maintenanceParentWakeups, 0, "Maintenance result woke another model")
    receipt.passed = true
  } catch (error) {
    receipt.error = error instanceof Error ? error.stack : String(error)
    if (await Bun.file(maintenance).exists()) await save(join(out, "maintenance.json"), await json(maintenance))
    process.exitCode = 1
  } finally {
    try { receipt.cleanup = await qa.cleanup() } catch (error) { receipt.cleanupError = String(error); process.exitCode = 1 }
    server.stop(true)
    await save(join(out, "receipt.json"), receipt)
    console.log(mode, receipt.passed ?? receipt.error, receipt.cleanupError ?? "")
  }
}
if (!process.argv.includes("--quota-only")) {
  await scenario("free-first")
  await scenario("cheap-fallback")
}
await scenario("quota")

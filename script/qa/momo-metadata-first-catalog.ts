#!/usr/bin/env bun
// MODIFIED: metadata-first catalog acceptance in an isolated OpenCode service.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { patchNodeRequireShim } from "../patch-node-require-shim"
import { assertLoopbackOnly } from "./momo-native-decisions-fixture"
import { harness, until } from "./momo-native-job-classification-harness"
import { researchEntry, researchResponse } from "./momo-native-shared-catalog-fixture"
import { contractResponse, type ContractRequest } from "./momo-native-tool-contract-fixture"
import { bootstrapFixture, codex, paid, description, modes, type Mode } from "./momo-metadata-first-fixture"

assertLoopbackOnly()
process.env.TMPDIR = "/tmp/opencode"
const build = await mkdtemp("/tmp/opencode/metadata-first-")
const entry = join(build, "index.js"), binary = join(process.env.HOME!, ".opencode/bin/opencode")
const evidence = join(process.cwd(), ".omo/evidence/20261127-metadata-first-catalog", build.split("/").at(-1)!)
const hash = (v: string | Buffer) => createHash("sha256").update(v).digest("hex")
const save = (path: string, data: unknown) => writeFile(path, JSON.stringify(data, null, 2) + "\n")
await mkdir(evidence, { recursive: true })
const args = ["build", "packages/omo-opencode/src/index.ts", "--outdir", build, "--target", "bun", "--format", "esm", "--external", "zod", "--external", "cross-spawn"]
assert.equal(Bun.spawnSync([process.execPath, ...args]).exitCode, 0)
await writeFile(entry, patchNodeRequireShim(await readFile(entry, "utf8"), entry).content)
await chmod(entry, 0o444)
await symlink(join(process.cwd(), "node_modules"), join(build, "node_modules"))
const entryHash = hash(await readFile(entry))
await save(join(evidence, "bundle.json"), { entry, args, sha256: entryHash, binary, binarySha256: hash(await readFile(binary)),
  qaInputs: Object.fromEntries(await Promise.all(["momo-metadata-first-catalog.ts", "momo-metadata-first-fixture.ts"].map(async file => [file, hash(await readFile(join(import.meta.dir, file)))]))) })

async function scenario(mode: Mode) {
  const out = join(evidence, mode)
  const qa = await harness(binary, out, { allowConcurrentMessageWrites: true })
  const target = { providerID: researchEntry.providerID, id: researchEntry.id }
  const free = { ...paid, providerID: "qa-free" }
  const models = [codex, paid, ...(mode === "covered-only" ? [] : [target]), ...(mode === "free-first" ? [free] : [])]
  const expected = mode === "free-first" ? free : paid
  const calls: { path: string; method: string; authorizationPresent: boolean; model?: string; exactTarget?: boolean; toolResult?: boolean }[] = []
  const errors: string[] = []
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req): Promise<Response> {
    const path = new URL(req.url).pathname
    const call: typeof calls[number] = { path, method: req.method, authorizationPresent: req.headers.has("authorization") || req.headers.has("x-api-key") }
    calls.push(call)
    try {
      assert(!call.authorizationPresent, "Unexpected credential header at fixture transport")
      const row = models.find(m => m.providerID === path.split("/")[1])
      if (path === "/reference" && req.method === "GET") return Response.json(Object.fromEntries(models.map(m => [m.providerID, {
        id: m.providerID, api: m === codex ? "https://api.openai.com/v1" : `http://127.0.0.1:${server.port}/${m.providerID}/v1`,
        npm: m === codex ? "@ai-sdk/openai" : "@ai-sdk/openai-compatible",
        models: { [m.id]: { id: m.id, name: m.id, ...(m === codex ? { description, reasoning: true, cost: { input: 17, output: 91 } }
          : m === paid ? { description, cost: { input: 5, output: 8 } } : m === free ? { description, cost: { input: 0, output: 0 } } : {}) } },
      }])))
      assert(row)
      if (path === `/${row.providerID}/v1/models` && req.method === "GET") return Response.json({ data: [{ id: row.id }] })
      assert.equal(mode !== "public-only", true, "Public metadata caused inference")
      assert.equal(path, `/${expected.providerID}/v1/chat/completions`)
      const body = await req.json() as ContractRequest
      call.model = body.model
      assert.equal(call.model, expected.id)
      call.toolResult = body.messages.some(m => m.role === "tool")
      if (!body.tools?.length && !call.toolResult) return contractResponse(body.model, { text: "Catalog fixture" })
      call.exactTarget = JSON.stringify(body.messages).includes(`${target.providerID}/${target.id}`)
      assert(call.exactTarget)
      return researchResponse(body)
    } catch (err) { errors.push(String(err)); return Response.json({ error: "Fixture contract mismatch" }, { status: 400 }) }
  } })
  const state = join(qa.env.HOME!, ".omo/native/projects", hash(qa.project).slice(0, 24))
  const knowledge = join(qa.env.HOME!, ".omo/native/catalog-knowledge.json")
  const maintenance = join(state, "catalog-maintenance.json")
  const report: Record<string, unknown> = { mode, calls, errors, metadataAuth: "synthetic native plugin context; no credential store", network: "loopback-only namespace" }
  try {
    await mkdir(state, { recursive: true })
    const research = mode === "public-only" ? { kind: "off" } : { kind: mode === "unbound" ? "inherit" : "cheapest" }
    await save(join(state, "routing-profiles.json"), { version: 1, revision: crypto.randomUUID(), active: "qa", profiles: {
      qa: { decision: { kind: "manual" }, research, advisors: [], pool: { mode: "allowlist", models: models } },
    } })
    if (mode === "gap" || mode === "covered-only") await save(maintenance, { version: 1, entries: [{ model: codex,
      context: { decisionId: "prior", rootSessionID: "prior", parentSessionID: "prior", parentRole: "orchestrator" }, status: "queued", updatedAt: Date.now() }] })
    await writeFile(join(qa.plugin, "index.js"), bootstrapFixture(entry, `http://127.0.0.1:${server.port}`, mode, models))
    await save(join(qa.plugin, "package.json"), { name: "momo-metadata-first-qa", type: "module", exports: { ".": "./index.js" } })
    await save(join(qa.env.OPENCODE_CONFIG_DIR!, "opencode.json"), { plugins: [`file:${qa.plugin}`], model: `${paid.providerID}/${paid.id}` })
    await save(join(qa.env.OPENCODE_CONFIG_DIR!, "service.json"), { password: "local-qa" })
    const client = await qa.start()
    report.version = (await client.server.info()).version
    assert(["2.4.2", "2.4.5"].includes(String(report.version)), `Unsupported fixture version: ${report.version}`)
    const { output } = await client.rpc.call({ rpcID: "momo.native", method: "catalogSnapshot", input: {}, location: { directory: qa.project } })
    const { snapshot } = output as { snapshot: { models: { providerID: string; id: string; published?: { description?: string; reasoning?: boolean }; priceCurrency?: string; priceSource?: string; inputPricePerMillion?: number; outputPricePerMillion?: number }[] } }
    const fact = snapshot.models.find(m => m.providerID === codex.providerID && m.id === codex.id)
    report.codex = fact ?? null
    const paidFact = snapshot.models.find(m => m.providerID === paid.providerID)
    assert(paidFact?.priceSource === "models.dev" && paidFact.inputPricePerMillion === 5 && paidFact.outputPricePerMillion === 8)
    report.metered = paidFact
    {
      assert.equal(fact?.published?.description, description)
      assert.equal(fact.published.reasoning, true)
      assert.notEqual(fact.priceCurrency, "USD")
      for (const field of ["inputPricePerMillion", "outputPricePerMillion"]) assert(!(field in fact) && !(field in fact.published))
    }
    assert(calls.some(c => c.path === "/reference"))
    if (["public-only", "covered-only", "unbound"].includes(mode)) {
      await Bun.sleep(1200)
      assert(!calls.some(c => c.method === "POST"))
      assert(!await Bun.file(knowledge).exists())
      if (mode === "covered-only") {
        const record = await until(async () => Bun.file(maintenance).json(), v => v.entries[0]?.status === "covered", "covered prior job")
        assert.equal(record.entries.length, 1)
        assert.equal(record.entries[0].reason, "published_description")
        assert(!record.entries[0].taskID)
        report.maintenance = record
      }
      report.publicReferenceCreatedResearchCard = false
    } else {
      const record = await until(async () => await Bun.file(maintenance).exists() ? await Bun.file(maintenance).json() : undefined,
        v => errors.length > 0 || v?.entries?.some((r: { status: string }) => ["failed", "completed"].includes(r.status)), "terminal maintenance", 35000)
      report.maintenance = record
      assert.deepEqual(errors, [])
      assert.equal(record.entries.length, mode === "gap" ? 2 : 1)
      const task = record.entries.find((r: { status: string }) => r.status === "completed")
      assert.deepEqual(task.model, target)
      assert.deepEqual(task.executor, expected)
      const entries = (await Bun.file(knowledge).json()).entries
      assert.deepEqual(Object.keys(entries), [`${target.providerID}/${target.id}`])
      const card = entries[`${target.providerID}/${target.id}`]
      const { researchedAt, ...saved } = card
      assert.deepEqual(saved, researchEntry)
      assert(Number.isFinite(Date.parse(researchedAt)))
      assert(calls.some(c => c.exactTarget && c.toolResult))
      report.persistedCard = card
      const query = `SELECT s.id, s.agent, s.parent_id AS parentID, p.data FROM session_part p JOIN session_v2 s ON s.id=p.session_id WHERE s.agent='momo-catalog-researcher' AND p.type='tool'`
      const rows = JSON.parse(execFileSync("sqlite3", ["-readonly", "-json", join(qa.env.XDG_DATA_HOME!, "opencode/opencode.db"), query], { encoding: "utf8" }) || "[]") as { id: string; agent: string; parentID: string | null; data: string }[]
      const tools = rows.flatMap(({ data, ...session }) => {
        const part = JSON.parse(data)
        const called: { tool: string; status: string }[] = part.state.metadata?.toolCalls ?? [{ tool: part.name, status: part.state.status }]
        return called.map(({ tool, status }) => ({ ...session, tool, status }))
      })
      assert.equal(tools.filter(row => row.tool === "momo_catalog_enrich" && row.status === "completed" && row.parentID === null).length, 1)
      report.nativeTools = tools
    }
    const stateResult = await client.rpc.call({ rpcID: "momo.native", method: "catalogSnapshot", input: {}, location: { directory: qa.project } })
    const discovery = (stateResult.output as { snapshot: { discovery?: { covered: number }; discoveryBlockReason?: string } }).snapshot
    if (mode === "covered-only") assert.equal(discovery.discovery?.covered, 2)
    if (mode === "unbound") assert.equal(discovery.discoveryBlockReason, "no_eligible_verified_free_executor")
    if (mode === "public-only") assert.equal(discovery.discoveryBlockReason, "automatic_research_disabled")
    report.discovery = discovery.discovery
    report.discoveryBlockReason = discovery.discoveryBlockReason
    assert.deepEqual(errors, [])
    assert.equal(calls.filter(c => c.path === "/reference" && c.method === "GET").length, 1)
    report.passed = true
  } catch (err) {
    process.exitCode = 1
    report.error = String(err)
    if (await Bun.file(maintenance).exists()) report.maintenance = await Bun.file(maintenance).json()
  } finally {
    server.stop(true)
    try { report.cleanup = await qa.cleanup() } catch (err) { process.exitCode = 1; report.cleanupError = String(err) }
    await rm(join(out, "service.log"), { force: true })
    await save(join(out, "receipt.json"), report)
    console.log(out, report.error ?? "passed", report.cleanupError ?? "")
  }
}
const cases = process.argv.slice(2)
assert(cases.every(value => modes.some(mode => mode === value)))
for (const mode of modes) if (!cases.length || cases.includes(mode)) await scenario(mode)
assert.equal(hash(await readFile(entry)), entryHash, "Loaded bundle changed while the service was running")

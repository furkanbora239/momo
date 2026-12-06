#!/usr/bin/env bun
// MODIFIED: real isolated runtime receipt for shared snapshot retrieval and exact native routing.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { isAbsolute, join, resolve } from "node:path"
import { createSharedSnapshotReader } from "../../packages/omo-opencode/src/native-catalog/shared-snapshot-reader"
import { parseSharedCatalogSnapshot } from "../../packages/omo-opencode/src/native-catalog/shared-snapshot"
import { harness, until } from "./momo-native-job-classification-harness"
import { contractResponse, type ContractRequest } from "./momo-native-tool-contract-fixture"
import type { JevRequest } from "./momo-native-job-classification-fixture"

const manifestURL = "https://raw.githubusercontent.com/furkanbora239/momo-model-catalog/model-catalog-v1/manifest.json"
const prefix = new URL(".", manifestURL).href
const binary = process.env.MOMO_NATIVE_OPENCODE_BIN
assert(binary && isAbsolute(binary), "Set MOMO_NATIVE_OPENCODE_BIN to the real binary, not a user launcher")
const evidence = process.env.MOMO_NATIVE_EVIDENCE_DIR ?? join(process.cwd(), ".omo/evidence/20261206-shared-snapshot")
await mkdir(evidence, { recursive: true })
const qa = await harness(binary, evidence, { skipLiveDatabase: true })
const producerOutput = process.env.MOMO_QA_PRODUCER_OUTPUT
const mode = process.argv.includes("--public") ? "published" : producerOutput ? "prerelease" : "fixture"
const asOf = new Date().toISOString()
const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex")
const fromRelease = process.env.MOMO_QA_SHARED_MODEL ?? "qa-exact-v1"
const fromProvider = process.env.MOMO_QA_SHARED_PROVIDER ?? "openai"
assert(["openai", "anthropic"].includes(fromProvider))
const bootstrapModel = fromRelease === "gpt-6-luna" ? "gpt-6.2-sol" : "gpt-6-luna"
const makeFixture = () => {
  const releaseID = `${fromProvider}/${fromRelease}`
  const revision = "b".repeat(40), digest = "1".repeat(64)
  const source = { url: "https://example.test/source", license: "Synthetic fixture", licenseURL: "https://example.test/license", attribution: "Synthetic fixture", collectedAt: asOf, sha256: digest }
  const config = "effort:max"
  const run = { releaseID, benchmark: "coding", harness: null, resultDate: null, configuration: config, label: "QA model v1" }
  const snapshot = JSON.stringify({
    schemaVersion: 1, asOf, producerRevision: revision, aliasTableSHA256: digest,
    sources: [
      { ...source, id: "models.dev", revision },
      { ...source, id: "livebench", revision: digest, cohort: "20261106", configurationCitation: source.url, configurationSHA256: digest },
      { ...source, id: "arena", revision, track: "text", split: "latest", styleControlled: false },
    ],
    releases: [{ releaseID }],
    offers: [{ providerID: fromProvider, modelID: fromRelease, releaseID, inputUSDPerMillion: 1.25, outputUSDPerMillion: 4.5, sourceID: "models.dev" }],
    runs: [
      { ...run, sourceID: "livebench", score: 70, version: "v2/20261106", metric: "mean-task-score-0-100", publicationDate: null },
      { ...run, sourceID: "arena", score: 1500, version: revision, metric: "Bradley-Terry rating", publicationDate: asOf.slice(0, 10) },
    ],
    aliases: ["livebench", "arena"].map(sourceID => ({ sourceID, label: run.label, releaseID, configuration: config,
      sourceRevision: sourceID === "livebench" ? digest : revision, sourceSHA256: digest, citation: source.url })), registry: [],
  })
  const hash = sha256(snapshot)
  return { manifest: JSON.stringify({ schemaVersion: 1, asOf, sha256: hash, bytes: Buffer.byteLength(snapshot), path: `snapshots/${hash}.json` }), snapshot }
}
type Mode = "cold" | "same" | "corrupt" | "offline" | "changed"
let stage: Mode = "cold", pair = makeFixture(), path = "", requests: JevRequest[] = [], origins: string[] = []
const receipt: Record<string, unknown> = { status: "failed", mode, noInference: true }
const urlLog: { stage: Mode; path: string; etag: string | null }[] = []
const errors: string[] = []
const toolNames: (string | undefined)[][] = []
const routes: { menu: string; scenario: string; stages: string[]; error: string }[] = []
const schemaPayloads: unknown[] = []
const schemaProbe = `
const get = async (tool, operation) => JSON.parse(await tool({action:'help',operation}));
const schemas = await Promise.all([get(tools.momo_task,'select'), get(tools.momo_task,'candidates'), get(tools.momo_consult,'candidates')]);
if (schemas.some(entry => !entry.inputSchema.properties.role.enum.includes('worker') || entry.inputSchema.properties.role.enum.includes('catalog-researcher')))
  throw new Error('Unexpected public role enum');
return {proof:'PUBLIC_ROLE_SCHEMAS_VERIFIED',schemas};`
const filler = Array.from({ length: 64 }, (_, i) => `route-fixture-${i}`)
let expanded = false
let probe: "exact" | "alias" | "error" | "schema" = "exact"
let usedTool = false
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  const target = new URL(request.url).pathname
  try {
    if (target.startsWith("/catalog/")) {
      const match = request.headers.get("if-none-match")
      urlLog.push({ stage, path: target, etag: match })
      if (stage === "offline") return new Response(null, { status: 503 })
      if (target === "/catalog/manifest.json") {
        if (stage === "same" && match === '"fixture"') return new Response(null, { status: 304 })
        return new Response(pair.manifest, { headers: { etag: stage === "changed" ? '"new-fixture"' : '"fixture"' } })
      }
      assert.equal(target, `/catalog/${path}`)
      return new Response(stage === "corrupt" ? "corrupt-download" : pair.snapshot)
    }
    origins.push(target)
    if (target === "/model/v1/models") return Response.json({ data: [{ id: "root" }] })
    if (target.endsWith("/systemone")) {
      const body = await request.json() as JevRequest
      requests.push(body)
      const [question] = Object.keys(body.questions)
      assert(question && Object.keys(body.questions).length === 1)
      const finalist = probe === "alias" ? fromRelease.toUpperCase() : fromRelease
      let choice: string, confidence = 0.99
      if (question === "role") {
        assert(expanded)
        choice = "worker"
      } else if (question === "candidate") {
        choice = `worker|${fromProvider}/${finalist}`
        // Do not dispatch the exact fixture through a non-loopback transport.
        if (probe === "exact") confidence = 0.1
      } else {
        assert.equal(question, "modelAdequacy", "Unexpected routing or catalog maintenance call")
        const preference = requests.at(-2)!
        const { prompt, scope, acceptance } = JSON.parse(preference.state).input
        assert(prompt.includes("Choose an eligible worker from native evidence"))
        assert.equal(scope, "fixture scope")
        assert.equal(acceptance, "fixture acceptance")
        const state = JSON.parse(body.state)
        assert.deepEqual(state, {
          brief: { prompt, scope, acceptance },
          selectedCandidate: JSON.parse(preference.questions.candidate!.criteria[`worker|${fromProvider}/${finalist}`]!),
        })
        if (probe === "error") return Response.json({ error: "mock adequacy script error", usage: { input_tokens: 12, output_tokens: 6 } }, { status: 400 })
        if (probe === "alias") assert.equal(state.selectedCandidate.sharedCatalog, "unknown")
        choice = probe === "alias" ? "unknown" : "adequate"
      }
      assert(Object.hasOwn(body.questions[question]!.criteria, choice))
      return Response.json({ answers: { [question]: { type: "choice", choice, confidence, probabilities: { [choice]: 1 } } }, usage: { input_tokens: 12, output_tokens: 6 } })
    }
    assert.equal(target, "/model/v1/chat/completions")
    const body = await request.json() as ContractRequest
    assert.equal(body.model, "root")
    toolNames.push(body.tools?.map(tool => tool.function?.name) ?? [])
    if (!body.tools?.length) return contractResponse("root", { text: "Shared catalog QA" })
    if (probe === "schema") {
      const payload = body.messages.find(message => message.role === "tool" && JSON.stringify(message.content).includes("PUBLIC_ROLE_SCHEMAS_VERIFIED"))
      if (payload) schemaPayloads.push(payload.content)
      if (usedTool) return contractResponse("root", { text: "Inspect the public schemas receipt." })
      usedTool = true
      return contractResponse("root", { code: schemaProbe })
    }
    if (usedTool) return contractResponse("root", { text: "Inspect the native candidate payload receipt." })
    const assignment = { action: "create", prompt: "Choose an eligible worker from native evidence", topology: "direct", scope: "fixture scope", acceptance: "fixture acceptance", view: "brief" }
    if (body.tools?.some(tool => tool.function?.name === "momo_task")) {
      usedTool = true
      return contractResponse("root", { tool: { name: "momo_task", arguments: assignment } })
    }
    assert(body.tools?.some(tool => tool.function?.name === "execute"), "Native execute tool not exposed")
    usedTool = true
    return contractResponse("root", { code: `return JSON.parse(await tools.momo_task(${JSON.stringify(assignment)}))` })
  } catch (error) {
    errors.push(String(error))
    return Response.json({ error: String(error) }, { status: 500 })
  }
} })

type ModelFacts = { providerID: string; id: string; inputPricePerMillion?: number; referencePrice?: { inputPerMillion: number }; sharedCatalog?: { revision: string; benchmarkRuns: unknown } }
type Catalog = { models: ModelFacts[]; sharedCatalog?: { revision: string; checkedAt: number; stale: boolean } }
const recorded: { stage: Mode; snapshot?: Catalog["sharedCatalog"]; exact?: ModelFacts }[] = []
try {
  if (mode === "published") {
    const caches = [join(qa.root, "public1.json"), join(qa.root, "public2.json")]
    const read = (cachePath: string) => createSharedSnapshotReader({ manifestURL, cachePath, decode: parseSharedCatalogSnapshot }).read()
    const [a, b] = await Promise.all(caches.map(read))
    assert(a && b, "Could not independently download and validate canonical published bytes")
    assert.equal(a.manifest.sha256, b.manifest.sha256)
    const bodies = await Promise.all(caches.map(async path => Buffer.from(JSON.parse(await readFile(path, "utf8")).payload, "base64")))
    assert.equal(bodies[0]!.compare(bodies[1]!), 0)
    assert.equal(sha256(bodies[0]!), a.manifest.sha256)
    const offer = a.snapshot.offers.get(`${fromProvider}/${fromRelease}`)
    assert(offer && (offer.inputUSDPerMillion !== null || offer.outputUSDPerMillion !== null),
      "Set MOMO_QA_SHARED_PROVIDER and MOMO_QA_SHARED_MODEL to an exact transport with a released reference price")
    receipt.publicBenchmarkFamilies = [...new Set([...a.snapshot.runs.values()].flat().map(run => run.sourceID))].sort()
    pair = { manifest: JSON.stringify(a.manifest), snapshot: bodies[0]!.toString("utf8") }
    receipt.publicSHA256 = a.manifest.sha256
    receipt.independentPublicReaders = 2
  } else if (producerOutput) {
    const manifest = await readFile(join(producerOutput, "manifest.json"), "utf8")
    const metadata = JSON.parse(manifest) as { path: string; sha256: string }
    assert(/^[a-f0-9]{64}$/.test(metadata.sha256) && metadata.path === `snapshots/${metadata.sha256}.json`)
    const snapshot = await readFile(join(producerOutput, metadata.path), "utf8")
    assert.equal(sha256(snapshot), metadata.sha256)
    const decoded = parseSharedCatalogSnapshot(JSON.parse(snapshot))
    receipt.prereleaseProducer = decoded.producerRevision
    receipt.prereleaseSHA256 = metadata.sha256
    pair = { manifest, snapshot }
  }
  path = JSON.parse(pair.manifest).path
  const loopback = `http://127.0.0.1:${server.port}`
  const source = resolve(process.env.MOMO_NATIVE_PLUGIN_ENTRY ?? "dist/index.js")
  type QAHarness = Awaited<ReturnType<typeof harness>>
  async function installFixture(qa: QAHarness) {
    await writeFile(join(qa.plugin, "package.json"), JSON.stringify({ name: "native-shared-snapshot-qa", type: "module", exports: { ".": "./index.js" } }))
    await writeFile(join(qa.plugin, "index.js"), `import momo from ${JSON.stringify(source)};
export default{id:'oh-my-openagent',async setup(ctx){
const allowed=${JSON.stringify(loopback)}, prefix=${JSON.stringify(prefix)}, exact=${JSON.stringify(fromRelease)}, bootstrap=${JSON.stringify(bootstrapModel)}, provider=${JSON.stringify(fromProvider)};
const get=globalThis.fetch;
globalThis.fetch=Object.assign((input,init)=>{const url=typeof input==='string'?input:input instanceof URL?input.href:input.url;
if(url.startsWith(prefix))return ${mode === "published" ? "get(input,init)" : "get(allowed+'/catalog/'+url.slice(prefix.length),init)"};
if(new URL(url).hostname==='127.0.0.1')return get(input,init);
throw Error('QA blocked non-loopback fetch '+new URL(url).origin);
},{preconnect:get.preconnect});
const add=(editor,id,pkg,baseURL,rows)=>editor.add({
info:{id,name:id,activation:'enabled',package:pkg,settings:{baseURL,apiKey:'isolated-fixture-only'}},
models:rows.map(([modelID,cost,settings,alias])=>({id:alias??modelID,modelID,providerID:id,name:modelID,settings,enabled:true,status:'active',
capabilities:{tools:true,input:['text'],output:['text']},variants:[],time:{released:0},
cost:cost?[{input:cost,output:cost+1,cache:{read:0,write:0}}]:[],limit:{context:32000,output:4096}}))});
await ctx.provider.transform(editor=>{
for(const row of editor.list())editor.remove(row.provider.id);
add(editor,'qa-root','@opencode/ai/providers/openai-compatible',allowed+'/model/v1',[['root',1],['not-on-live-endpoint']]);
add(editor,'qa-manager','@opencode/ai/providers/openai-compatible',allowed+'/manager/v1',[]);
const rows=[[exact,0.5],[exact.toUpperCase()],[exact,undefined,{baseURL:allowed+'/proxy/v1'},'same-id-custom-proxy'],['outside-pool'],...${JSON.stringify(expanded ? filler : [])}.map(id=>[id])];
if(provider==='openai')add(editor,'openai','aisdk:@ai-sdk/openai','https://api.openai.com/v1',[...rows,[bootstrap]]);
else{
add(editor,'anthropic','aisdk:@ai-sdk/anthropic','https://api.anthropic.com/v1',rows);
add(editor,'openai','aisdk:@ai-sdk/openai','https://api.openai.com/v1',[[bootstrap]]);
}
});
await ctx.provider.reload();return momo.setup(ctx);}};`)
    await writeFile(join(qa.env.OPENCODE_CONFIG_DIR!, "service.json"), JSON.stringify({ password: "local-qa" }))
    await writeFile(join(qa.env.OPENCODE_CONFIG_DIR!, "opencode.json"), JSON.stringify({ plugins: [`file:${qa.plugin}`], model: "qa-root/root", agent: "momo-orchestrator" }))
    await writeFile(join(qa.project, ".omo/omo.jsonc"), JSON.stringify({ "[opencode]": { catalog: { auto_research: true }, manager: {
      jev: { provider_id: "qa-manager", base_url: `${loopback}/manager/v1`, model: "manager", max_attempts: 1 },
    } } }))
    await writeFile(join(qa.env.HOME!, ".omo/model-pool.json"), JSON.stringify({ version: 1, allowed:
      [...[fromRelease, fromRelease.toUpperCase(), "same-id-custom-proxy", ...(expanded ? filler : [])].map(modelID => ({ providerID: fromProvider, modelID })),
        { providerID: "openai", modelID: bootstrapModel }], updatedAt: asOf }))
  }
  const cacheFor = (qa: QAHarness) => join(qa.env.HOME!, ".omo/native/shared-catalog-v1.json")
  const cachePath = cacheFor(qa)
  await installFixture(qa)
  let client = await qa.start()
  receipt.version = (await client.server.info()).version
  async function capture(surface = client, directory = qa.project) {
    const read = async () => (await surface.rpc.call({ rpcID: "momo.native", method: "catalogSnapshot", input: {}, location: { directory } }) as { output: { snapshot: Catalog } }).output.snapshot
    const data = await until(read, result => result.models.length >= 4, "live model catalog")
    const exact = data.models.find(row => row.id === fromRelease)
    assert(exact)
    assert.equal(exact.inputPricePerMillion, 0.5, "Reference never replaces native endpoint rate")
    const proxy = data.models.find(row => row.id === "same-id-custom-proxy")
    assert(proxy && proxy.referencePrice === undefined)
    const wrongCase = data.models.find(row => row.id === fromRelease.toUpperCase())
    assert(wrongCase && wrongCase.sharedCatalog === undefined)
    assert(!data.models.some(row => row.id === "not-on-live-endpoint"), "Authoritative live discovery must hide unlisted registered endpoints")
    recorded.push({ stage, snapshot: data.sharedCatalog, exact })
    return data
  }
  const initial = await capture()
  assert(initial.sharedCatalog)
  async function drive() {
    const previousRequests = requests.length
    usedTool = false
    const session = await client.session.create({ location: { directory: qa.project }, agent: "momo-orchestrator", model: { providerID: "qa-root", id: "root" } })
    await client.session.prompt({ sessionID: session.id, text: "Choose an eligible worker in the local test fixture." })
    if (probe === "schema") {
      await client.session.wait({ sessionID: session.id })
      assert.equal(requests.length, previousRequests, "Schema discovery must not route")
      assert(schemaPayloads.length > 0, JSON.stringify(await client.session.context({ sessionID: session.id })))
      return {}
    }
    try { await until(async () => requests.length, count => count > previousRequests, "one on-demand native routing request", 15_000) }
    catch (error) {
      receipt.toolContext = await client.session.context({ sessionID: session.id })
      receipt.taskDiagnostic = await client.rpc.call({ rpcID: "momo.native", method: "tasks", input: { rootSessionID: session.id }, location: { directory: qa.project } })
      throw error
    }
    await client.session.wait({ sessionID: session.id })
    const trace = requests.slice(previousRequests)
    const stages = trace.flatMap(row => Object.keys(row.questions))
    assert.deepEqual(stages, expanded ? ["role", "candidate", "modelAdequacy"] : ["candidate", "modelAdequacy"])
    const tasks = (await client.rpc.call({ rpcID: "momo.native", method: "tasks", input: { rootSessionID: session.id }, location: { directory: qa.project } }) as { output: { tasks: { state: string; error: string }[] } }).output.tasks
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0]!.state, "awaiting_selection")
    assert.match(tasks[0]!.error, probe === "alias" ? /adequacy is unknown/ : probe === "error" ? /400/ : /confidence/)
    routes.push({ menu: expanded ? "large" : "small", scenario: probe, stages, error: tasks[0]!.error })
    const criteria = trace.at(-2)!.questions.candidate!.criteria
    assert(!Object.keys(criteria).some(key => key.includes("outside-pool") || key.includes("qa-root") || key.startsWith("catalog-researcher|")))
    return criteria
  }
  if (mode === "fixture") { probe = "schema"; await drive(); probe = "exact" }
  const criteria = await drive()
  const exact = JSON.parse(criteria[`worker|${fromProvider}/${fromRelease}`]!)
  assert.equal(exact.pricesPerMillion.input, 0.5)
  assert.equal(exact.referencePrice.kind, "shared-catalog-reference")
  if (mode === "fixture") {
    assert.deepEqual(exact.sharedCatalog.benchmarkRuns.map((run: { applicability: string; sourceID: string }) =>
      [run.sourceID, run.applicability]), [["livebench", "unverified-runtime-configuration"], ["arena", "unverified-runtime-configuration"]])
  } else {
    if (exact.sharedCatalog.benchmarkRuns !== "unknown") {
      assert(exact.sharedCatalog.benchmarkRuns.every((run: { applicability: string }) => run.applicability === "unverified-runtime-configuration"))
      receipt.exactObservationFamilies = [...new Set(exact.sharedCatalog.benchmarkRuns.map((run: { sourceID: string }) => run.sourceID))]
    }
  }
  const unknown = JSON.parse(criteria[`worker|${fromProvider}/${fromRelease.toUpperCase()}`]!)
  assert.equal(unknown.sharedCatalog, "unknown")
  if (mode === "fixture") { probe = "alias"; await drive(); probe = "error"; await drive(); probe = "exact" }
  await qa.stop()
  if (mode === "published") {
    assert.equal(initial.sharedCatalog.revision, receipt.publicSHA256)
    const consumed = async (path: string) => Buffer.from(JSON.parse(await readFile(path, "utf8")).payload, "base64")
    const first = await consumed(cachePath)
    assert.equal(sha256(first), receipt.publicSHA256)
    const secondEvidence = join(evidence, "second-native-client")
    const second = await harness(binary, secondEvidence, { skipLiveDatabase: true })
    try {
      await installFixture(second)
      const surface = await second.start()
      assert.equal((await capture(surface, second.project)).sharedCatalog?.revision, receipt.publicSHA256)
      assert.equal(first.compare(await consumed(cacheFor(second))), 0, "Independent native homes must cache identical released bytes")
      receipt.independentNativePublicClients = 2
    } finally {
      receipt.secondCleanup = await second.cleanup()
    }
  } else if (mode === "fixture") {
    async function expired() {
      const disk = JSON.parse(await readFile(cachePath, "utf8"))
      disk.checkedAt = Date.now() - 86_420_000
      await writeFile(cachePath, JSON.stringify(disk))
    }
    await expired()
    stage = "same"; client = await qa.start()
    assert.equal((await capture()).sharedCatalog?.stale, false)
    assert.deepEqual(urlLog.filter(row => row.stage === "same"), [{ stage: "same", path: "/catalog/manifest.json", etag: '"fixture"' }])
    await qa.stop()
    await expired()
    const valid = pair
    const corrupt = JSON.parse(pair.manifest)
    corrupt.asOf = new Date(Date.now() + 1000).toISOString()
    corrupt.sha256 = "f".repeat(64)
    path = corrupt.path = `snapshots/${corrupt.sha256}.json`
    pair = { ...pair, manifest: JSON.stringify(corrupt) }
    stage = "corrupt"; client = await qa.start()
    assert.equal((await capture()).sharedCatalog?.revision, initial.sharedCatalog.revision)
    assert.equal(urlLog.filter(row => row.stage === "corrupt").length, 2)
    await qa.stop()
    pair = valid
    stage = "offline"; client = await qa.start()
    assert.equal((await capture()).sharedCatalog?.revision, initial.sharedCatalog.revision)
    await qa.stop()
    const next = parseSharedCatalogSnapshot(JSON.parse(valid.snapshot))
    const previous = next.offers.get(`${fromProvider}/${fromRelease}`)
    assert(previous)
    const updated = JSON.parse(valid.snapshot)
    updated.asOf = new Date().toISOString()
    for (const source of updated.sources) source.collectedAt = updated.asOf
    updated.offers[0].inputUSDPerMillion = (previous.inputUSDPerMillion ?? 0) + 1
    const updatedBytes = JSON.stringify(updated)
    const updatedSHA = sha256(updatedBytes)
    path = `snapshots/${updatedSHA}.json`
    pair = { manifest: JSON.stringify({ schemaVersion: 1, asOf: updated.asOf, sha256: updatedSHA, bytes: Buffer.byteLength(updatedBytes), path }), snapshot: updatedBytes }
    stage = "changed"; client = await qa.start()
    assert.equal((await capture()).sharedCatalog?.revision, updatedSHA, "Valid replacement must be installed")
    assert.equal(urlLog.filter(row => row.stage === "changed").length, 2)
    await qa.stop()
    stage = "offline"; client = await qa.start()
    assert.equal((await capture()).sharedCatalog?.revision, updatedSHA, "Restart must use the persisted replacement")
    await qa.stop()
    await writeFile(cachePath, "corrupt-on-disk")
    client = await qa.start()
    assert.equal((await capture()).sharedCatalog, undefined, "Cold offline boot must keep local models and drop corrupt enrichment")
    const offlineCriteria = await drive()
    const offlineKnown = JSON.parse(offlineCriteria[`worker|openai/${bootstrapModel}`]!)
    assert.equal(offlineKnown.knowledge.known, true)
    assert.equal(offlineKnown.referencePrice, undefined)
    assert.equal(JSON.parse(offlineCriteria[`worker|${fromProvider}/${fromRelease.toUpperCase()}`]!).knowledge, "unknown")
    receipt.exactOfflineBootstrap = true
    await qa.stop()
    pair = { manifest: JSON.stringify({ schemaVersion: 1, asOf: updated.asOf, sha256: updatedSHA, bytes: Buffer.byteLength(updatedBytes), path }), snapshot: updatedBytes }
    stage = "cold"; expanded = true
    await installFixture(qa)
    client = await qa.start()
    assert((await capture()).sharedCatalog)
    await drive()
    probe = "alias"; await drive()
    probe = "error"; await drive()
  } else assert.equal(initial.sharedCatalog.revision, receipt.prereleaseSHA256)
  assert.equal(errors.length, 0, "Fixture received unexpected requests")
  receipt.status = "passed"
} finally {
  server.stop(true)
  try { receipt.cleanup = await qa.cleanup() } catch (error) { receipt.status = "failed"; receipt.cleanupError = String(error) }
  receipt.snapshots = recorded
  receipt.catalogRequests = urlLog
  receipt.loopbackPaths = origins
  receipt.routingCounts = requests.length
  receipt.routes = routes
  receipt.fixtureErrors = errors
  receipt.toolNames = toolNames
  await writeFile(join(evidence, "receipt.json"), JSON.stringify(receipt, null, 2))
  await writeFile(join(evidence, "synthetic-routing-payloads.json"), JSON.stringify(requests, null, 2))
  await writeFile(join(evidence, "public-help-schema-messages.json"), JSON.stringify(schemaPayloads, null, 2))
}
assert.equal(receipt.status, "passed")
console.log(`Native shared snapshot QA passed (${mode}): ${evidence}/receipt.json`)

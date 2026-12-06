#!/usr/bin/env bun
// MODIFIED: Decisions account, transport, state and failure QA against actual OpenCode 2.4.x.
import assert from "node:assert/strict"
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { OpenCode } from "../../packages/omo-opencode/node_modules/@opencode/client/dist/promise/index.js"
import { routingStatus } from "../../packages/omo-opencode/src/native-runtime/routing-profile-rpc"
import { harness, until } from "./momo-native-job-classification-harness"
import { assertLoopbackOnly, fixture, integrationID, leakCheck, mockDecisions, scanNativeArtifacts, secret } from "./momo-native-decisions-fixture"
import { assertSafeRefusal, ownedPort } from "./momo-native-decisions-tui"

// Historical driver: keep the old scenario for reference, never run it as current acceptance.
if (import.meta.main) throw new Error("Retired Decisions profile QA; run momo-free-jev-setup.ts and momo-native-named-profile-qa.ts instead")
assertLoopbackOnly()
const binary = process.env.MOMO_NATIVE_OPENCODE_BIN
const bundle = process.env.MOMO_NATIVE_BUNDLE_DIR
assert(binary && bundle)
const binaryFile = await open(binary)
try {
  const signature = Buffer.alloc(4)
  await binaryFile.read(signature, 0, signature.length, 0)
  assert(signature.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])), "Use the actual Linux executable, never a login wrapper")
} finally { await binaryFile.close() }
const evidence = resolve(process.env.MOMO_NATIVE_EVIDENCE_DIR ?? ".omo/evidence/20261127-decisions-account")
const scratch = await mkdtemp("/tmp/opencode/decisions-account-")
const qa = await harness(binary, scratch, { allowConcurrentMessageWrites: true })
const tui = process.argv.includes("--tui")
const probe = process.argv.includes("--probe")
const stateOnly = process.argv.includes("--state-only")
const transportOnly = process.argv.includes("--transport-only")
assert(!tui || !stateOnly, "TUI requires live Decisions transport assertions")
if (transportOnly) qa.env.MOMO_QA_TRANSPORT_ONLY = "1"
const report: Record<string, unknown> = { status: "failed", liveProviderCalls: false, serve: "serve --service" }
const stages: string[] = []
report.stages = stages
const a = secret(), b = secret(), legacy = secret(), oauth = secret(), refresh = secret()
const inspect = leakCheck([a, b, legacy, oauth, refresh])
const expected = new Map([
  ["QA_FIRST", { key: a, label: "QA First" }],
  ["QA_SECOND", { key: b, label: "QA Second" }],
  ["QA_RESTART", { key: a, label: "QA First" }],
  ["QA_REJECT", { key: a, label: "QA First", reject: true }],
  ["QA_SURVIVOR", { key: b, label: "QA Second" }],
])
const mock = mockDecisions(expected)
type Client = Awaited<ReturnType<typeof qa.start>>
let client: Client
const location = { directory: qa.project }
async function rpc(method: string, input: Parameters<Client["rpc"]["call"]>[0]["input"] = {}, rpcID = "momo.routing") {
  const { output } = await client.rpc.call({ rpcID, method, input, location })
  inspect(`RPC ${rpcID}/${method} request`, input)
  inspect(`RPC ${rpcID}/${method} response`, output)
  return output
}
const snapshot = async () => routingStatus.parse(await rpc("snapshot"))
const native = async (id: string) => {
  const { data } = await client.integration.get({ integrationID: id, location })
  inspect(`integration ${id}`, data)
  return data
}
const active = async (id: string) => (await rpc("active", { integrationID: id }, "qa.decisions")) as { connection: { id: string; method: string } | null }
const inventory = async () => ({
  providers: (await client.provider.list({ location })).data.map(row => row.id).sort(),
  models: (await client.model.list({ location })).data.map(row => `${row.providerID}/${row.id}`).sort(),
})
const checkpoint = async (name: string, activeOAuth: Awaited<ReturnType<typeof active>>, baseline: unknown) => {
  assert.deepEqual(await inventory(), baseline)
  assert.deepEqual(await active("openai"), activeOAuth)
  stages.push(name)
}
async function createProfile(profileID: string, credentialID?: string) {
  const { revision } = await snapshot()
  await rpc("profileCreate", { revision, profileID, label: profileID })
  const profile = {
    decision: { kind: "openai-decisions", source: "native", ...(credentialID && { credentialID }) },
    pool: { mode: "allowlist", models: [{ providerID: "contract", id: "worker" }] },
    advisors: [], research: { kind: "off" },
  }
  await rpc("save", { revision: (await snapshot()).revision, profileID, profile, activate: true })
  assert.deepEqual((await snapshot()).profiles[profileID], profile)
}
async function activate(profileID: string) {
  await rpc("profileActivate", { revision: (await snapshot()).revision, profileID })
  assert.equal((await snapshot()).active, profileID)
}
async function route(marker: string, state: "succeeded" | "awaiting_selection", reason?: RegExp) {
  const before = mock.counts.worker
  const root = await client.session.create({ location, agent: "momo-orchestrator", model: { providerID: "contract", id: "root" } })
  if (transportOnly) {
    await rpc("createTask", { sessionID: root.id, prompt: "QA_" + marker }, "qa.decisions")
    const { lastDecision } = await snapshot()
    assert(lastDecision)
    if (state === "succeeded") {
      assert.equal(lastDecision.selected?.by, "openai-decisions")
      assert.equal(lastDecision.selected.role, "worker")
      assert.deepEqual(lastDecision.selected.model, { providerID: "contract", id: "worker" })
    } else {
      assert(reason?.test(lastDecision.reason ?? ""), `Unexpected ${marker} denial reason`)
      assert.equal(lastDecision.status, "awaiting_selection")
      assert.equal(lastDecision.selected, undefined)
    }
    return
  }
  await client.session.prompt({ sessionID: root.id, text: "DECISIONS_QA_ROUTE_" + marker, resume: true })
  void client.session.wait({ sessionID: root.id }).catch(() => undefined)
  const proof = await until(async () => {
    const tasks = await rpc("tasks", { rootSessionID: root.id }, "momo.native") as { tasks: { state: string; role?: string; model?: { id: string; providerID: string } }[] }
    const task = tasks.tasks.find(task => task.state === state)
    if (!task || reason && !reason.test((await snapshot()).lastDecision?.reason ?? "")) return undefined
    return task
  }, Boolean, "routing " + marker, 10000).catch(async error => {
    const messages = await client.session.context({ sessionID: root.id })
    inspect("isolated root messages", messages)
    // Never serialize whole messages into evidence.
    const serialized = JSON.stringify(messages)
    const events: unknown[] = []
    try {
      for await (const event of client.session.log({ sessionID: root.id, follow: false }, { signal: AbortSignal.timeout(1500) })) {
        inspect("isolated root event log", event)
        const record = JSON.stringify(event)
        events.push({ type: event.type, executionError: record.includes("session.execution.failed") ? record.slice(0, 1200) : undefined })
      }
    } catch (error) { inspect("event stream diagnostic", String(error)) }
    report.routeDiagnostic = {
      marker, matchedErrors: [...serialized.matchAll(/"(?:error|message)"\s*:\s*"([^"]{1,240})"/g)].map(hit => hit[1]),
      lastDecision: (await snapshot()).lastDecision,
      session: root.id,
      messageTypes: messages.map(message => message.type),
      inbox: (await client.session.inbox.list({ sessionID: root.id })).map(x => ({ type: x.type })),
      rootModel: (await client.session.get({ sessionID: root.id })).model,
      rootAgent: (await client.session.get({ sessionID: root.id })).agent,
      events,
    }
    try {
      const generated = await client.session.generate({ sessionID: root.id, prompt: "DECISIONS_QA_GENERATE_PREFLIGHT" }, { signal: AbortSignal.timeout(3000) })
      inspect("generate preflight", generated)
      report.generatePreflight = generated.text === "DECISIONS_QA_PREFLIGHT_OK" ? "mock returned expected marker" : "unexpected marker"
    } catch (failure) {
      report.generatePreflight = String(failure).replace(/sk-qa-[a-z0-9-]+/gi, "[REDACTED]")
    }
    throw error
  })
  const { lastDecision } = await snapshot()
  assert(lastDecision)
  if (state === "succeeded") {
    assert.equal(lastDecision.selected?.by, "openai-decisions")
    assert.equal(proof?.role, "worker")
    assert.deepEqual(proof?.model, { providerID: "contract", id: "worker" })
    assert.equal(mock.counts.worker, before + 1)
  } else {
    assert(reason?.test(lastDecision.reason ?? ""), `Unexpected ${marker} denial reason`)
    assert.equal(lastDecision.status, "awaiting_selection")
    assert.equal(lastDecision.selected, undefined)
    assert.equal(mock.counts.worker, before)
  }
}

try {
  report.bundleSHA256 = Object.fromEntries(await Promise.all((tui ? ["index.js", "tui.js"] : ["index.js"]).map(async name =>
    [name, new Bun.CryptoHasher("sha256").update(await readFile(join(bundle, name))).digest("hex")])))
  await writeFile(join(qa.plugin, "package.json"), JSON.stringify({ name: "momo-decisions-account-qa", type: "module", exports: { ".": "./index.js", "./tui": "./tui.js" } }))
  await writeFile(join(qa.plugin, "index.js"), fixture(join(bundle, "index.js"), mock.url))
  await writeFile(join(qa.plugin, "tui.js"), `export {default} from ${JSON.stringify(join(bundle, "tui.js"))}`)
  await writeFile(join(qa.env.OPENCODE_CONFIG_DIR!, "service.json"), JSON.stringify({ password: "local-qa" }))
  await writeFile(join(qa.env.OPENCODE_CONFIG_DIR!, "opencode.json"), JSON.stringify({ plugins: [`file:${qa.plugin}`], model: "contract/root" }))
  await writeFile(join(qa.project, ".omo/omo.jsonc"), JSON.stringify({ "[opencode]": { catalog: { auto_research: false }, manager: { jev: { provider_id: "qa-missing-jev", base_url: mock.url + "/jev/v1", model: "unavailable", max_attempts: 1 } } } }))
  client = await qa.start()
  report.version = (await client.server.info()).version
  assert.match(String(report.version), /^2\.4\./)
  const openai = await native("openai")
  const method = openai.methods.find(method => method.type === "oauth")
  assert(method && method.type === "oauth", "Missing built-in OpenAI OAuth method")
  const oauthCreated = await client.credential.create({ integrationID: "openai", label: "QA active OAuth", activate: true, value: { type: "oauth", methodID: method.id, access: oauth, refresh, expires: 4102444800000 } })
  const activeOAuth = await active("openai")
  assert.equal(activeOAuth.connection?.method, "oauth")
  assert.equal(activeOAuth.connection.id, oauthCreated.id)
  report.activeOpenAIOAuth = activeOAuth
  const baseline = await inventory()
  assert(baseline.providers.includes("openai"))
  const before = (await client.integration.list({ location })).data.map(row => row.id)
  assert(!before.includes(integrationID))
  await qa.stop()
  qa.env.MOMO_QA_ENABLE_DECISIONS = "1"
  client = await qa.start()
  await checkpoint("real built-in OpenAI active OAuth seeded; provider/model IDs equal pre-momo native inventory", activeOAuth, baseline)
  report.inventory = await inventory()
  if (probe) {
    const { data } = await client.integration.list({ location })
    inspect("integration list", data)
    report.integrations = data.map(({ id, methods }) => ({ id, methods }))
    report.status = "fixture-only"
  } else {
    const integration = await native(integrationID)
    assert.equal(integration.id, integrationID)
    assert.deepEqual(integration.methods.map(method => method.type), ["key"])
    assert.deepEqual(integration.connections, [])
    assert.deepEqual((await client.integration.list({ location })).data.map(row => row.id).sort(), [...before, integrationID].sort())
    const accounts = async () => (await rpc("decisionsAccounts")) as { accounts: { id: string; label: string }[] }
    const connectStatuses: number[] = []
    const port = await ownedPort(qa)
    const connectClient = OpenCode.make({
      baseUrl: `http://127.0.0.1:${port}`,
      headers: { authorization: "Basic " + Buffer.from("opencode:local-qa").toString("base64") },
      fetch: Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const response = await fetch(input, init)
        assert.equal(new URL(response.url).pathname, `/api/integration/${integrationID}/connect/key`)
        assert.equal(response.status, 204)
        assert.equal((await response.clone().arrayBuffer()).byteLength, 0)
        connectStatuses.push(response.status)
        return response
      }, { preconnect: fetch.preconnect }),
    })
    for (const [key, label] of [[a, "QA First"], [b, "QA Second"]] as const) {
      assert.equal(await connectClient.integration.connect.key({ integrationID, key, label, location }), undefined)
      report.nativeConnectStatuses = connectStatuses
      assert((await native(integrationID)).connections.some(item => item.type === "credential" && item.method === "key" && item.label === label))
      await checkpoint(`native connect.key ${label} returned void; OpenAI OAuth and inventory unchanged`, activeOAuth, baseline)
    }
    const ids = (await accounts()).accounts
    const idA = ids.find(row => row.label === "QA First")?.id
    const idB = ids.find(row => row.label === "QA Second")?.id
    assert(ids.length === 2 && idA && idB && idA !== idB)
    report.accounts = ids
    await createProfile("qa-first", idA)
    await createProfile("qa-second", idB)
    await checkpoint("saved two profiles with distinct explicit native credential IDs", activeOAuth, baseline)
    await activate("qa-first")
    const beforeRestart = await snapshot()
    await qa.stop()
    qa.env.MOMO_OPENAI_API_KEY = legacy
    client = await qa.start()
    const restored = await snapshot()
    assert.deepEqual(restored.profiles, beforeRestart.profiles)
    assert.equal(restored.active, "qa-first")
    assert.deepEqual((await accounts()).accounts, ids)
    await checkpoint("restart retained active pointer, both profile bindings and account IDs with legacy env present", activeOAuth, baseline)
    if (!stateOnly) {
      await route("FIRST", "succeeded")
      await checkpoint(`first profile sent exact first bearer to fixed Decisions endpoint (${transportOnly ? "selected worker" : "ran worker"})`, activeOAuth, baseline)
      await activate("qa-second")
      await route("SECOND", "succeeded")
      await checkpoint(`second profile sent exact second bearer (${transportOnly ? "selected worker" : "ran worker"})`, activeOAuth, baseline)
      await activate("qa-first")
      await qa.stop(); client = await qa.start()
      await route("RESTART", "succeeded")
      await checkpoint("restart retained active pointer, profiles, IDs and route with first bearer despite legacy env", activeOAuth, baseline)
      await route("REJECT", "awaiting_selection", /HTTP 401/i)
      await checkpoint("mock 401 echoed sent value only upstream; routing declined with generic HTTP reason", activeOAuth, baseline)
    }
    const sent = mock.attempts.length
    await createProfile("qa-unbound")
    assert.match((await snapshot()).openAIDecisions?.reason ?? "", /select.*key account/i)
    if (!stateOnly) await route("UNBOUND", "awaiting_selection", /select.*key account/i)
    assert.equal(mock.attempts.length, sent)
    await checkpoint(`explicit native policy without binding unavailable despite both saved keys and legacy env (${stateOnly ? "snapshot only" : "snapshot and task"})`, activeOAuth, baseline)
    await activate("qa-first")
    await client.credential.remove({ credentialID: idA })
    assert.deepEqual((await accounts()).accounts, [{ id: idB, label: "QA Second" }])
    assert.match((await snapshot()).openAIDecisions?.reason ?? "", /selected.*unavailable/i)
    if (!stateOnly) await route("REMOVED", "awaiting_selection", /selected.*unavailable/i)
    assert.equal(mock.attempts.length, sent)
    await qa.stop(); client = await qa.start()
    assert.equal((await snapshot()).active, "qa-first")
    assert.deepEqual((await snapshot()).profiles["qa-first"]?.decision, { kind: "openai-decisions", source: "native", credentialID: idA })
    assert.match((await snapshot()).openAIDecisions?.reason ?? "", /selected.*unavailable/i)
    if (!stateOnly) await route("REMOVED_RESTART", "awaiting_selection", /selected.*unavailable/i)
    assert.equal(mock.attempts.length, sent)
    await checkpoint(`removed binding unavailable before and after restart (${stateOnly ? "snapshot only" : "snapshot and task with no account, env, OAuth or Jev fallback"})`, activeOAuth, baseline)
    await activate("qa-second")
    assert.equal((await snapshot()).openAIDecisions?.available, true)
    if (!stateOnly) await route("SURVIVOR", "succeeded")
    await checkpoint(`other profile survived credential deletion (${stateOnly ? "snapshot only" : "still sent only second bearer"})`, activeOAuth, baseline)
    const expectedAttempts = stateOnly ? [] : ["FIRST", "SECOND", "RESTART", "REJECT", "SURVIVOR"].map(name => "QA_" + name)
    assert.deepEqual(mock.attempts.map(row => row.prompt), expectedAttempts)
    assert(mock.attempts.every(row => row.headerMatched))
    assert.equal(mock.counts.jev, 0)
    assert.equal(mock.counts.unexpected, 0)
    const ledger = await rpc("exportDecisions", {}, "momo.native") as { lines: string[] }
    if (!stateOnly) assert(ledger.lines.length > 0)
    report.exportedLedgerLines = ledger.lines.length
    report.status = stateOnly ? "state-only-passed" : transportOnly ? "transport-only-passed" : "passed"
    if (tui) {
      const before = await snapshot()
      await rpc("profileStartup", { revision: before.revision, showOnStartup: false })
      const expected = await snapshot()
      const connections = await accounts()
      await assertSafeRefusal(binary, qa, inspect, idB, async name => {
        assert.deepEqual(await snapshot(), expected)
        assert.deepEqual(await accounts(), connections)
        await checkpoint(name, activeOAuth, baseline)
      })
      report.status = transportOnly ? "transport-passed-tui-refusal-only" : "integration-passed-tui-refusal-only"
      report.maskedEntry = "Not offered by this app build; no bracketed paste or native connect from TUI was executed"
    }
  }
} catch (error) {
  report.status = "failed"
  report.error = error instanceof Error ? error.message.replace(/sk-qa-[a-z0-9-]+/gi, "[REDACTED]") : "Unknown failure"
  process.exitCode = 1
} finally {
  mock.server.stop(true)
  report.requests = mock.attempts
  report.counts = mock.counts
  try {
    await qa.stop()
    const files = await scanNativeArtifacts(qa.root, inspect)
    assert(files.some(file => file.includes("/log/")), "Missing native log evidence")
    if (String(report.status).includes("passed")) {
      assert(files.some(file => file.endsWith("routing-profiles.json")), "Missing profile file")
      assert(files.some(file => file.endsWith("routing-ledger.jsonl")), "Missing routing ledger")
    }
    report.scanned = files
    const log = await readFile(join(qa.env.XDG_DATA_HOME!, "opencode/log/opencode.log"), "utf8")
    if (report.error) report.runtimeErrors = log.split("\n").filter(line => /\b(?:error|warn|blocked non-fixture)\b/i.test(line) && !line.includes("http.status=200")).slice(-12)
    if (report.routeDiagnostic && typeof report.routeDiagnostic === "object" && "session" in report.routeDiagnostic) {
      const id = String(report.routeDiagnostic.session)
      report.sessionLog = log.split("\n").filter(line => line.includes(id) && !line.includes("/api/rpc/")).slice(-15)
    }
    if (String(report.status).includes("passed")) {
      assert(!/http\.url=\/api\/credential\/[^/\s]+\/activate\b/.test(log), "Unexpected native credential activation request")
    }
  } catch (error) {
    report.status = "failed"
    report.scan = error instanceof Error ? error.message : "scan failed"
    process.exitCode = 1
  }
  try {
    report.isolation = await qa.cleanup()
    const output = await readFile(join(scratch, "service.log"))
    inspect("service stdio", output)
    if (report.error) report.blockedExternalOrigins = [...output.toString().matchAll(/Decisions QA blocked non-fixture fetch: (https?:\/\/[^\s]+)/g)].map(hit => hit[1])
  } catch (error) {
    report.status = "cleanup-or-stdio-check-failed"
    report.cleanupError = error instanceof Error ? error.message.replace(/sk-qa-[a-z0-9-]+/gi, "[REDACTED]") : "Unknown cleanup error"
    process.exitCode = 1
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
  await Bun.write(join(evidence, tui ? "tui.json" : probe ? "fixture.json" : stateOnly ? "state-only.json" : transportOnly ? "transport-only.json" : "integration.json"), JSON.stringify(report, null, 2) + "\n")
}
console.log(JSON.stringify(report, null, 2))

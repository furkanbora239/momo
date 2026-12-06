// MODIFIED: isolated OpenCode 2.4.2 migration, gallery and dispatch checks.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { routingStatus } from "../../packages/omo-opencode/src/native-runtime/routing-profile-rpc"
import { ownedPort } from "./momo-native-decisions-tui"
import { harness, until } from "./momo-native-job-classification-harness"
import type { JevRequest } from "./momo-native-job-classification-fixture"
import { contractFixture, contractReply, contractResponse, type ContractRequest } from "./momo-native-tool-contract-fixture"

const binary = process.env.MOMO_NATIVE_OPENCODE_BIN!
const bundle = process.env.MOMO_NATIVE_BUNDLE_DIR!
const evidence = resolve(process.env.MOMO_NATIVE_EVIDENCE_DIR!)
const network = execFileSync("ip", ["-br", "addr"], { encoding: "utf8" }).trim()
assert.match(network, /^lo\s+\S+\s+127\.0\.0\.1\/8\s+::1\/128$/)
const qa = await harness(binary, evidence, { allowConcurrentMessageWrites: true })
const checks: string[] = [], posts: object[] = [], blocked: string[] = []
const report: Record<string, unknown> = { checks, posts, blocked, network, status: "failed" }
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex")
const endpoint = "https://opencode.ai/zen/v1/systemone"
const worker = { providerID: "contract", id: "worker" }
const legacy = { decision: { kind: "openai-decisions", source: "saved-openai", credentialID: "cred_000000000000abcdefghijklmn" },
  pool: { mode: "allowlist", models: [worker] }, advisors: [worker], research: { kind: "off" } }
const preset = { decision: { kind: "jev" }, pool: { mode: "paused", models: [] }, advisors: [], research: { kind: "off" } }
let workerCalls = 0
const mock = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  const path = new URL(req.url).pathname
  if (path === "/blocked") { blocked.push(await req.text()); return new Response(null, { status: 403 }) }
  if (path.endsWith("/models")) return Response.json({ data: ["root", "worker", "advisor"].map(id => ({ id })) })
  if (path === "/systemone") {
    const body = await req.json() as JevRequest & { model: string }
    const auth = [...req.headers.keys()].filter(k => /authorization|api-key|cookie/.test(k))
    posts.push({ target: endpoint, method: req.method, model: body.model, auth, questions: Object.keys(body.questions) })
    assert.equal(req.method, "POST"); assert.equal(body.model, "jev-1.13-free"); assert.deepEqual(auth, [])
    return Response.json(contractReply(body))
  }
  assert.equal(path, "/contract/v1/chat/completions")
  const body = await req.json() as ContractRequest
  if (body.model === "worker") { workerCalls++; return contractResponse("worker", { text: "JEV_QA_DONE" }) }
  assert.equal(body.model, "root")
  return contractResponse("root", body.tools?.some(t => t.function?.name === "execute") &&
    !body.messages.some((m: { role: string }) => m.role === "tool") && JSON.stringify(body.messages).includes("JEV_QA_TRIGGER")
    ? { code: `return JSON.parse(await tools.momo_task({action:"create",prompt:"JEV_QA: implement a synthetic addition function",view:"brief"}))` }
    : { text: "JEV_QA_ROOT" })
} })
const base = `http://127.0.0.1:${mock.port}`
const tmux = (...args: string[]) => execFileSync("tmux", ["-f", "/dev/null", "-S", join(qa.root, "t.sock"), ...args], { encoding: "utf8", env: qa.env })
const frame = () => tmux("capture-pane", "-t", "qa:0", "-p")
const send = (...keys: string[]) => tmux("send-keys", "-t", "qa:0", ...keys)
const see = (re: RegExp) => until(async () => frame(), v => re.test(v), re.source, 12000)
const slash = async (name: string, re: RegExp) => {
  send("-l", "/" + name); await see(new RegExp("/" + name)); send("Enter"); await Bun.sleep(450)
  if (!re.test(frame())) send("Enter")
  await see(re)
}
let terminal = false
let relay: ReturnType<typeof Bun.serve> | undefined
const tuiWrites: { path: string; method: string }[] = []
try {
  report.hashes = Object.fromEntries(await Promise.all(["index.js", "tui.js"].map(async name => [name, hash(await readFile(join(bundle, name)))])))
  const plugin = contractFixture(join(bundle, "index.js"), base)
    .replaceAll("aisdk:@ai-sdk/openai-compatible", "@opencode/ai/providers/openai-compatible")
    .replace("modelID:id,providerID:", 'modelID:id,type:"chat",providerID:')
    .replace(",apiKey:'isolated-only'", "")
    .replace("editor.add({info:", `editor.add({info:{id:"opencode",name:"QA manager",activation:"enabled",package:"aisdk:@ai-sdk/openai-compatible",settings:{baseURL:${JSON.stringify(base + "/manager/v1")}}},models:[]});editor.add({info:`)
    .replace("return momo.setup(ctx)", `const upstream=globalThis.fetch;globalThis.fetch=Object.assign((i,opt)=>{
      const u=new URL(typeof i==='string'?i:i instanceof URL?i.href:i.url);
      if(u.href===${JSON.stringify(endpoint)})return upstream(${JSON.stringify(base + "/systemone")},opt);
      if(u.hostname==='127.0.0.1'||u.href==='https://models.dev/api.json')return upstream(i,opt);
      return upstream(${JSON.stringify(base + "/blocked")},{method:'POST',body:u.hostname});
    },{preconnect:upstream.preconnect});return momo.setup(ctx)`)
  await writeFile(join(qa.plugin, "package.json"), JSON.stringify({ name: "qa-free-jev", type: "module", exports: { ".": "./index.js", "./tui": "./tui.js" } }))
  await writeFile(join(qa.plugin, "index.js"), plugin)
  await writeFile(join(qa.plugin, "tui.js"), `export {default} from ${JSON.stringify(join(bundle, "tui.js"))}`)
  await writeFile(join(qa.env.OPENCODE_CONFIG_DIR!, "opencode.json"), JSON.stringify({ plugins: [`file:${qa.plugin}`], model: "contract/root" }))
  await writeFile(join(qa.env.OPENCODE_CONFIG_DIR!, "service.json"), '{"password":"local-qa"}')
  const config = (custom: boolean) => writeFile(join(qa.project, ".omo/omo.jsonc"), JSON.stringify({ "[opencode]": { catalog: { auto_research: false },
    ...(custom ? { manager: { jev: { authentication: "provider", provider_id: "contract", base_url: base, model: "jev-1.13-free" } } } : {}) } }))
  const dir = join(qa.env.HOME!, ".omo/native/projects", hash(qa.project).slice(0, 24))
  await mkdir(dir, { recursive: true })
  const seed = JSON.stringify({ version: 1, revision: "fixture", active: "old", profiles: { old: legacy }, labels: { old: "Legacy QA" }, showOnStartup: true })
  const file = join(dir, "routing-profiles.json"); await writeFile(file, seed)
  await config(true)
  let client = await qa.start()
  const location = { directory: qa.project }
  const rpc = async (method: string, input: Parameters<typeof client.rpc.call>[0]["input"] = {}) => (await client.rpc.call({ location, rpcID: "momo.routing", method, input })).output
  const snapshot = async () => routingStatus.parse(await rpc("snapshot"))
  const accounts = async () => (await client.integration.get({ location, integrationID: "openai" })).data.connections
  assert.deepEqual(await accounts(), [])
  let s = await snapshot()
  assert.equal(s.jev.free, false); assert.deepEqual(s.profiles.old, { ...legacy, decision: { kind: "manual" } })
  await assert.rejects(rpc("profileCreate", { revision: s.revision, profileID: "denied", label: "Denied", preset: "jev" }))
  assert.equal(await readFile(file, "utf8"), seed)
  checks.push("Custom credentialed endpoint: manual projection, free preset rejected; seed unchanged")
  await qa.stop(); await config(false); client = await qa.start()
  report.version = (await client.server.info()).version; assert(["2.4.2", "2.4.5"].includes(String(report.version)), `Unsupported fixture version: ${report.version}`)
  s = await snapshot(); const projected = { ...legacy, decision: { kind: "jev" } }
  assert.equal(s.jev.free, true); assert.deepEqual(s.profiles.old, projected); assert.equal(await readFile(file, "utf8"), seed)
  await assert.rejects(rpc("save", { revision: s.revision, profileID: "old", profile: legacy }))
  assert.equal((await snapshot()).revision, s.revision)
  await rpc("profileCreate", { revision: s.revision, profileID: "copy", label: "Copy", copyFrom: "old" })
  s = await snapshot(); assert.deepEqual(s.profiles.copy, projected); assert.equal(s.active, "old")
  await rpc("profileActivate", { revision: s.revision, profileID: "copy" })
  s = await snapshot(); assert.equal(s.active, "copy"); assert.deepEqual(s.profiles.copy, projected)
  checks.push("Official free: read-only projection; old save rejected without revision change; copy and activate preserve pool/advisors/research")
  const port = await ownedPort(qa)
  relay = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(request) {
    const {pathname, search} = new URL(request.url)
    if (!["GET","HEAD","OPTIONS"].includes(request.method)) tuiWrites.push({path: pathname, method: request.method})
    const incoming = new Request(`http://127.0.0.1:${port}${pathname}${search}`, request)
    incoming.headers.set("accept-encoding","identity")
    const response = await fetch(incoming), headers = new Headers(response.headers)
    for (const key of ["content-encoding","content-length","transfer-encoding"]) headers.delete(key)
    return new Response(response.body, { headers, status: response.status })
  } })
  tmux("new-session", "-d", "-s", "qa", "-c", qa.project, "-x", "180", "-y", "42", "env", "-i",
    ...Object.entries(qa.env).filter(([k]) => k !== "NO_COLOR").map(([k,v]) => `${k}=${v}`), "TERM=xterm-256color",
    "OPENCODE_SERVER_PASSWORD=local-qa", binary, "--server", `http://127.0.0.1:${relay.port}`, qa.project)
  terminal = true; qa.trackOwnedProcessGroup(Number(tmux("display-message", "-t", "qa", "-p", "#{pane_pid}")))
  await see(/Add Free Jev/); await writeFile(join(evidence, "startup.txt"), frame())
  send("Escape"); await see(/Ask anything/)
  await slash("momo-custom-api", /Integration name/)
  const chat = frame(); assert.match(chat, /without authentication/); assert.doesNotMatch(chat, /Luna|Decisions/i)
  await writeFile(join(evidence, "chat.txt"), chat); send("Escape")
  await until(async () => frame(), text => !text.includes("Integration name") && !text.includes("Do not enter credentials"), "chat prompt closed", 6000)
  await slash("momo-profile", /Add Free Jev/); await writeFile(join(evidence, "slash.txt"), frame())
  send("End"); send("Left"); send("Enter"); await see(/Create Free Jev profile/)
  send("-l", "Sandbox Jev"); send("Enter")
  s = await until(snapshot, status => !!status.profiles["sandbox-jev"], "preset RPC")
  assert.deepEqual(s.profiles["sandbox-jev"], preset); assert.equal(s.active, "copy")
  assert.deepEqual(await accounts(), [])
  assert.equal(posts.length, 0); assert(!blocked.some(v => /openai/i.test(v)))
  report.saved = { active: s.active, profiles: s.profiles, labels: s.labels }
  checks.push("Startup and slash galleries; keyless chat without Luna; TUI created inactive paused Free Jev profile; no OpenAI accounts")
  await qa.capture(); tmux("kill-server"); terminal = false
  const root = await client.session.create({ location, agent: "momo-orchestrator", model: { providerID: "contract", id: "root" } })
  await client.session.prompt({ sessionID: root.id, text: "JEV_QA_TRIGGER" })
  report.lifecycle = await until(async () => {
    const result = (await client.rpc.call({ rpcID: "momo.native", method: "tasks", input: { rootSessionID: root.id }, location })).output
    await writeFile(join(evidence, "tasks.json"), JSON.stringify(result, null, 2))
    return result as { tasks: { state: string; model?: { id: string }; role?: string }[] }
  }, r => r.tasks.some(t => t.state === "succeeded" && t.model?.id === "worker" && t.role === "worker"), "controlled worker succeeded", 20000)
  assert(workerCalls > 0 && posts.length > 0); assert(!blocked.some(v => /openai/i.test(v)))
  report.lastDecision = (await snapshot()).lastDecision
  assert.deepEqual((await snapshot()).lastDecision?.selected, { by: "jev", role: "worker", model: worker })
  checks.push("Controlled worker completed; anonymous official-target Jev POST rewrites only to loopback")
  assert(tuiWrites.some(row => row.path === "/api/rpc/momo.routing/profileCreate"))
  assert(!tuiWrites.some(row => /^\/api\/(?:credential|integration)(?:\/|$)/.test(row.path)))
  report.status = "passed"
} catch (error) {
  report.error = String(error); if (terminal) await writeFile(join(evidence, "failure.txt"), frame())
  process.exitCode = 1
} finally {
  if (terminal) tmux("kill-server")
  relay?.stop(true); mock.stop(true); report.workerCalls = workerCalls; report.tuiWrites = tuiWrites
  try { report.isolation = await qa.cleanup() } catch (error) { report.status = "cleanup-failed"; report.cleanupError = String(error); process.exitCode = 1 }
  await writeFile(join(evidence, "receipt.json"), JSON.stringify(report, null, 2))
}

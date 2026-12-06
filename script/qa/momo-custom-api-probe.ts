#!/usr/bin/env bun
// MODIFIED: keyless custom-provider acceptance on a real, isolated OpenCode service and TUI.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFile, mkdir, readFile, readlink, symlink, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { customProviderRpc } from "../../packages/omo-opencode/src/native-runtime/custom-provider-contract"
import { routingStatus } from "../../packages/omo-opencode/src/native-runtime/routing-profile-rpc"
import { harness, until } from "./momo-native-job-classification-harness"
import { contractResponse } from "./momo-native-tool-contract-fixture"

const binary = process.env.MOMO_NATIVE_OPENCODE_BIN
const bundle = process.env.MOMO_NATIVE_BUNDLE_DIR
assert(binary && bundle, "Set MOMO_NATIVE_OPENCODE_BIN and MOMO_NATIVE_BUNDLE_DIR")
assert(process.env.TMPDIR?.startsWith("/tmp/opencode"), "Use a private TMPDIR under /tmp/opencode")
const interfaces = execFileSync("ip", ["-br", "addr"], { encoding: "utf8" }).trim()
assert.match(interfaces, /^lo\s+\S+\s+127\.0\.0\.1\/8\s+::1\/128\s*$/)
const netns = await readlink("/proc/self/ns/net")
const hostNetns = process.env.MOMO_QA_HOST_NETNS
assert(hostNetns && hostNetns !== netns, "Record host net namespace, then run under unshare -Urn with only loopback up")
const evidence = resolve(process.env.MOMO_NATIVE_EVIDENCE_DIR ?? ".omo/evidence/20261127-custom-api")
const qa = await harness(binary, evidence, { allowConcurrentMessageWrites: true })
const checks: string[] = []
const report: Record<string, unknown> = { status: "failed", network: { hostNetns, netns, interfaces }, checks }
const socket = join(qa.root, "tmux.sock")
const tmux = (...args: string[]) => execFileSync("tmux", ["-f", "/dev/null", "-S", socket, ...args], { encoding: "utf8", timeout: 8000, env: { ...qa.env, TERM: "xterm-256color" } })
const send = (...args: string[]) => tmux("send-keys", "-t", "custom:0", ...args)
const frame = () => tmux("capture-pane", "-t", "custom:0", "-p")
const waitFrame = (pattern: RegExp, stage: string, ms = 10000) => until(async () => frame(), value => pattern.test(value), stage, ms)
const prompt = async (title: RegExp, value: string) => {
  await waitFrame(title, title.source)
  send("-l", value)
  send("Enter")
}
const slash = async (name: string, next: RegExp) => {
  send("-l", "/" + name)
  await waitFrame(new RegExp(`/${name}\\b`), `/${name} composer`)
  send("Enter")
  // This OpenCode version first completes the slash suggestion, then executes it.
  await Bun.sleep(400)
  if (!next.test(frame())) send("Enter")
  await waitFrame(next, `/${name} dialog`)
}
const modelID = "qa-keyless-chat"
const answer = "KEYLESS_CUSTOM_API_QA_OK"
const question = "Isolated keyless acceptance fixture"
const requests: { method: string; path: string; authenticationHeaders: string[]; model?: string; stream?: boolean; purpose?: "title" | "chat"; sawUserPrompt?: boolean }[] = []
const fake = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname
    const authenticationHeaders = [...req.headers.keys()].filter(key => /authorization|api-key/.test(key))
    if (req.method === "GET" && path === "/v1/models") {
      requests.push({ method: req.method, path, authenticationHeaders })
      return authenticationHeaders.length ? new Response("Unexpected authentication", { status: 400 })
        : Response.json({ object: "list", data: [{ id: modelID, object: "model" }] })
    }
    const body = await req.json() as { model?: string; stream?: boolean; messages?: { role: string; content?: unknown }[] }
    // OpenCode can ask the same model to title a new session. Do not count that as a chat turn.
    const purpose = body.messages?.some(item => item.role === "user" && typeof item.content === "string" && item.content.includes(`<message>\n${question}\n</message>`) && item.content.endsWith("Reply with only the title.")) ? "title" as const : "chat" as const
    const evidence = { method: req.method, path, authenticationHeaders, model: body.model, stream: body.stream, purpose,
      sawUserPrompt: body.messages?.some(item => item.role === "user" && (purpose === "title" || item.content === question)) }
    requests.push(evidence)
    if (req.method !== "POST" || path !== "/v1/chat/completions" || authenticationHeaders.length || body.model !== modelID || !body.stream || !evidence.sawUserPrompt) {
      return new Response("Unexpected mock request", { status: 400 })
    }
    return contractResponse(modelID, { text: purpose === "title" ? "Keyless QA" : answer })
  },
})
const expected = { name: "Isolated Custom QA", baseURL: `http://127.0.0.1:${fake.port}/v1`,
  models: [{ id: modelID, tools: false, context: 16384, output: 2048 }] }
let terminal = false
let tmuxPID: number | undefined
try {
  const hashes: Record<string, string> = {}
  for (const file of ["index.js", "tui.js"]) {
    const target = join(qa.plugin, file)
    await copyFile(join(bundle, file), target)
    hashes[file] = createHash("sha256").update(await readFile(target)).digest("hex")
  }
  report.bundles = hashes
  await symlink(resolve("node_modules"), join(qa.plugin, "node_modules"), "dir")
  await writeFile(join(qa.plugin, "package.json"), JSON.stringify({ name: "momo-custom-qa", type: "module", exports: { ".": "./index.js", "./tui": "./tui.js" } }))
  await writeFile(join(qa.env.OPENCODE_CONFIG_DIR!, "service.json"), JSON.stringify({ password: "local-qa" }))
  await writeFile(join(qa.env.OPENCODE_CONFIG_DIR!, "opencode.json"), JSON.stringify({ plugins: [`file:${qa.plugin}`], snapshots: false, update: "disable" }))
  await writeFile(join(qa.project, ".omo/omo.jsonc"), JSON.stringify({ "[opencode]": { catalog: { auto_research: false } } }))
  await mkdir(join(qa.env.HOME!, ".omo/native"), { recursive: true })
  await writeFile(join(qa.env.HOME!, ".omo/native/published-models.json"), JSON.stringify({ fetchedAt: Date.now(), payload: {} }))
  qa.env.OPENCODE_LOG_LEVEL = "DEBUG"
  qa.env.OPENCODE_DISABLE_FREE_MODELS = "1"
  execFileSync("git", ["init", "-q", qa.project], { env: qa.env })
  let client = await qa.start()
  report.version = (await client.server.info()).version
  assert.match(String(report.version), /^2\.4\./)
  const location = { directory: qa.project }
  const list = async (directory = qa.project) => customProviderRpc.methods.list.output.parse((await client.rpc.call({
    rpcID: customProviderRpc.id, method: "list", location: { directory }, input: {},
  })).output)
  const routing = async (method: string, input: { revision?: string; showOnStartup?: boolean } = {}) =>
    (await client.rpc.call({ rpcID: "momo.routing", location, method, input })).output
  const snapshot = async () => routingStatus.parse(await routing("snapshot"))
  assert.deepEqual(await list(), { providers: [] })
  await routing("profileStartup", { revision: (await snapshot()).revision, showOnStartup: false })
  assert.equal((await snapshot()).showOnStartup, false)
  checks.push("Shared service activated the server bundle; registry empty; startup gallery disabled via RPC")

  const lines = execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" }).split("\n")
  let service: { pid: number; port: string } | undefined
  for (const line of lines) {
    const match = line.match(/^\s*(\d+)\s+.*\bserve\s+--service\s+--hostname\s+127\.0\.0\.1\s+--port\s+(\d+)/)
    if (!match) continue
    const env = await readFile(`/proc/${match[1]}/environ`, "utf8").catch(() => "")
    if (env.split("\0").includes(`XDG_DATA_HOME=${qa.env.XDG_DATA_HOME}`)) { service = { pid: Number(match[1]), port: match[2]! }; break }
  }
  assert(service, "Owned service not found")
  const command = ["env", "-i", ...Object.entries(qa.env).filter(([key]) => key !== "NO_COLOR").map(([key, value]) => `${key}=${value}`),
    "TERM=xterm-256color", "OPENCODE_SERVER_PASSWORD=local-qa", binary, "--server", `http://127.0.0.1:${service.port}`, qa.project]
  tmux("new-session", "-d", "-s", "custom", "-c", qa.project, "-x", "135", "-y", "42", ...command)
  terminal = true
  const tuiPID = Number(tmux("display-message", "-t", "custom", "-p", "#{pane_pid}").trim())
  tmuxPID = Number(tmux("display-message", "-t", "custom", "-p", "#{pid}").trim())
  qa.trackOwnedProcessGroup(tuiPID)
  for (const pid of [service.pid, tuiPID]) {
    assert.equal(await readlink(`/proc/${pid}/ns/net`), netns)
    const vars = (await readFile(`/proc/${pid}/environ`, "utf8")).split("\0")
    for (const key of ["HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"])
      assert(vars.includes(`${key}=${qa.env[key]}`), `Non-isolated ${key} in ${pid}`)
  }
  report.attach = { ...service, tuiPID, tmuxPID, location }
  await waitFrame(/Ask anything|ctrl\+p/, "TUI home", 20000)
  await slash("momo-custom-api", /Add OpenAI-compatible API/)
  await prompt(/Add OpenAI-compatible API/, expected.name)
  await prompt(/API base URL/, expected.baseURL + "/")
  await prompt(/Model IDs/, modelID)
  await waitFrame(/Tool capability/, "tool capability")
  await waitFrame(/Not declared/, "keyless chat without tools option")
  send("-l", "Not declared")
  send("Enter")
  await prompt(/Context tokens/, String(expected.models[0]!.context))
  await prompt(/Output tokens/, String(expected.models[0]!.output))
  await waitFrame(/Register custom API\?/, "explicit confirmation")
  assert.deepEqual(await list(), { providers: [] })
  send("Enter")
  const registry = await until(() => list(), row => row.providers.length > 0, "real TUI confirmation persisted via RPC", 10000)
  const created = registry.providers[0]!
  assert.deepEqual(registry, { providers: [{ ...expected, providerID: created.providerID }] })
  report.registry = registry
  checks.push("Only actual /momo-custom-api keystrokes registered the metadata; RPC list exact, including both token limits")

  const inventory = async (directory = qa.project) => {
    const loc = { location: { directory } }
    return { providers: (await client.provider.list(loc)).data.filter(row => row.id === created.providerID),
      models: (await client.model.list(loc)).data.filter(row => row.providerID === created.providerID) }
  }
  const native = await inventory()
  const transport = { package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: expected.baseURL } }
  assert.deepEqual(native.providers, [{ id: created.providerID, name: expected.name, activation: "enabled", ...transport }])
  assert.deepEqual(native.models, [{ id: modelID, modelID, providerID: created.providerID, type: "chat", name: modelID, ...transport,
    capabilities: { tools: false, input: ["text"], output: ["text"] }, variants: [], time: { released: 0 }, cost: [],
    status: "active", enabled: true, limit: { context: 16384, output: 2048 } }])
  report.native = native
  const status = await snapshot()
  const catalog = { providers: status.providers.filter(row => row.id === created.providerID), models: status.models.filter(row => row.providerID === created.providerID) }
  report.catalog = catalog
  assert.deepEqual(catalog.providers, [{ id: created.providerID, allowed: true, connected: true }])
  assert.deepEqual(catalog.models,
    [{ id: modelID, providerID: created.providerID, available: true, type: "chat", displayName: modelID, toolCall: false }])
  checks.push("Native provider/model inventory exact; momo catalog has the same ID, chat type, tools=false and no price")

  await slash("models", /Select model|Search models|Manage models/)
  send("-l", modelID)
  await waitFrame(new RegExp(`\\b${modelID}\\b.*|${expected.name}`), "registered model in actual /models")
  send("Enter")
  await until(async () => frame(), value => !/Select model|Search models|Manage models/.test(value), "model picker closed on selection", 7000)
  send("-l", question)
  send("Enter")
  const sessions = () => client.session.list({ directory: qa.project })
  const session = (await until(sessions, value => value.data.some(row => row.model?.id === modelID), "TUI-created session with custom model")).data.find(row => row.model?.id === modelID)!
  assert.equal(session.model?.providerID, created.providerID)
  report.session = { id: session.id, model: session.model, agent: session.agent }
  const context = () => client.session.context({ sessionID: session.id })
  await until(context, rows => rows.some(message => message.type === "user" && JSON.stringify(message).includes(question)), "TUI prompt delivered to native session")
  checks.push("Native /models selected the custom model; prompt opened a session with the exact provider/model pair")
  const chatTimeoutMs = 18000
  const messages = await until(context,
    rows => rows.some(message => message.type === "assistant" && message.finish === "stop"
      && message.content.some(part => part.type === "text" && part.text === answer)), "native session contains mock completion", chatTimeoutMs
  ).catch(async error => {
    if (!(error instanceof Error) || !error.message.startsWith("Timed out: ")) throw error
    report.chat = { status: "blocked", timeoutMs: chatTimeoutMs, error: error.message, lastMessageTypes: (await context()).map(row => row.type) }
    const log = await readFile(join(qa.env.XDG_DATA_HOME!, "opencode/log/opencode.log"), "utf8")
    await writeFile(join(evidence, "chat-diagnostics.txt"), log.split("\n").filter(line => line.includes(session.id)
      && /session\.(created|execution\.|inbox\.)|http.url=.*\/(prompt|wait)/.test(line)).join("\n") + "\n")
    return undefined
  })
  assert(requests.some(req => req.method === "GET" && req.path === "/v1/models"), "No catalog reconciliation request")
  assert(requests.every(req => req.authenticationHeaders.length === 0), "Unexpected authentication")
  if (messages) {
    const expectedPost = { method: "POST", path: "/v1/chat/completions", authenticationHeaders: [], model: modelID, stream: true, sawUserPrompt: true }
    assert.deepEqual(requests.filter(req => req.method !== "GET" && req.purpose !== "title"), [{ ...expectedPost, purpose: "chat" }])
    const titles = requests.filter(req => req.purpose === "title")
    assert(titles.length <= 1)
    if (titles.length) assert.deepEqual(titles, [{ ...expectedPost, purpose: "title" }])
    report.chat = { status: "passed", answer, messageTypes: messages.map(message => message.type) }
    checks.push("TUI prompt received real loopback streaming chat without authentication")
  }

  const other = join(qa.root, "other")
  await mkdir(other)
  await until(async () => { try { return await list(other) } catch { return undefined } }, row => row !== undefined, "other location plugin activation")
  assert.deepEqual(await list(other), { providers: [] })
  assert.deepEqual(await inventory(other), { providers: [], models: [] })
  await qa.capture()
  tmux("kill-server")
  terminal = false
  await qa.stop()
  client = await qa.start()
  assert.deepEqual(await list(), registry)
  assert.deepEqual(await inventory(), native)
  checks.push("No provider leaked to a second native location; registration and full inventory survived service restart")
  report.status = messages ? "passed" : "core_passed_chat_blocked"
} catch (error) {
  report.error = error instanceof Error ? error.stack : String(error)
  if (terminal) await writeFile(join(evidence, "failure-terminal.txt"), frame()).catch(() => undefined)
  const log = await readFile(join(qa.env.XDG_DATA_HOME!, "opencode/log/opencode.log"), "utf8").catch(() => "")
  await writeFile(join(evidence, "failure-log.txt"), log.split("\n").slice(-160).join("\n"))
} finally {
  fake.stop(true)
  report.requests = requests
  if (terminal) try { tmux("kill-server") } catch (error) { report.tmuxCleanupError = String(error) }
  try {
    report.isolation = await qa.cleanup()
    if (tmuxPID) {
      await until(async () => readFile(`/proc/${tmuxPID}/stat`, "utf8").catch(() => ""), value => !value || /\) Z /.test(value), "private tmux server shutdown", 3000)
      report.tmuxExited = true
    }
  } catch (error) {
    report.cleanupError = String(error)
  }
  if (report.cleanupError || report.tmuxCleanupError) report.status = "failed"
  if (report.status !== "passed") process.exitCode = 1
  await writeFile(join(evidence, "result.json"), JSON.stringify(report, null, 2) + "\n")
  console.log(JSON.stringify(report, null, 2))
}

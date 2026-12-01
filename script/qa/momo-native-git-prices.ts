import assert from "node:assert/strict"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { OpenCode } from "../../packages/omo-opencode/node_modules/@opencode/client/dist/promise/index.js"

const binary = process.env.MOMO_NATIVE_OPENCODE_BIN
const entry = resolve(process.env.MOMO_NATIVE_PLUGIN_ENTRY ?? "dist/index.js")
if (!binary || !isAbsolute(binary)) throw new Error("Set MOMO_NATIVE_OPENCODE_BIN to the real v2 binary (not a user launcher)")
const git = Bun.which("git")
if (!git) throw new Error("Git is required for this fixture")
const root = await mkdtemp(join(existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir(), "momo-git-price-qa-"))
const [project, home, cfg, repo, bin, plugin] = ["project", "home", "config", "repo", "bin", "plugin"].map(name => join(root, name))
const evidence = resolve(".omo/evidence/20261201-git-price-catalog")
const db = join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local/share"), "opencode/opencode.db")
const counts = () => existsSync(db) ? execFileSync("sqlite3", ["-readonly", db,
  "select count(*) from session; select count(*) from session_v2;"
], { encoding: "utf8" }).trim().split("\n") : []
const fixtureSessionCount = () => existsSync(db) ? execFileSync("sqlite3", ["-readonly", db,
  `select count(*) from (select directory from session union all select directory from session_v2) where directory = '${project.replaceAll("'", "''")}';`
], { encoding: "utf8" }).trim() : "0"
const before = counts()
const receipt: Record<string, unknown> = { status: "failed", realDatabaseCountsBefore: before }
const log = join(root, "git-calls")
const gate = join(root, "start-fetch")
const environment = {
  PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
  HOME: home, OPENCODE_TEST_HOME: home, OPENCODE_CONFIG_DIR: cfg, TMPDIR: root,
  XDG_DATA_HOME: join(root, "data"), XDG_CONFIG_HOME: cfg, XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache"),
  OPENCODE_DISABLE_AUTOUPDATE: "1", NO_COLOR: "1",
}
let server: ChildProcess | undefined, output = "", serviceURL = ""
async function stop() {
  if (!server?.pid || server.exitCode !== null || server.signalCode !== null) return
  const child = server
  const pid = server.pid
  await new Promise<void>(resolve => {
    const timer = setTimeout(() => { try { process.kill(-pid, "SIGKILL") } catch { /* already stopped */ } }, 3000)
    child.once("exit", () => { clearTimeout(timer); resolve() })
    process.kill(-pid, "SIGTERM")
  })
  assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" })
}
async function start(offline: boolean) {
  const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") })
  const port = reserve.port
  assert(port)
  reserve.stop(true)
  server = spawn(binary!, ["serve", "--service", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: project, env: { ...environment, MOMO_QA_OFFLINE: offline ? "1" : "0", OPENCODE_DISABLE_MODELS_FETCH: "1" },
    detached: true, stdio: ["ignore", "pipe", "pipe"],
  })
  server.stdout?.on("data", chunk => { output += chunk }); server.stderr?.on("data", chunk => { output += chunk })
  serviceURL = `http://127.0.0.1:${port}`
  return OpenCode.make({ baseUrl: serviceURL, headers: { authorization: "Basic " + Buffer.from("opencode:fixture").toString("base64") } })
}
async function assertPicker() {
  const tmux = Bun.which("tmux")
  if (!tmux) throw new Error("tmux is required to verify the actual chat model picker")
  const cli = resolve(process.env.MOMO_NATIVE_CLI_ENTRY ?? "dist/cli/index.js")
  const socket = join(root, "tmux.sock")
  const cmd = (...args: string[]) => execFileSync(tmux, ["-S", socket, "-f", "/dev/null", ...args], {
    encoding: "utf8", timeout: 3000,
    env: { ...environment, TERM: "xterm-256color", MOMO_NATIVE_OPENCODE_BIN: binary, OPENCODE_SERVER_PASSWORD: "fixture" },
  })
  let frame = ""
  try {
    cmd("new-session", "-d", "-x", "130", "-y", "32", "-c", project, process.execPath, cli, "chat", "--server", serviceURL)
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      frame = cmd("capture-pane", "-p")
      if (frame.includes("LiteLLM base ref $2.5/$7 in/out per M (not billing)")) {
        await writeFile(join(evidence, "picker.txt"), frame)
        return
      }
      await Bun.sleep(200)
    }
    throw new Error(`Public reference did not render in actual picker: ${frame}`)
  } finally {
    try { cmd("kill-server") } catch { /* the fixture may already have exited */ }
  }
}
type PriceRow = { id: string; priceSource?: string; inputPricePerMillion?: number; outputPricePerMillion?: number; referencePrice?: Record<string, unknown> }
async function rows(client: Awaited<ReturnType<typeof start>>, requireReference: boolean) {
  const deadline = Date.now() + 25_000
  let observed: PriceRow[] | undefined
  let failure: unknown
  while (Date.now() < deadline) {
    try {
      const { output: value } = await client.rpc.call({ rpcID: "momo.native", method: "catalogSnapshot", input: {}, location: { directory: project } }) as
        { output: { snapshot: { models: PriceRow[] } } }
      observed = value.snapshot.models.filter(model => model.id.startsWith("qa-"))
      if (observed.length === 3 && (!requireReference || observed.some(model => model.referencePrice))) return observed
    } catch (error) { failure = error }
    await Bun.sleep(150)
  }
  throw new Error(`Catalog did not become ready: ${JSON.stringify(observed)} ${String(failure)}`)
}
async function assertIsolatedDatabase() {
  const pid = server?.pid
  assert(pid)
  const databases = new Set<string>()
  for (const item of await readdir("/proc")) {
    if (!/^\d+$/.test(item)) continue
    try {
      const stat = await readFile(`/proc/${item}/stat`, "utf8")
      if (Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]) !== pid) continue
      for (const fd of await readdir(`/proc/${item}/fd`)) {
        const target = await readlink(`/proc/${item}/fd/${fd}`).catch(() => "")
        if (target.endsWith("/opencode.db")) databases.add(target)
      }
    } catch (error) {
      if (!["ENOENT", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
    }
  }
  assert(databases.size > 0)
  assert([...databases].every(database => database.startsWith(`${root}/`)))
}

try {
  for (const dir of [project, home, cfg, repo, bin, plugin, evidence, join(project, ".omo")]) await mkdir(dir, { recursive: true })
  const run = (...args: string[]) => execFileSync(git, args, { cwd: repo, encoding: "utf8", env: {
    PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  } }).trim()
  run("init", "-qb", "main")
  run("config", "uploadpack.allowFilter", "true")
  run("config", "uploadpack.allowAnySHA1InWant", "true")
  const payload = { sample_spec: {}, ...Object.fromEntries(["qa-reference", "qa-known"].map(id => [id, {
    litellm_provider: "openai", mode: "chat", input_cost_per_token: 0.0000025, output_cost_per_token: 0.000007,
  }])) }
  await writeFile(join(repo, "model_prices_and_context_window.json"), JSON.stringify(payload))
  run("add", ".")
  run("-c", "user.name=fixture", "-c", "user.email=qa@example.test", "commit", "-qm", "local prices fixture")
  const revision = run("rev-parse", "HEAD")
  await writeFile(join(bin, "git"), `#!/bin/sh
for arg; do
  if [ "$arg" = fetch ]; then
    printf 'fetch\\n' >> '${log}'
    while [ ! -e '${gate}' ]; do sleep 0.1; done
    break
  fi
done
exec '${git}' -c protocol.file.allow=always -c 'url.file://${repo}.insteadOf=https://github.com/BerriAI/litellm.git' "$@"
`, { mode: 0o700 })
  await writeFile(join(plugin, "package.json"), JSON.stringify({ name: "native-git-prices-qa", type: "module", exports: { ".": "./index.ts" } }))
  const definitions = ["qa-reference", "qa-known", "qa-unknown"].map(id => ({
    providerID: "openai", id, modelID: id, name: id, enabled: true, status: "active",
    capabilities: { tools: true, input: ["text"], output: ["text"] }, variants: [], time: { released: 0 },
    cost: id === "qa-known" ? [{ input: 1, output: 2, cache: { read: 0, write: 0 } }] : [],
    limit: { context: 32000, output: 4096 },
  }))
  await writeFile(join(plugin, "index.ts"), `import momo from ${JSON.stringify(entry)};
export default { id:"oh-my-openagent", async setup(ctx) {
  const orig = globalThis.fetch;
  globalThis.fetch = (url, opts) => String(url) === "https://models.dev/api.json" ? Promise.resolve(Response.json({})) : orig(url, opts);
  await ctx.provider.transform(editor => {
    for (const {provider} of editor.list()) editor.remove(provider.id);
    editor.add({info:{ id:"openai", name:"Fixture", activation:"enabled", package:"aisdk:@ai-sdk/openai" }, models:${JSON.stringify(definitions)}});
  });
  await ctx.provider.reload();
  // The harness already initialized with native metadata fetching disabled.
  if (process.env.MOMO_QA_OFFLINE === "0") delete process.env.OPENCODE_DISABLE_MODELS_FETCH;
  return momo.setup(ctx);
} };`)
  await writeFile(join(cfg, "opencode.json"), JSON.stringify({ plugins: [`file:${plugin}`], model: "openai/qa-known" }))
  await writeFile(join(cfg, "service.json"), JSON.stringify({ password: "fixture" }))
  await writeFile(join(project, ".omo/omo.jsonc"), JSON.stringify({ "[opencode]": { catalog: { auto_research: false } } }))
  const client = await start(false)
  const cold = await rows(client, false)
  await assertIsolatedDatabase()
  assert.equal(cold.find(row => row.id === "qa-reference")?.referencePrice, undefined)
  await writeFile(gate, "")
  const warm = await rows(client, true)
  const byID = new Map(warm.map(row => [row.id, row]))
  const ref = byID.get("qa-reference")!
  assert.equal(ref.priceSource, "unknown")
  assert.equal(ref.referencePrice?.kind, "public-api-reference")
  assert.equal(ref.referencePrice?.revision, revision)
  assert.equal(ref.referencePrice?.inputPerMillion, 2.5)
  assert.equal(ref.referencePrice?.outputPerMillion, 7)
  assert.equal(byID.get("qa-known")?.inputPricePerMillion, 1)
  assert.equal(byID.get("qa-known")?.referencePrice?.outputPerMillion, 7)
  assert.equal(byID.get("qa-unknown")?.referencePrice, undefined)
  await assertPicker()
  await stop()
  await rename(repo, join(root, "unreachable-repo"))
  const cached = await rows(await start(true), true)
  await assertIsolatedDatabase()
  assert.deepEqual(cached, warm)
  assert.equal(await readFile(log, "utf8"), "fetch\nfetch\n")
  await stop()
  const after = counts()
  assert.equal(fixtureSessionCount(), "0")
  Object.assign(receipt, { status: "passed", bundleSHA256: createHash("sha256").update(await readFile(entry)).digest("hex"),
    localGitRevision: revision, readBeforeGitCompleted: true, offlineRestartUnchanged: true, fetches: 2,
    realDatabaseCountsAfter: after, liveFixtureSessions: 0, isolatedDbDescriptors: true, generatedPrompts: 0, renderedModelPicker: true, rows: warm })
} finally {
  await stop()
  await writeFile(join(evidence, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n")
  if (receipt.status !== "passed") await writeFile(join(evidence, "failure.log"), output)
  await rm(root, { recursive: true, force: true })
}

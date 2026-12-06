// MODIFIED: isolated production manager QA with loopback-only model and Jev fixtures.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, readFile, readlink, writeFile } from "node:fs/promises"
import { isAbsolute, join, resolve } from "node:path"
import { harness, until } from "./momo-native-job-classification-harness"
import { contractResponse, type ContractRequest } from "./momo-native-tool-contract-fixture"

const [binary, evidence, scenario] = process.argv.slice(2)
assert(binary && isAbsolute(binary) && evidence && ["positive", "invalid-effort", "unknown-adequacy"].includes(scenario ?? ""))
assert(process.env.HOST_NETNS && await readlink("/proc/self/ns/net") !== process.env.HOST_NETNS, "Use a loopback-only network namespace")
await mkdir(evidence, { recursive: true })
const qa = await harness(binary, evidence, { skipLiveDatabase: true })
const mode = scenario!
const stages: { stage: string; bytes: number; choices: string[]; selected: string }[] = []
const dispatches: { path: string; model: string; effort: unknown }[] = []
const receipt: Record<string, unknown> = { mode, stages, dispatches, passed: false }
const errorLog: string[] = []
const marker = `NATIVE_MANAGER_DEPARTMENT_${mode}`
const target = "offer-61"
let rootCalled = false
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  try {
    const path = new URL(request.url).pathname
    if (path.endsWith("/models")) return Response.json({ data: path.startsWith("/worker/") ?
      Array.from({ length: 62 }, (_, i) => ({ id: `deployment-${String(i + 1).padStart(2, "0")}` })) : [{ id: "root" }] })
    const raw = await request.text()
    if (path === "/manager/v1/systemone") {
      const body = JSON.parse(raw) as { model: string; state: string; questions: Record<string, { criteria: Record<string, string> }> }
      assert.equal(body.model, "manager")
      assert.equal(Object.keys(body.questions).length, 1)
      const [stage, question] = Object.entries(body.questions)[0]!
      const choices = Object.keys(question.criteria)
      const offers = stage === "candidate" ? choices.flatMap(id => {
        const row = JSON.parse(question.criteria[id]!) as { model?: { providerID: string; id: string } }
        return row.model ? [{ id, model: row.model }] : []
      }) : []
      const bytes = Buffer.byteLength(raw)
      assert(bytes <= 16_384)
      const brief = JSON.parse(body.state).brief
      assert.equal(brief.prompt.split(marker).length, 2)
      assert.equal(brief.requiredContextLength, 8000)
      assert.deepEqual(brief.requiredCapabilities, ["vision"])
      assert(offers.length <= 60 && !raw.includes("offer-62"))
      const selected = stage === "topology" ? "department" : stage === "role" ? "reviewer" : stage === "candidate" ?
        offers.find(row => row.model.id === target)?.id ?? offers[0]!.id : stage === "effort" ?
          mode === "invalid-effort" ? "unsupported" : "quick" : mode === "unknown-adequacy" ? "unknown" : "adequate"
      if (stage === "candidate") assert(offers.every(({ model }) => model.providerID === "qa-worker" && model.id.startsWith("offer-")))
      if (stage === "effort") {
        assert.deepEqual([...choices].sort(), ["deep", "quick"])
        assert.deepEqual(JSON.parse(question.criteria.quick!), { control: "reasoningEffort", value: "high" })
      }
      stages.push({ stage, bytes, choices: stage === "candidate" ? offers.map(row => row.model.id) : choices, selected })
      const probabilities = Object.fromEntries([...new Set([...choices, selected])].map(id => [id, id === selected ? 1 : 0]))
      return Response.json({ answers: { [stage]: { type: "choice", choice: selected, confidence: 0.99, probabilities } },
        usage: { input_tokens: 50, output_tokens: 5 } })
    }
    const body = JSON.parse(raw) as ContractRequest & { reasoning_effort?: string }
    if (path === "/worker/v1/chat/completions") {
      assert(JSON.stringify(body.messages).includes(marker))
      dispatches.push({ path, model: body.model, effort: body.reasoning_effort })
      return contractResponse(body.model, { text: "INTERCEPTED_DEPARTMENT_RESULT" })
    }
    assert.equal(path, "/root/v1/chat/completions")
    if (rootCalled || !body.tools?.length) return contractResponse("root", { text: "Loopback fixture is done." })
    rootCalled = true
    const assignment = { action: "create", prompt: marker, requiredContextLength: 8000, requiredCapabilities: ["vision"], scope: "isolated fixture", acceptance: "complete the fixture's independent review", view: "brief" }
    if (body.tools.some(tool => tool.function?.name === "momo_task")) return contractResponse("root", { tool: { name: "momo_task", arguments: assignment } })
    assert(body.tools.some(tool => tool.function?.name === "execute"))
    return contractResponse("root", { code: `return JSON.parse(await tools.momo_task(${JSON.stringify(assignment)}));` })
  } catch (error) {
    errorLog.push(String(error))
    return Response.json({ error: String(error) }, { status: 500 })
  }
} })
try {
  const loop = `http://127.0.0.1:${server.port}`
  const entry = resolve("dist/index.js")
  receipt.bundle = createHash("sha256").update(await readFile(entry)).digest("hex")
  await writeFile(join(qa.plugin, "index.js"), `import momo from ${JSON.stringify(entry)};
const loop=${JSON.stringify(loop)}, root=['root'], offers=Array.from({length:62},(_,i)=>String(i+1).padStart(2,'0'));
const original=globalThis.fetch;
globalThis.fetch=Object.assign((input,init)=>{
 const url=new URL(typeof input==='string'?input:input instanceof URL?input.href:input.url);
 if(url.href==='https://models.dev/api.json')return Promise.resolve(Response.json({}));
 if(url.hostname==='127.0.0.1')return original(input,init);
 throw Error('Fixture blocked '+url.origin);
},{preconnect:original.preconnect});
export default{id:'oh-my-openagent',async setup(ctx){
 await ctx.provider.transform(editor=>{
  for(const row of editor.list())editor.remove(row.provider.id);
  for(const [providerID,path,ids] of [['qa-root','root',root],['qa-worker','worker',offers],['qa-manager','manager',[]]]) {
   const info={id:providerID,name:providerID,activation:'enabled',package:'@opencode/ai/providers/openai-compatible',settings:{baseURL:loop+'/'+path+'/v1',apiKey:'fixture-only'}};
   const models=ids.map(n=>({id:n==='root'?n:'offer-'+n,modelID:n==='root'?n:'deployment-'+n,
    providerID,name:n,enabled:true,status:'active',capabilities:{tools:true,input:['text','image'],output:['text']},
    variants:n==='61'?[{id:'deep',body:{reasoning_effort:'low'}},{id:'quick',body:{reasoning_effort:'high'}},{id:'hidden',body:{model:'wrong'}}]:[],
    time:{released:0},cost:[{input:1,output:2,cache:{read:0,write:0}}],limit:{context:32000,output:4096}}));
   editor.add({info,models});
  }
 });await ctx.provider.reload();return momo.setup(ctx);
}};`)
  await writeFile(join(qa.plugin, "package.json"), JSON.stringify({ name: "native-manager-qa", type: "module", exports: { ".": "./index.js" } }))
  await writeFile(join(qa.env.OPENCODE_CONFIG_DIR!, "service.json"), JSON.stringify({ password: "local-qa" }))
  await writeFile(join(qa.env.OPENCODE_CONFIG_DIR!, "opencode.json"), JSON.stringify({ plugins: [`file:${qa.plugin}`], model: "qa-root/root", agent: "momo-orchestrator" }))
  await writeFile(join(qa.project, ".omo/omo.jsonc"), JSON.stringify({ "[opencode]": { catalog: { enabled: false }, manager: {
    jev: { provider_id: "qa-manager", base_url: `${loop}/manager/v1`, model: "manager", max_attempts: 1 },
  } } }))
  await writeFile(join(qa.env.HOME!, ".omo/model-pool.json"), JSON.stringify({ version: 1,
    allowed: Array.from({ length: 61 }, (_, i) => ({ providerID: "qa-worker", modelID: `offer-${String(i + 1).padStart(2, "0")}` })), updatedAt: new Date().toISOString() }))
  qa.env.XDG_RUNTIME_DIR = join(qa.root, "tmp")
  qa.env.XDG_CONFIG_DIRS = qa.env.XDG_CONFIG_HOME
  qa.env.XDG_DATA_DIRS = qa.env.XDG_DATA_HOME
  const client = await qa.start()
  receipt.version = (await client.server.info()).version
  const location = { directory: qa.project }
  const root = await client.session.create({ location, agent: "momo-orchestrator", model: { providerID: "qa-root", id: "root" } })
  await client.session.prompt({ sessionID: root.id, text: marker })
  type Task = { role?: string; state: string; error?: string; sessionID?: string; model?: { id: string; variant?: string }; result?: string }
  const tasks = async () => (await client.rpc.call({ rpcID: "momo.native", method: "tasks", input: { rootSessionID: root.id }, location }) as { output: { tasks: Task[] } }).output.tasks
  const [task] = await until(tasks, rows => rows.length === 1 && ["succeeded", "failed", "awaiting_selection"].includes(rows[0]!.state), "terminal or parked task")
  assert(task)
  receipt.task = { state: task.state, role: task.role, model: task.model, sessionID: task.sessionID, error: task.error, result: task.result }
  const candidateStages = stages.filter(stage => stage.stage === "candidate")
  assert.deepEqual(stages.map(stage => stage.stage), ["topology", "role", ...candidateStages.map(() => "candidate"), "effort", ...(mode === "invalid-effort" ? [] : ["modelAdequacy"])])
  const firstRound: string[] = []
  let batch = 0
  for (; firstRound.length < 61 && batch < candidateStages.length; batch++) firstRound.push(...candidateStages[batch]!.choices)
  assert.equal(firstRound.length, 61)
  assert.equal(new Set(firstRound).size, 61)
  assert(batch > 1 && candidateStages.length > batch)
  const finalistMenu = candidateStages.at(-1)!.choices
  assert(finalistMenu.includes(target) && finalistMenu.length <= batch)
  if (mode === "positive") {
    assert.equal(task.state, "succeeded")
    assert.equal(task.role, "reviewer")
    assert.equal(task.model?.id, "offer-61")
    assert.equal(task.model?.variant, "quick")
    assert(task.sessionID)
    const child = await client.session.get({ sessionID: task.sessionID })
    assert.equal(child.agent, "momo-reviewer")
    assert.deepEqual(child.model, { providerID: "qa-worker", id: "offer-61", variant: "quick" })
    assert.deepEqual(dispatches, [{ path: "/worker/v1/chat/completions", model: "deployment-61", effort: "high" }])
  } else {
    assert.equal(task.state, "awaiting_selection")
    assert(!task.sessionID && dispatches.length === 0)
    assert.match(task.error ?? "", mode === "invalid-effort" ? /malformed Jev effort/ : /adequacy is unknown/)
  }
  assert.deepEqual(errorLog, [])
  await qa.capture()
  receipt.passed = true
} finally {
  server.stop(true)
  receipt.errors = errorLog
  try { receipt.cleanup = await qa.cleanup() }
  finally { await writeFile(join(evidence, `${mode}.json`), JSON.stringify(receipt, null, 2)) }
}

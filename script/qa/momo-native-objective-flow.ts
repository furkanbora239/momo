#!/usr/bin/env bun
// MODIFIED: isolated OpenCode objective-flow acceptance with controlled local models.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { harness, until } from "./momo-native-job-classification-harness"
import { contractFixture, contractResponse, type ContractRequest } from "./momo-native-tool-contract-fixture"
import type { JevRequest } from "./momo-native-job-classification-fixture"

type Row = Record<string, unknown>
const binary = process.env.MOMO_NATIVE_OPENCODE_BIN ?? "/home/furkanbora/.local/bin/opencode"
const evidenceBase = process.env.MOMO_NATIVE_EVIDENCE_DIR ?? join(process.cwd(), ".omo/evidence/native-objective-flow")
const evidence = join(evidenceBase, `${new Date().toISOString().replaceAll(":", "-")}-${randomUUID().slice(0, 8)}`)
await mkdir(evidence, { recursive: true })
const qa = await harness(binary, evidence, { allowConcurrentMessageWrites: true })
const source = join(process.cwd(), "dist/index.js")
let client: Awaited<ReturnType<typeof qa.start>>
const result: Row = { status: "running", provider: "controlled local HTTP fixture", modelAutonomy: false, manualQA: "real OpenCode service, installed built plugin, native task calls and synthetic wakes" }
const calls: Row[] = [], routes: Row[] = [], errors: string[] = []
let rootCalls = 0, managerCalls = 0, workerCalls = 0, simpleRootCalls = 0, rootSessionID = "", simpleCreated = false, inferredCreated = false
const inferredStudy = "A preliminary pilot of the document classifier should test a larger study targeting about 75,000 usable examples. Evaluate weak classes, correct them, and repeat the experiment before deciding whether to propose a paid API run."
const study = "Study whether a synthetic document classifier can label 75,000 usable examples accurately. Treat 75,000 as an estimate and a $20 API run as an option, not authorized spending. Pilot on a small local sample, check precision and recall, correct weak classes, then run a second experiment. Report open checks and blockers."
const createRoot = `const task=async x=>JSON.parse(await tools.momo_task(x)); const t=await task({action:'create',prompt:'Own the classifier study through pilot, independent evaluation, correction and second experiment.',topology:'department',objective:{text:${JSON.stringify(study)},criteria:[{id:'quality',text:'Show measured precision and recall and a corrective second experiment.'},{id:'cost',text:'Respect the unapproved API spending boundary.'}],constraints:['No external API spending without authorization.'],options:['A $20 API run may be proposed after the local study.']},view:'brief'}); return {proof:'ROOT_CREATED',taskID:t.id,state:t.state,objective:t.objective};`
const firstManager = `const task=async x=>JSON.parse(await tools.momo_task(x));const t=await task({action:'create',prompt:'Pilot classifier on local synthetic sample. Return measured precision and recall; do not claim full study accepted.',view:'brief'});return {proof:'PILOT_STARTED',taskID:t.id,state:t.state};`
const secondManager = `const task=async x=>JSON.parse(await tools.momo_task(x));const t=await task({action:'create',prompt:'Correct weak classes using the pilot evidence; run a second local experiment and report precision and recall. No paid API.',view:'brief'});return {proof:'SECOND_STARTED',taskID:t.id,state:t.state};`
const firstJudge = `const task=async x=>JSON.parse(await tools.momo_task(x));const list=await task({action:'list'});const root=list.tasks.find(x=>x.prompt?.includes('Own the classifier study'));if(!root)throw Error('root missing');const judged=await task({action:'judge',taskID:root.id,criterionID:'quality',verdict:'revision_needed',evidenceTaskID:root.id,evidence:[],deficiencies:['Pilot missed recall target and has no corrective second experiment.'],view:'brief'});await task({action:'judge',taskID:root.id,criterionID:'original_goal',verdict:'revision_needed',evidenceTaskID:root.id,evidence:[],deficiencies:['The whole study still needs a corrected second experiment.'],view:'brief'});await task({action:'judge',taskID:root.id,criterionID:'cost',verdict:'accepted',evidenceTaskID:root.id,evidence:['Pilot used only local synthetic data; no paid API call.'],deficiencies:[],view:'brief'});const revision=await task({action:'revise',taskID:root.id,sourceTaskID:root.id,revisionKey:'quality-correction-1',criterionIDs:['quality','original_goal'],prompt:'Own correction and second local experiment for the classifier study. Compare against the weak pilot; return measured precision and recall. Do not spend on paid API.',view:'brief'});return {proof:'REVISION_STARTED',rootID:root.id,revisionID:revision.id,phase:judged.objective?.phase};`
const finalJudge = `const task=async x=>JSON.parse(await tools.momo_task(x));const list=await task({action:'list'});const root=list.tasks.find(x=>x.prompt?.includes('Own the classifier study'));const revision=list.tasks.find(x=>x.prompt?.includes('Own correction and second local experiment'));if(!root||!revision)throw Error('lineage missing');const ready=await task({action:'wait',taskID:revision.id,timeoutMs:5000,view:'brief'});if(ready.state!=='succeeded')return {proof:'WAITING_FOR_REVISION',state:ready.state};await task({action:'judge',taskID:root.id,criterionID:'quality',verdict:'accepted',evidenceTaskID:revision.id,evidence:['Second local experiment improved recall after class correction.'],deficiencies:[],view:'brief'});await task({action:'judge',taskID:root.id,criterionID:'original_goal',verdict:'accepted',evidenceTaskID:revision.id,evidence:['The pilot, correction, and second local experiment completed; open paid-scale work remains an option.'],deficiencies:[],view:'brief'});const accepted=await task({action:'accept',taskID:root.id,view:'brief'});return {proof:'OBJECTIVE_ACCEPTED',rootID:root.id,phase:accepted.objective?.phase};`
function jevReply(body: JevRequest): Row {
  const state = JSON.parse(body.state) as { input?: { prompt?: string; topology?: string; requiredRole?: string }; brief?: { prompt?: string }; prompt?: string; topology?: string; requiredRole?: string }
  const prompt = state.input?.prompt ?? state.brief?.prompt ?? state.prompt ?? ""
  const department = state.input?.topology === "department" || state.topology === "department" || state.input?.requiredRole === "executor" || state.requiredRole === "executor" || prompt.includes("Own the classifier study") || prompt.includes("Own correction") || prompt.includes("75,000 usable examples") && prompt.includes("pilot")
  const desired = department ? "executor" : "worker"
  const answers = Object.fromEntries(Object.entries(body.questions).map(([name, question]) => {
    const choices = Object.keys(question.criteria)
    const choice = name === "role" ? (choices.includes(desired) ? desired : choices[0]) : name === "topology" ? (department ? "department" : "direct") : name === "candidate" ? choices.find(x => x === `${desired}|contract/${desired}`) ?? choices.find(x => x.startsWith(`${desired}|`)) ?? choices[0] : name === "jobClass" ? (choices.includes("coding") ? "coding" : choices[0]) : choices[0]
    assert(choice && choices.includes(choice), `No ${name} choice for ${desired}: ${choices.join(',')}`)
    return [name, { type: "choice", choice, confidence: 0.99, probabilities: { [choice]: 1 } }]
  }))
  routes.push({ prompt: prompt.slice(0, 240), desired, questions: Object.keys(body.questions), originalGoalSeen: JSON.stringify(body.state).includes("75,000") })
  return { answers, usage: { input_tokens: 13, output_tokens: 5 } }
}
const server = Bun.serve({ port: 0, async fetch(request) {
  try {
    const path = new URL(request.url).pathname
    if (request.method === "GET" && path.endsWith("/models")) return Response.json({ data: ["root", "worker", "executor"].map(id => ({ id })) })
    if (path.endsWith("/systemone")) return Response.json(jevReply(await request.json() as JevRequest))
    const body = await request.json() as ContractRequest
    const text = JSON.stringify(body.messages)
    calls.push({ model: body.model, messageCount: body.messages.length, latest: text.slice(-300), execute: body.tools?.some(x => x.function?.name === "execute") })
    if (!body.tools?.some(x => x.function?.name === "execute")) return contractResponse(body.model, { text: "NO_EXECUTE" })
    if (body.model === "root") {
      if (text.includes(inferredStudy)) {
        if (!inferredCreated) { inferredCreated = true; return contractResponse("root", { code: "const t=JSON.parse(await tools.momo_task({action:'create',prompt:'Run a preliminary pilot of the classifier for the full study.',view:'brief'}));return {proof:'INFERRED_CREATED',taskID:t.id,role:t.role,topology:t.topology};" }) }
        return contractResponse("root", { text: "The owning department is preparing the pilot and evaluation." })
      }
      if (text.includes("SIMPLE_CONTROL")) {
        simpleRootCalls++
        if (!simpleCreated) { simpleCreated = true; return contractResponse("root", { code: "const t=JSON.parse(await tools.momo_task({action:'create',prompt:'Return the word ready for this simple control task.',topology:'direct',view:'brief'}));return {proof:'SIMPLE_CREATED',taskID:t.id};" }) }
        return contractResponse("root", { text: "SIMPLE_CONTROL complete." })
      }
      rootCalls++
      if (text.includes("SECOND: after correcting weak classes") && !text.includes("OBJECTIVE_ACCEPTED")) return contractResponse("root", { code: finalJudge })
      if (text.includes("REVISION_STARTED")) return contractResponse("root", { text: "Correction is still running; keep the objective open until the owning department reports the second experiment." })
      if (text.includes("PILOT: precision 0.81")) return contractResponse("root", { code: firstJudge })
      if (text.includes("ROOT_CREATED")) return contractResponse("root", { text: "Pilot is still running; wait for the owning department's evidence." })
      if (rootCalls === 1) return contractResponse("root", { code: createRoot })
      return contractResponse("root", { text: "OBJECTIVE_ACCEPTED: local second experiment improved the weak pilot; paid API remains an option requiring authorization." })
    }
    if (body.model === "executor") {
      managerCalls++
      if (text.includes("Run a preliminary pilot of the classifier for the full study.")) return contractResponse("executor", { text: "Pilot plan: evaluate weak classes, correct them, and repeat before any paid run." })
      if (text.includes("Own correction and second local experiment")) {
        if (text.includes("SECOND WORKER:")) return contractResponse("executor", { text: "SECOND: after correcting weak classes, precision 0.83, recall 0.78. Local synthetic sample only. No paid API used." })
        if (text.includes("SECOND_STARTED")) return contractResponse("executor", { text: "SECOND_STARTED; waiting for child result." })
        return contractResponse("executor", { code: secondManager })
      }
      if (text.includes("PILOT WORKER:")) return contractResponse("executor", { text: "PILOT: precision 0.81, recall 0.43. Weak recall; need class correction and another local experiment." })
      if (text.includes("PILOT_STARTED")) return contractResponse("executor", { text: "PILOT_STARTED; waiting for child result." })
      return contractResponse("executor", { code: firstManager })
    }
    workerCalls++
    if (text.includes("Return the word ready for this simple control task.")) return contractResponse("worker", { text: "ready" })
    return contractResponse("worker", { text: workerCalls === 1 ? "PILOT WORKER: local synthetic sample precision 0.81 recall 0.43; weak minority classes." : "SECOND WORKER: local synthetic sample precision 0.83 recall 0.78 after class correction; no paid API." })
  } catch (error) { errors.push(String(error)); return Response.json({ error: String(error) }, { status: 500 }) }
} })
async function tasks(rootSessionID: string): Promise<Row[]> {
  const response = await client.rpc.call({ rpcID: "momo.native", method: "tasks", input: { rootSessionID }, location: { directory: qa.project } })
  return (((response as { output?: unknown }).output ?? response) as { tasks: Row[] }).tasks
}
try {
  const url = `http://127.0.0.1:${server.port}`
  await writeFile(join(qa.plugin, "package.json"), JSON.stringify({ name: "momo-objective-qa", type: "module", exports: { ".": "./index.js" } }))
  await writeFile(join(qa.plugin, "index.js"), contractFixture(source, url).replace("['root','worker','advisor']", "['root','worker','executor']"))
  await writeFile(join(qa.env.OPENCODE_CONFIG_DIR!, "service.json"), JSON.stringify({ password: "local-qa" }))
  await writeFile(join(qa.env.OPENCODE_CONFIG_DIR!, "opencode.json"), JSON.stringify({ plugins: [`file:${qa.plugin}`], model: "contract/root", agent: "momo-orchestrator" }))
  await writeFile(join(qa.env.HOME!, ".omo/model-pool.json"), JSON.stringify({ version: 1, allowed: ["root", "worker", "executor"].map(modelID => ({ providerID: "contract", modelID })), updatedAt: new Date().toISOString() }))
  await writeFile(join(qa.project, ".omo/omo.jsonc"), JSON.stringify({ "[opencode]": { catalog: { auto_research: false }, manager: { jev: { provider_id: "contract", base_url: url + "/jev/v1", model: "manager", max_attempts: 1 }, advisor_models: [] } } }))
  client = await qa.start()
  result.version = (await client.server.info()).version
  const root = await client.session.create({ location: { directory: qa.project }, agent: "momo-orchestrator", model: { providerID: "contract", id: "root" } })
  rootSessionID = root.id
  await client.session.prompt({ sessionID: root.id, text: study })
  await until(() => tasks(root.id), rows => rows.some(row => (row.objective as Row | undefined)?.phase === "accepted"), "objective accepted", 25000)
  await client.session.wait({ sessionID: root.id })
  const rows = await tasks(root.id)
  const canonical = rows.find(row => row.rootTaskID === row.id && (row.objective as Row | undefined)?.phase === "accepted")
  assert(canonical, "No accepted canonical objective")
  assert.equal((canonical.objective as Row).text, study)
  assert.equal(canonical.userTurnID !== undefined, true, "Missing genuine user-turn anchor")
  assert.equal(rows.filter(row => row.revisionKey === "quality-correction-1").length, 1)
  assert(routes.some(row => row.originalGoalSeen && row.desired === "executor"), "Full original objective never reached department routing")
  const simpleSession = await client.session.create({ location: { directory: qa.project }, agent: "momo-orchestrator", model: { providerID: "contract", id: "root" } })
  await client.session.prompt({ sessionID: simpleSession.id, text: "SIMPLE_CONTROL: ask one worker to return ready; this is a cheap one-step task." })
  const simpleRows = await until(() => tasks(simpleSession.id), values => values.some(row => row.state === "succeeded"), "simple direct control", 30000)
  assert.equal(simpleRows.length, 1, "Simple control created extra tasks")
  assert.equal(simpleRows[0]?.role, "worker", "Simple control did not route directly")
  assert.equal(simpleRows[0]?.topology, "direct")
  assert.equal(simpleRows[0]?.result, "ready", "Simple control worker did not complete its bounded assignment")
  await client.session.wait({ sessionID: simpleSession.id })
  await Bun.sleep(400)
  const simpleContext = await client.session.context({ sessionID: simpleSession.id })
  result.simpleRootCalls = simpleRootCalls
  result.simpleContext = simpleContext.map(message => ({ id: message.id, type: message.type, createdAt: message.time.created, metadataKeys: Object.keys(message.metadata ?? {}), hostMetadata: message.type === "synthetic" && message.metadata?.source !== undefined ? { source: message.metadata.source, childID: message.metadata.childID, state: message.metadata.state } : undefined, text: "text" in message && typeof message.text === "string" ? message.text.slice(0, 240) : undefined }))
  assert(simpleContext.some(message => message.type === "synthetic" && message.metadata?.childID === simpleRows[0]?.sessionID && message.metadata?.state === "completed"), "Native child completion did not reach the root")
  assert(simpleRootCalls <= 3, "Duplicate root provider turn after one child completion")
  assert(!simpleContext.some(message => message.type === "synthetic" && message.metadata?.momoNativeDelivery !== undefined), "Redundant momo root delivery accompanied native completion")
  const inferredSession = await client.session.create({ location: { directory: qa.project }, agent: "momo-orchestrator", model: { providerID: "contract", id: "root" } })
  await client.session.prompt({ sessionID: inferredSession.id, text: inferredStudy })
  const inferredRows = await until(() => tasks(inferredSession.id), values => values.some(row => row.state === "succeeded"), "inferred department control", 30000)
  assert.equal(inferredRows.length, 1)
  assert.equal(inferredRows[0]?.role, "executor", "Full multi-phase brief did not infer a department")
  assert.equal(inferredRows[0]?.topology, "department")
  assert.equal((inferredRows[0]?.objective as Row | undefined)?.text, inferredStudy, "Original user objective was not anchored before inference")
  result.inferredControl = { rootSessionID: inferredSession.id, taskID: inferredRows[0]?.id, role: inferredRows[0]?.role, topology: inferredRows[0]?.topology, state: inferredRows[0]?.state }
  assert.equal(errors.length, 0, "Fixture errors")
  result.simpleControl = { rootSessionID: simpleSession.id, taskID: simpleRows[0]?.id, role: simpleRows[0]?.role, topology: simpleRows[0]?.topology, state: simpleRows[0]?.state }
  result.status = "passed"
  result.rootSessionID = root.id
  result.canonicalTaskID = canonical.id
  result.tasks = rows.map(row => ({ id: row.id, rootTaskID: row.rootTaskID, parentTaskID: row.parentTaskID, role: row.role, state: row.state, revisionKey: row.revisionKey, objective: row.objective, delivery: row.delivery }))
  result.rootGenerations = rootCalls; result.departmentGenerations = managerCalls; result.workerGenerations = workerCalls; result.evidencePath = evidence
} catch (error) { result.status = "failed"; result.error = String(error); if (rootSessionID) try { result.tasksAtFailure = await tasks(rootSessionID) } catch (readError) { result.tasksError = String(readError) }; throw error }
finally {
  result.requests = calls; result.routing = routes; result.fixtureErrors = errors
  try { result.cleanup = await qa.cleanup() } catch (error) { result.cleanupError = String(error); result.status = "failed" }
  server.stop(true)
  await writeFile(join(evidence, "receipt.json"), JSON.stringify(result, null, 2) + "\n")
}
if (result.status !== "passed") throw new Error(`Isolated objective QA did not pass; see ${evidence}/receipt.json`)
console.log(JSON.stringify({ status: result.status, version: result.version, rootGenerations: result.rootGenerations, departmentGenerations: result.departmentGenerations, workerGenerations: result.workerGenerations }))

// MODIFIED: probe anonymous admission and agent registration in isolated real OpenCode.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { isAbsolute, join, resolve } from "node:path"
import { harness } from "./momo-native-job-classification-harness"

const binary = process.env.MOMO_NATIVE_OPENCODE_BIN
assert(binary && isAbsolute(binary), "Use the actual OpenCode binary, not the launcher")
const entry = resolve(process.env.MOMO_NATIVE_PLUGIN_ENTRY ?? "dist/index.js")
const evidence = resolve(process.env.MOMO_NATIVE_EVIDENCE_DIR ?? ".omo/evidence/20261206-anonymous-zen")
const mode = process.argv[2]
assert(mode === "before" || mode === "after" || mode === "stock")
const sha = execFileSync("git", ["rev-parse", "--verify", `${process.env.MOMO_NATIVE_SOURCE_SHA ?? "HEAD"}^{commit}`], { encoding: "utf8" }).trim()
const modelID = "mimo-v2.6-flash-free"
const retired = "momo-catalog-researcher"
const retiredMarkdown = await readFile(`packages/omo-opencode/assets/native-agents/${retired}.md`, "utf8")
const retiredSystem = retiredMarkdown.split(/^---$/m)[2]?.trim()
const cases = mode === "stock" ? ["stock"] : ["stock", "exact", "endpoint", "model-endpoint", "transport", "canonical", "provider-alias", "arbitrary", "authenticated", "upgrade", "unowned", "edited"]
const receipt: Record<string, unknown> = {
  status: "failed", mode, sourceHEAD: sha, bundleSHA256: createHash("sha256").update(await readFile(entry)).digest("hex"),
  publicationProof: false, cases: [],
}
await mkdir(evidence, { recursive: true })
let manifests = 0, authenticatedLookups = 0, unexpectedRequests = 0
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
  const path = new URL(request.url).pathname
  if (path === "/manifest.json") manifests++
  else if (path === "/zen-models" && request.headers.get("authorization") === "Bearer local-fixture-only") {
    authenticatedLookups++
    return Response.json({ data: [{ id: modelID }] })
  }
  else unexpectedRequests++
  return new Response(null, { status: 503 })
} })
try {
  for (const scenario of cases) {
    const qa = await harness(binary, join(evidence, scenario), { skipLiveDatabase: true })
    try {
      const agentDir = join(qa.env.OPENCODE_CONFIG_DIR!, "agents")
      const agentFile = join(agentDir, `${retired}.md`)
      const custom = "---\ndescription: Local user agent\nmode: all\n---\nUser-owned QA fixture\n"
      const edited = `${retiredMarkdown}\nLocal QA customization.\n`
      if (scenario === "upgrade" || scenario === "unowned" || scenario === "edited") {
        await mkdir(agentDir, { recursive: true })
        await writeFile(agentFile, scenario === "unowned" ? custom : scenario === "edited" ? edited : retiredMarkdown)
      }
      const diagnostic = join(qa.root, "registry.json")
      const packageName = "@opencode/ai/providers/openai-compatible"
      const loopback = `http://127.0.0.1:${server.port}`
      const assignedID = scenario === "arbitrary" ? "unverified-qa-free" : modelID
      await writeFile(join(qa.plugin, "package.json"), JSON.stringify({ name: "momo-anonymous-zen-qa", type: "module", exports: "./index.js" }))
      await writeFile(join(qa.plugin, "index.js"), `import momo from ${JSON.stringify(entry)};
import {writeFileSync} from 'node:fs';
export default {id:'oh-my-openagent',async setup(ctx) {
const stage=${JSON.stringify(scenario)}, id=${JSON.stringify(assignedID)}, loopback=${JSON.stringify(loopback)};
const original=globalThis.fetch;
globalThis.fetch=Object.assign((input,init)=>{
 const target=new URL(typeof input==='string'?input:input instanceof URL?input.href:input.url);
 if(target.href==='https://raw.githubusercontent.com/furkanbora239/momo-model-catalog/model-catalog-v1/manifest.json')
   return original(loopback+'/manifest.json',init);
 if(stage==='authenticated'&&target.href==='https://opencode.ai/zen/v1/models')return original(loopback+'/zen-models',init);
 if(target.hostname==='127.0.0.1')return original(input,init);
 throw Error('QA blocked non-loopback request to '+target.origin);
},{preconnect:original.preconnect});
if(stage!=='stock') {
 await ctx.provider.transform(editor=>{
  for(const row of editor.list())editor.remove(row.provider.id);
  editor.add({info:{id:'opencode',canonical:stage==='provider-alias'?'other':'opencode',integrationID:'opencode',name:'Zen fixture',activation:'enabled',
    package:${JSON.stringify(packageName)},settings:{baseURL:['endpoint','authenticated'].includes(stage)?'https://opencode.ai/zen/v1':'https://opencode.ai/inference/openai/v1'}},
  models:[{id,modelID:id,providerID:'opencode',
    ...(stage==='transport'?{package:'aisdk:@ai-sdk/anthropic'}:{}),
    ...(stage==='model-endpoint'?{settings:{baseURL:'https://opencode.ai/zen/v1'}}:{}),
    name:id,capabilities:{tools:true,input:['text'],output:['text']},variants:[],time:{released:0},
    cost:[{input:0,output:0,cache:{read:0,write:0}}],status:'active',enabled:true,limit:{context:32000,output:4096}}]});
 });
 await ctx.provider.reload();
}
// OpenCode 2.4.5 rewrites this field from provider canonical data during registry
// reconciliation. Inject it only at the real runtime's model-list input boundary.
const modelList=async (...args)=>{
 const result=await ctx.model.list(...args);
 return stage==='canonical'?{...result,data:result.data.map(row=>row.id===id?{...row,canonical:'anthropic/'+id}:row)}:result;
};
const layer=({id,canonical,package:pkg,settings})=>({id,canonical,package:pkg,baseURL:settings?.baseURL,baseUrl:settings?.baseUrl});
const provider=(await ctx.provider.list()).data.find(row=>row.id==='opencode');
const models=(await modelList()).data.filter(row=>row.providerID==='opencode'&&[id,'nemotron-3.5-lightning-free','longcat-2.5-preview-free'].includes(row.id));
writeFileSync(${JSON.stringify(diagnostic)},JSON.stringify({
 provider:provider&&{...layer(provider),integrationID:provider.integrationID},
 connected:provider?.integrationID ? Boolean(await ctx.integration.connection.active(provider.integrationID)) : null,
 models:models.map(row=>({...layer(row),modelID:row.modelID,enabled:row.enabled,zeroPrice:row.cost.length>0&&row.cost.every(tier=>tier.input===0&&tier.output===0)}))
}));
let runtime=ctx;
if(stage==='canonical')runtime=Object.create(ctx,{model:{value:Object.create(ctx.model,{list:{value:modelList}})}});
if(stage==='authenticated'){
 const connection=Object.create(ctx.integration.connection,{
  active:{value:async id=>id==='opencode'?{type:'credential',id:'mocked-zen',label:'Local only',method:'key'}:undefined},
  resolve:{value:async()=>({type:'key',key:'local-fixture-only'})}
 });
 runtime=Object.create(ctx,{integration:{value:Object.create(ctx.integration,{connection:{value:connection}})}});
}
return momo.setup(runtime);
}};`)
      await writeFile(join(qa.env.OPENCODE_CONFIG_DIR!, "opencode.json"), JSON.stringify({ plugins: [`file:${qa.plugin}`] }))
      await writeFile(join(qa.env.OPENCODE_CONFIG_DIR!, "service.json"), JSON.stringify({ password: "local-qa" }))
      const client = await qa.start()
      const location = { directory: qa.project }
      const registry = JSON.parse(await readFile(diagnostic, "utf8"))
      const agents = await client.agent.list({ location })
      const researcher = agents.data.find(agent => agent.id === retired)
      const result: Record<string, unknown> = { scenario, registry, researcherVisible: researcher ? !researcher.hidden : false,
        researcherOwnedSystem: researcher?.system?.trim() === retiredSystem, researcherMode: researcher?.mode,
        researcherDescription: researcher?.description,
        canonicalInjectedAtRuntimeBoundary: scenario === "canonical" }
      ;(receipt.cases as unknown[]).push(result)
      receipt.version = (await client.server.info()).version
      assert.equal(registry.connected, false, "No integration credentials in this fixture")
      assert(registry.models.some((row: { id: string }) => row.id === assignedID), "Exercise a registered model")
      if (scenario === "canonical") assert.equal(registry.models[0].canonical, `anthropic/${modelID}`)
      if (scenario === "provider-alias") assert.equal(registry.provider.canonical, "other")
      if (scenario === "model-endpoint") {
        assert.equal(registry.provider.baseURL, "https://opencode.ai/inference/openai/v1")
        assert.equal(registry.models[0].baseURL, "https://opencode.ai/zen/v1")
      }
      const response = await client.rpc.call({ rpcID: "momo.native", method: "catalogSnapshot", input: {}, location }) as {
        output: { snapshot: { connectedProviders: string[]; models: { providerID: string; id: string; anonymousAccess?: boolean; inputPricePerMillion?: number }[] } }
      }
      const { models, connectedProviders } = response.output.snapshot
      const admitted = models.filter(row => row.providerID === "opencode").map(({ id, anonymousAccess, inputPricePerMillion }) => ({ id, anonymousAccess, inputPricePerMillion }))
      Object.assign(result, { admitted, connectedProviders })
      if (scenario === "stock") {
        assert(admitted.some(row => row.id === modelID && row.anonymousAccess && row.inputPricePerMillion === 0))
        if (mode !== "stock") assert.equal(result.researcherVisible, mode === "before")
        continue
      }
      const anonymous: boolean = ["exact", "upgrade", "unowned", "edited"].includes(scenario) ||
        mode === "before" && ["endpoint", "model-endpoint", "transport", "canonical", "authenticated"].includes(scenario)
      const authenticated = scenario === "authenticated"
      assert.deepEqual(admitted, anonymous ? [{ id: modelID, anonymousAccess: true, inputPricePerMillion: 0 }] :
        authenticated ? [{ id: modelID, anonymousAccess: undefined, inputPricePerMillion: undefined }] : [])
      assert.equal(connectedProviders.includes("opencode"), anonymous || authenticated)
      assert.equal(result.researcherVisible, mode === "before" || scenario === "unowned" || scenario === "edited")
      if (scenario === "unowned") assert.equal(await readFile(agentFile, "utf8"), custom)
      if (scenario === "edited") {
        result.editedFilePreserved = await readFile(agentFile, "utf8") === edited
        assert.equal(result.editedFilePreserved, mode === "after")
      }
      if (scenario === "upgrade") {
        const config = qa.env.OPENCODE_CONFIG_DIR!
        const archives = (await readdir(config)).filter(name => name.startsWith(".momo-retired-"))
        assert.equal(archives.length, mode === "after" ? 1 : 0)
        if (mode === "after") {
          assert(!await Bun.file(agentFile).exists())
          assert.equal(await readFile(join(config, archives[0]!, `${retired}.md`), "utf8"), retiredMarkdown)
          result.originalArchivedUnchanged = true
        } else assert.equal(await readFile(agentFile, "utf8"), retiredMarkdown)
      }
    } finally {
      const cleanup = await qa.cleanup()
      const result = (receipt.cases as Record<string, unknown>[]).find(row => row.scenario === scenario)
      if (result) Object.assign(result, { cleanup })
    }
  }
  assert(manifests > 0)
  assert.equal(unexpectedRequests, 0)
  if (mode !== "stock") assert.equal(authenticatedLookups, 1)
  receipt.status = "passed"
} finally {
  server.stop(true)
  Object.assign(receipt, { manifests, authenticatedLookups, unexpectedRequests })
  await writeFile(join(evidence, "receipt.json"), JSON.stringify(receipt, null, 2))
}

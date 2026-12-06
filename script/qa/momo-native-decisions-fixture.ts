// MODIFIED: Decisions-only hermetic fixture. Never persists credential values to evidence.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import { contractFixture, contractResponse, type ContractRequest } from "./momo-native-tool-contract-fixture"

export const integrationID = "momo-openai-decisions"
export const officialURL = "https://api.openai.com/v1/decisions"
export const secret = () => "sk-qa-" + crypto.randomUUID()

export function assertLoopbackOnly() {
  const links = execFileSync("ip", ["-o", "link", "show"], { encoding: "utf8" }).trim().split("\n")
  assert(links.length === 1 && /^\d+: lo: .*<[^>]*UP/.test(links[0]!), "Run in a fresh user/network namespace with only loopback up")
}

export function leakCheck(secrets: readonly string[]) {
  return (surface: string, value: unknown) => {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value) ?? "")
    assert(!secrets.some(key => bytes.includes(key)), `Synthetic credential leaked on ${surface}`)
  }
}

export async function scanNativeArtifacts(root: string, inspect: ReturnType<typeof leakCheck>) {
  const hit: string[] = []
  async function walk(dir: string) {
    for (const file of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, file.name)
      if (file.isDirectory()) await walk(path)
      else if (file.isFile() && (/routing-(?:profiles\.json|ledger\.jsonl)$/.test(path) || /\/log\//.test(path))) {
        inspect(path.substring(root.length + 1), await readFile(path))
        hit.push(path.substring(root.length + 1))
      }
    }
  }
  await walk(root)
  return hit.sort()
}

export function mockDecisions(expected: Map<string, { key: string; label: string; reject?: boolean }>) {
  const counts = { worker: 0, root: 0, jev: 0, unexpected: 0, preflight: 0 }
  const attempts: { prompt: string; account: string; headerMatched: boolean; status: number }[] = []
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    try {
      const path = new URL(request.url).pathname
      if (request.method === "GET" && path === "/contract/v1/models") return Response.json({ data: ["root", "worker", "advisor"].map(id => ({ id })) })
      if (path.startsWith("/jev/")) { counts.jev++; return new Response(null, { status: 500 }) }
      if (request.method === "POST" && path === "/v1/decisions") {
        const body = await request.json() as { model: string; input: string; questions: { type: string; name: string; choices: { value: string; description: string }[] }[] }
        const { prompt } = JSON.parse(body.input) as { prompt: string }
        const stage = expected.get(prompt)
        const headerMatched = !!stage && request.headers.get("authorization") === `Bearer ${stage.key}`
        const status = !headerMatched || stage?.reject ? 401 : 200
        attempts.push({ prompt, account: stage?.label ?? "unexpected", headerMatched, status })
        if (status === 401) return Response.json({ error: { message: `Simulated upstream echo: ${request.headers.get("authorization")}` } }, { status })
        assert.equal(body.model, "gpt-6-luna")
        const q = body.questions[0]!
        assert(q.type === "choice" && q.name === "route")
        const target = q.choices.find(c => c.description.includes("Direct implementation worker") && c.description.includes("contract/worker"))
        assert(target)
        return Response.json({ model: body.model, answers: [{ type: "choice", name: q.name, choice: target.value, confidence: 0.96, probabilities: q.choices.map(c => ({ value: c.value, probability: c === target ? 1 : 0 })) }], usage: { input_tokens: 200, output_tokens: 5 } })
      }
      assert.equal(path, "/contract/v1/chat/completions")
      const body = await request.json() as ContractRequest & { stream?: boolean }
      if (JSON.stringify(body.messages).includes("DECISIONS_QA_GENERATE_PREFLIGHT")) {
        counts.preflight++
        if (body.stream) return contractResponse(body.model, { text: "DECISIONS_QA_PREFLIGHT_OK" })
        return Response.json({ id: "fixture", object: "chat.completion", created: 1, model: body.model, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "DECISIONS_QA_PREFLIGHT_OK" } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
      }
      if (body.model === "worker") { counts.worker++; return contractResponse(body.model, { text: "DECISIONS_QA_WORKER_DONE" }) }
      assert.equal(body.model, "root")
      counts.root++
      const name = JSON.stringify(body.messages).match(/DECISIONS_QA_ROUTE_([A-Z_]+)/)?.[1]
      if (name && body.tools?.some(tool => tool.function?.name === "execute") && !body.messages.some(m => m.role === "tool")) {
        return contractResponse(body.model, { code: `return await tools.momo_task({ action: "create", prompt: ${JSON.stringify("QA_" + name)}, view: "brief" });` })
      }
      return contractResponse(body.model, { text: "DECISIONS_QA_ROOT_READY" })
    } catch {
      counts.unexpected++
      return Response.json({ error: { message: "Invalid fixture request" } }, { status: 500 })
    }
  } })
  return { server, url: `http://127.0.0.1:${server.port}`, counts, attempts }
}

export function fixture(entry: string, url: string) {
  return contractFixture(entry, url)
    .replace("editor.remove(row.provider.id);", "if (row.provider.id !== 'openai') editor.remove(row.provider.id);")
    .replace("modelID:id,providerID:", 'modelID:id,type:"chat",providerID:')
    .replace("return momo.setup(ctx)", `
      const upstream=globalThis.fetch
      globalThis.fetch=Object.assign((input,init)=>{
        const target=typeof input==='string'?input:input instanceof URL?input.href:input.url
        if(target===${JSON.stringify(officialURL)})return upstream(${JSON.stringify(url + "/v1/decisions")},init)
        const u=new URL(target)
        if(u.hostname==='127.0.0.1')return upstream(input,init)
        if(target==='https://models.dev/api.json')return upstream(input,init)
        console.warn('Decisions QA blocked non-fixture fetch: '+u.origin)
        throw new Error('Blocked non-fixture fetch: '+u.origin)
      },{preconnect:upstream.preconnect})
      const {z}=await import(${JSON.stringify(Bun.resolveSync("zod", import.meta.dir))})
      const transportOnly=process.env.MOMO_QA_TRANSPORT_ONLY==='1'
      await ctx.rpc.register({id:'qa.decisions',methods:{
        active:{input:z.strictObject({integrationID:z.string()}),output:z.object({connection:z.unknown()})},
        ...(transportOnly?{createTask:{input:z.strictObject({sessionID:z.string(),prompt:z.string().regex(/^QA_[A-Z_]+$/)}),output:z.object({}).passthrough()}}:{}),
      },events:{}},{
        async active({integrationID}){return {connection:(await ctx.integration.connection.active(integrationID))??null}},
        ...(transportOnly?{async createTask({sessionID,prompt}){
          const session=await ctx.session.get({sessionID})
          if(session.agent!=='momo-orchestrator')throw new Error('Transport probe requires a real fixture orchestrator session')
          const tool=(await ctx.tool.list()).find(definition=>definition.id==='momo_task')
          if(!tool)throw new Error('Production task callback was not registered')
          const output=await tool.execute({action:'create',prompt,view:'brief'},{agent:session.agent,sessionID})
          const value=typeof output==='string'?output:output.content
          if(!value)throw new Error('Unexpected production tool result shape')
          return JSON.parse(value)
        }}:{}),
      })
      if(process.env.MOMO_QA_ENABLE_DECISIONS==='1')return momo.setup(ctx)`)
}

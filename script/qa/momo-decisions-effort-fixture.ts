// MODIFIED: exact Decisions transport interception and native chat request observation.
import assert from "node:assert/strict"
import { fixture } from "./momo-native-decisions-fixture"
import { contractResponse, type ContractRequest } from "./momo-native-tool-contract-fixture"

const cosmetic = { id: "terse", body: { temperature: 0.2 } }
const effort = (id: string) => ({ id, settings: { reasoningEffort: id } })
export const variants = { root: [effort("medium")], worker: [effort("low"), cosmetic, effort("high")], advisor: [cosmetic] }
export function plugin(entry: string, url: string) {
  const base = fixture(entry, url)
  assert(base.includes("variants:[]") && base.includes("aisdk:@ai-sdk/openai-compatible"))
  return base.replace("variants:[]", `variants:(${JSON.stringify(variants)})[id]`)
    .replace("aisdk:@ai-sdk/openai-compatible", "@opencode/ai/providers/openai/chat")
}

interface Question { type: string; name: string; choices: { value: string; description?: string }[] }
export function merchant(key: string) {
  let mode = "", target = ""
  const errors: string[] = []
  const decisions: { mode: string; question: Question; choice?: string; status?: number }[] = []
  const children: { mode: string; model: string; reasoning_effort?: unknown; marker: boolean }[] = []
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    try {
      const path = new URL(req.url).pathname
      if (path === "/contract/v1/models" && req.method === "GET") return Response.json({ data: Object.keys(variants).map(id => ({ id })) })
      assert.equal(req.method, "POST")
      if (path === "/v1/decisions") {
        assert.equal(req.headers.get("authorization"), "Bearer " + key)
        const { model, questions, input } = await req.json() as { model: string; questions: Question[]; input: string }
        assert.equal(model, "gpt-6-luna")
        assert.equal(questions.length, 1)
        const q = questions[0]!
        const event: typeof decisions[number] = { mode, question: q }
        decisions.push(event)
        assert.equal(q.type, "choice")
        const route = q.name === "route"
        const level = mode === "HIGH" ? "high" : "low"
        const nativeChoice = (c: Question["choices"][number], id: string) =>
          c.value === id || new RegExp(`\\b${id}\\b`, "i").test(c.description ?? "")
        if (!route) {
          assert.equal(q.name, "effort")
          assert.deepEqual(JSON.parse(input).model, { providerID: "contract", id: target })
          assert.deepEqual(q.choices.map(c => c.value).sort(), ["default", "high", "low"])
          if (mode === "REJECT") { event.status = 403; return Response.json({ error: "denied" }, { status: 403 }) }
        }
        const selected = q.choices.find(c => route ? c.description?.includes("Direct implementation worker") && c.description.includes(`contract/${target}`) : nativeChoice(c, level))
        assert(selected, "No fixture selection in received question")
        event.choice = !route && mode === "INVALID" ? "not-offered" : !route && mode === "DEFAULT" ? "default" : selected.value
        event.status = 200
        return Response.json({ model, answers: [{ type: "choice", name: q.name, choice: event.choice,
          confidence: !route && mode === "UNCERTAIN" ? 0.4 : 1,
          probabilities: q.choices.map(c => ({ value: c.value, probability: Number(c.value === (mode === "INVALID" ? selected.value : event.choice)) })) }],
          usage: { input_tokens: route ? 17 : 13, output_tokens: route ? 5 : 3 } })
      }
      assert.equal(path, "/contract/v1/chat/completions")
      const body = await req.json() as ContractRequest & { reasoning_effort?: unknown }
      const marker = JSON.stringify(body.messages).match(/EFFORT_ROUTE_(PLAIN|LOW|HIGH|REJECT|UNCERTAIN|INVALID|DEFAULT)/)?.[1]
      if (body.model === "root" && marker && body.tools?.some(t => t.function?.name === "execute") && !body.messages.some(m => m.role === "tool")) {
        return contractResponse("root", { code: `return JSON.parse(await tools.momo_task({action:"create",prompt:"QA_${marker}",view:"brief"}));` })
      }
      if (body.model !== "root") children.push({ mode, model: body.model, ...("reasoning_effort" in body && { reasoning_effort: body.reasoning_effort }),
        marker: JSON.stringify(body.messages).includes(`QA_${mode}`) })
      return contractResponse(body.model, { text: "Fixture complete." })
    } catch (error) { errors.push(String(error)); return Response.json({ error: "Fixture contract mismatch" }, { status: 400 }) }
  } })
  return { server, errors, decisions, children, url: `http://127.0.0.1:${server.port}`, select(m: string, t: string) { mode = m; target = t } }
}

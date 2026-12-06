import { expect, test } from "bun:test"
import type { NativeJevRequest, NativeModelFacts } from "../native-routing/types"
import { createRoutingAssistant } from "./routing-assistant"

const worker: NativeModelFacts = { providerID: "fixture", id: "worker", available: true, toolCall: true }
const executor: NativeModelFacts = { providerID: "fixture", id: "executor", available: true, toolCall: true }
const candidates: NativeJevRequest["candidates"] = [
  { role: "worker", model: worker, facts: worker, knowledge: { model: worker, known: true } },
  { role: "executor", model: executor, facts: executor, knowledge: { model: executor, known: true } },
]
const request: NativeJevRequest = {
  decisionId: "decision-root",
  input: { prompt: "Run a pilot, evaluate weak results, correct them, and repeat the experiment", parentRole: "orchestrator", rootSessionID: "root", parentSessionID: "root", kind: "task" },
  allowedRoles: ["worker", "executor"], candidates, knowledge: [], outcomes: [], instructions: "",
}

test("chat routing records a whole-objective department decision before selecting a candidate", async () => {
  const assistant = createRoutingAssistant(async () => [worker, executor], async () => JSON.stringify({ topology: "department", topologyConfidence: 0.9, topologyReason: "Several dependent phases", model: 1, role: "executor", reason: "Can coordinate" }), () => true)
  expect(await assistant.choose(worker, request)).toMatchObject({ candidate: candidates[1], topology: "department", topologyConfidence: 0.9, topologyRationale: "Several dependent phases" })
})

test("an uncertain candidate retains the explicit topology for caller choice", async () => {
  const assistant = createRoutingAssistant(async () => [worker, executor], async () => JSON.stringify({ topology: "department", topologyConfidence: 0.3, topologyReason: "Dependent phases", model: null, reason: "Model uncertain" }), () => true)
  expect(await assistant.choose(worker, request)).toEqual({ topology: "department", topologyConfidence: 0.3, topologyRationale: "Dependent phases", rationale: "Model uncertain" })
})

test("child work can use the existing candidate decision without a new topology", async () => {
  const assistant = createRoutingAssistant(async () => [worker, executor], async () => JSON.stringify({ model: 0, role: "worker", reason: "Bounded task" }), () => true)
  const child = { ...request, input: { ...request.input, parentSessionID: "department", parentRole: "executor" } }
  expect(await assistant.choose(worker, child)).toMatchObject({ candidate: candidates[0], rationale: "Bounded task" })
})

import { describe, expect, test } from "bun:test"
import { createNativeJevBackend, NativeJevRequestError } from "./jev-adapter"
import { createNativeRouter } from "./router"
import { topologyFromFailure } from "./topology-failure"
import type { NativeCandidate, NativeJevHttpAttempt, NativeJevRequest, NativeLedgerRecord } from "./types"
import { NativeJevAdmissionError, type JevQuestionSet } from "@oh-my-opencode/decision-core"
import { NATIVE_JEV_WIRE_BYTES } from "./jev-routing-wire"

function request(models: number, roles = ["planner", "executor", "reviewer", "worker", "explore", "librarian", "research", "catalog-researcher"] as NativeCandidate["role"][]): NativeJevRequest {
  const candidates = roles.flatMap((role) => Array.from({ length: models }, (_, index): NativeCandidate => {
    const model = { providerID: "fixture", id: `model-${index}` }
    return { role, model, facts: { ...model, available: true, toolCall: true, inputPricePerMillion: index }, knowledge: { model, known: true, summary: `facts-${index}` } }
  }))
  return { decisionId: "boundary", input: { prompt: "boundary task", parentRole: roles.includes("planner") ? "orchestrator" : "planner", rootSessionID: "root", parentSessionID: "parent", kind: "task" }, allowedRoles: roles, candidates, knowledge: [], outcomes: [], instructions: "route" }
}

function fixture(preferredRole: string, target: number, lowStage?: string, malformedStage?: string, assess?: (state: string) => unknown) {
  const calls: { questions: JevQuestionSet; state: string }[] = []
  const backend = createNativeJevBackend({ session: "fixture", getApiKey: () => "fixture-key", maxAttempts: 1,
    postJson: async (_url, _headers, body) => {
      const payload = body as { questions: JevQuestionSet; state: string }
      expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(NATIVE_JEV_WIRE_BYTES)
      calls.push(payload)
      const answers = Object.fromEntries(Object.entries(payload.questions).map(([name, question]) => {
        if (question.type !== "choice") throw new Error("expected choice")
        if (name === "modelAdequacy" && assess) return [name, assess(payload.state)]
        const entries = Object.entries(question.criteria)
        if (entries.length > 60) throw new Error(`Too many choices: ${entries.length}`)
        let choice = name === "role" ? preferredRole : name === "topology" ? ["planner", "executor", "reviewer"].includes(preferredRole) ? "department" : "direct" : `worker|fixture/model-${target}`
        if (name === "candidate") choice = entries.find(([key]) => key.endsWith(`${preferredRole}|fixture/model-${target}`))?.[0] ?? entries[0]![0]
        if (name === "modelAdequacy") choice = "adequate"
        if (name === malformedStage) choice = "outside-eligible-set"
        return [name, { type: "choice", choice, confidence: name === lowStage ? 0.2 : 0.99, probabilities: { [choice]: 1 } }]
      }))
      return { status: 200, body: { answers, usage: { input_tokens: 100, output_tokens: 5 } } }
    },
  })
  return { backend, calls }
}

describe("Jev choice boundary", () => {
  for (const [models, roles, selectedRole] of [
    [53, undefined, "worker"],
    [53, ["worker", "explore", "librarian", "research", "catalog-researcher"], "worker"],
    [53, undefined, "planner"],
    [60, ["worker"], "worker"],
    [61, ["worker"], "worker"],
    [401, ["worker"], "worker"],
  ] as const) {
    test(`preserves ${models} eligible models for ${selectedRole} with bounded real transport questions`, async () => {
      const input = request(models, roles ? [...roles] : undefined)
      const target = models - 1
      const { backend, calls } = fixture(selectedRole, target)
      const answer = await backend.choose(input)
      expect(answer.model.id).toBe(`model-${target}`)
      expect(answer.role).toBe(selectedRole)
      expect(answer.lane).toBe(selectedRole === "planner" ? "department" : "direct")
      expect(answer.confidence).toBe(0.99)
      expect(answer.probabilities).toEqual({ [`${selectedRole}|fixture/model-${target}`]: 1 })
      expect(calls.flatMap(call => Object.keys(call.questions)).filter(name => name === "modelAdequacy")).toEqual(["modelAdequacy"])
      expect(answer.usage?.inputTokens).toBe(calls.length * 100)
      expect(answer.usage?.costUsd).toBeCloseTo(calls.length * 0.0000042)
      const sizes = calls.flatMap(call => call.questions.candidate?.type === "choice" ? [Object.keys(call.questions.candidate.criteria).length] : [])
      if (models === 60) expect(sizes).toEqual([60])
      if (models === 61) expect(sizes).toEqual([60, 1, 2])
      const delivered = calls.flatMap(call => call.questions.candidate?.type === "choice" ? Object.entries(call.questions.candidate.criteria) : [])
      expect(new Set(delivered.map(([key]) => key.split("|")[1])).size).toBe(models)
      const row = delivered.find(([key]) => key.endsWith(`|fixture/model-${target}`))
      expect(JSON.parse(row![1]).knowledge.summary).toBe(`facts-${target}`)
    })
  }

  for (const models of [3, 64]) {
    test(`${models} models: one candidate-specific veto on the active route`, async () => {
      const input = request(models)
      const facts = input.candidates.filter(candidate => candidate.role === "worker").map(candidate => candidate.facts)
      const brief = { prompt: "read a scanned receipt", scope: "image input", acceptance: "transcribe totals" }
      const choice = (verdict: string, confidence = 0.98, probabilities = { [verdict]: 1 }) => ({ type: "choice", choice: verdict, confidence, probabilities })
      for (const scenario of [
        { target: 1, assessment: choice("adequate", 0.75), selected: true },
        { target: 1, assessment: choice("adequate", 0.749), reason: "confidence" },
        { target: 1, assessment: { type: "choice", choice: "adequate", probabilities: { adequate: 1 } }, reason: "no affirmative confidence", threshold: 0 },
        { target: 1, assessment: choice("adequate"), lowStage: "candidate", reason: "confidence" },
        { target: 0, assessment: choice("unknown"), reason: "adequacy is unknown", threshold: 0 },
        { target: 1, assessment: choice("inadequate"), reason: "adequacy is inadequate" },
        { target: 1, assessment: choice("adequate", 0.99, { adequate: 0, unknown: 1 }), reason: "Contradictory" },
        { target: 1, assessment: choice("adequate", 0.99, { adequate: 0.1, unknown: 0.9 }), reason: "Contradictory" },
        { target: 1, assessment: choice("adequate", 0.99, { adequate: 0.2 }), reason: "malformed" },
        { target: 1, assessment: choice("adequate", 0.99, { adequate: 0.9, foreign: 0.1 }), reason: "malformed" },
        { target: 1, assessment: null, reason: "transport error" },
        { target: 1, assessment: choice("adequate"), revoke: true, reason: "ineligible" },
        { target: 1, assessment: choice("adequate"), scriptError: true, reason: "transport error" },
      ]) {
        let revoked = false
        const { backend, calls } = fixture("worker", scenario.target, scenario.lowStage, undefined, () => {
          revoked = scenario.revoke === true
          if (scenario.scriptError) throw new Error("mock assessment script failed")
          return scenario.assessment
        })
        const router = createNativeRouter({ jev: backend, catalog: { listAvailable: () => facts }, pool: { isAllowed: model => !revoked || model.id !== "model-1" },
          knowledge: { get: model => model.id === "model-1" ? { model, known: true, summary: "supports scanned receipts" } : { model, known: false } },
          outcomes: { list: () => [] }, config: { disableCatalogResearch: true, confidenceThreshold: scenario.threshold },
          store: { load: async () => [], append: async () => undefined, exportLines: async () => [] },
        })
        const result = await router.route({ ...input.input, ...brief, topology: "direct" })
        const stages = calls.flatMap(call => Object.keys(call.questions))
        expect(stages).toEqual(models === 3 ? ["role", "candidate", "modelAdequacy"] : ["role", "candidate", "candidate", "candidate", "modelAdequacy"])
        const target = `worker|fixture/model-${scenario.target}`
        const preference = calls.at(-2)?.questions.candidate
        if (preference?.type !== "choice") throw new Error("missing candidate choice")
        const row = JSON.parse(Object.entries(preference.criteria).find(([key]) => key.endsWith(target))![1])
        expect(JSON.parse(calls.at(-1)!.state)).toMatchObject({ brief, role: "worker", selectedCandidate: row })
        expect(row.knowledge).toEqual(scenario.target === 0 ? undefined : expect.objectContaining({ summary: "supports scanned receipts" }))
        if (scenario.selected) expect(result).toMatchObject({ kind: "selected", role: "worker", model: { id: "model-1" }, topology: "direct" })
        else {
          expect(result.kind).toBe("awaiting_selection")
          if (result.kind !== "awaiting_selection") throw new Error("missing caller options")
          expect(result.reason).toContain(scenario.reason!)
          expect(result.topology).toBe("direct")
          if (scenario.revoke) expect(result.candidates.some(candidate => candidate.model.id === "model-1")).toBe(false)
        }
      }
    })
  }

  for (const count of [60, 61]) {
    test(`no adequacy call for an invalid finalist in a ${count}-candidate menu`, async () => {
      const { backend, calls } = fixture("worker", 0, undefined, "candidate")
      await expect(backend.choose(request(count, ["worker"]))).rejects.toThrow("malformed Jev candidate response")
      expect(calls.flatMap(call => Object.keys(call.questions))).toEqual(["candidate"])
    })

    for (const sent of [false, true]) test(`${count} candidates: adequacy ${sent ? "transport loss" : "admission denial"} retains topology and audited usage`, async () => {
      const stages: string[] = []
      const recorded: NativeJevHttpAttempt[] = []
      const backend = createNativeJevBackend({
        session: "fixture", getApiKey: () => "fixture-key", maxAttempts: 1,
        postJson: async (_url, _headers, body) => {
          const { questions } = body as { questions: JevQuestionSet }
          const [stage] = Object.keys(questions)
          if (!stage) throw new Error("missing stage")
          stages.push(stage)
          if (stage === "modelAdequacy") throw new Error("fixture response lost after send")
          const question = questions[stage]
          if (question?.type !== "choice") throw new Error("missing choices")
          const choice = Object.keys(question.criteria)[0]!
          return { status: 200, body: { answers: { [stage]: { type: "choice", choice, confidence: 0.9, probabilities: { [choice]: 1 } } }, usage: { input_tokens: 100, output_tokens: 5 } } }
        },
      })
      const fixtureRequest = request(count, ["worker"])
      const ranking = count === 60 ? ["candidate"] : ["candidate", "candidate", "candidate"]
      let admissions = 0
      let failure: unknown
      try {
        await backend.choose({ ...fixtureRequest, input: { ...fixtureRequest.input, parentRole: "orchestrator", topology: "direct" } }, {
          beforeRequest: () => {
            if (++admissions > ranking.length && !sent) throw new NativeJevAdmissionError("assessment denied")
          },
          recordAttempt: attempt => { recorded.push(attempt) },
        })
      } catch (error) { failure = error }
      if (!(failure instanceof NativeJevRequestError)) throw new Error("expected audited adequacy failure")
      expect(admissions).toBe(ranking.length + 1)
      expect(stages).toEqual(sent ? [...ranking, "modelAdequacy"] : ranking)
      expect(recorded).toHaveLength(stages.length)
      expect(failure.attempts).toEqual(recorded)
      expect(failure.admissionDenied).toBe(!sent)
      expect(failure.usage?.inputTokens).toBe(ranking.length * 100)
      if (sent) expect(failure.usage?.costUsd).toBeUndefined()
      else expect(failure.usage?.costUsd).toBeCloseTo(ranking.length * 0.0000042, 12)
      expect(topologyFromFailure(failure)).toMatchObject({ lane: "direct", confidence: 1 })
    })
  }

  test("weak role confidence remains explicit caller selection with full eligibility recorded", async () => {
    const input = request(53)
    const { backend } = fixture("worker", 52, "role")
    const rows: NativeLedgerRecord[] = []
    const router = createNativeRouter({ jev: backend, catalog: { listAvailable: () => input.candidates.filter((candidate) => candidate.role === "worker").map((candidate) => candidate.facts) }, pool: { isAllowed: () => true }, knowledge: { get: (model) => ({ model, known: true }) }, outcomes: { list: () => [] }, store: { load: async () => [], append: async (row) => { rows.push(row) }, exportLines: async () => rows.map((row) => JSON.stringify(row)) } })
    const result = await router.route(input.input)
    expect(result.kind).toBe("awaiting_selection")
    if (result.kind !== "awaiting_selection") throw new Error("expected caller selection")
    expect(result.candidates.length).toBeGreaterThan(0)
    const decision = rows.find((row) => row.type === "decision")
    expect(decision?.type === "decision" ? decision.request.candidates.length : 0).toBe(424)
    expect(result.reason).toContain("confidence")
  })

  test("second-stage admission denial preserves first-stage input billing without retry", async () => {
    let guards = 0
    let http = 0
    const backend = createNativeJevBackend({ session: "fixture", getApiKey: () => "fixture", maxAttempts: 5, beforeRequest: () => { guards += 1; if (guards > 1) throw new NativeJevAdmissionError("fixture integration became inactive") }, postJson: async () => { http += 1; return { status: 200, body: { answers: { topology: { type: "choice", choice: "direct", confidence: 1, probabilities: { direct: 1 } } }, usage: { input_tokens: 13, output_tokens: 5 } } } } })
    let failure: unknown
    try { await backend.choose(request(53)) } catch (error) { failure = error }
    if (!(failure instanceof NativeJevRequestError)) throw new Error("Expected native audit error")
    expect(failure.notSent).toBe(false)
    expect(failure.admissionDenied).toBe(true)
    expect(failure.attempts).toHaveLength(1)
    expect(failure.usage?.inputTokens).toBe(13)
    expect(failure.usage?.costUsd).toBe(13 * 0.042 / 1_000_000)
    expect(guards).toBe(2)
    expect(http).toBe(1)
  })

  for (const lost of ["transport", "http"] as const) test(`later ${lost} attempt without receipt keeps total cost unknown`, async () => {
    let http = 0
    const backend = createNativeJevBackend({ session: "fixture", getApiKey: () => "fixture", maxAttempts: 1, postJson: async () => {
      http += 1
      if (http > 1) {
        if (lost === "transport") throw new Error("fixture response lost after send")
        return { status: 400, body: { error: "fixture missing receipt" } }
      }
      return { status: 200, body: { answers: { topology: { type: "choice", choice: "direct", confidence: 1, probabilities: { direct: 1 } } }, usage: { input_tokens: 13, output_tokens: 5 } } }
    } })
    let failure: unknown
    try { await backend.choose(request(53)) } catch (error) { failure = error }
    if (!(failure instanceof NativeJevRequestError)) throw new Error("Expected audited error")
    expect(failure.notSent).toBe(false)
    expect(failure.attempts).toHaveLength(2)
    expect(failure.usage?.inputTokens).toBe(13)
    expect(failure.usage?.outputTokens).toBe(5)
    expect(failure.usage?.costUsd).toBeUndefined()
  })

  test("HTTP usage survives decoder failure without accepting malformed selection", async () => {
    const backend = createNativeJevBackend({ session: "fixture", getApiKey: () => "fixture-key", maxAttempts: 1, postJson: async () => ({ status: 200, body: { answers: { candidate: null }, usage: { input_tokens: 123, output_tokens: 4 } } }) })
    let failure: unknown
    try { await backend.choose(request(1, ["worker"])) } catch (error) { failure = error }
    expect(failure).toBeInstanceOf(NativeJevRequestError)
    if (!(failure instanceof NativeJevRequestError)) throw new Error("expected decoder failure")
    expect(failure.usage?.inputTokens).toBe(123)
    expect(failure.usage?.outputTokens).toBe(4)
    expect(failure.usage?.costUsd).toBeCloseTo(123 * 0.042 / 1_000_000)
  })

  test("only reported input tokens determine Jev cost regardless of output size", async () => {
    const costs: number[] = []
    for (const outputTokens of [1, 100_000_000]) {
      const backend = createNativeJevBackend({ session: "fixture", getApiKey: () => "fixture-key", maxAttempts: 1, postJson: async () => ({ status: 200, body: { answers: { candidate: { type: "choice", choice: "worker|fixture/model-0", confidence: 1, probabilities: { "worker|fixture/model-0": 1 } }, modelAdequacy: { type: "choice", choice: "adequate", confidence: 1, probabilities: { adequate: 1 } } }, usage: { input_tokens: 123, output_tokens: outputTokens } } }) })
      const selected = await backend.choose(request(1, ["worker"]))
      expect(selected.usage?.outputTokens).toBe(outputTokens * 2)
      expect(selected.usage?.costUsd).toBe(246 * 0.042 / 1_000_000)
      costs.push(selected.usage!.costUsd!)
    }
    expect(costs[0]).toBe(costs[1])
  })

  test("partial error response usage keeps unreported input and price unknown", async () => {
    const backend = createNativeJevBackend({ session: "fixture", getApiKey: () => "fixture-key", maxAttempts: 1, postJson: async () => ({ status: 400, body: { error: "fixture", usage: { output_tokens: 4 } } }) })
    let failure: unknown
    try { await backend.choose(request(1, ["worker"])) } catch (error) { failure = error }
    if (!(failure instanceof NativeJevRequestError)) throw new Error("Expected audited failure")
    expect(failure.usage?.inputTokens).toBeUndefined()
    expect(failure.usage?.outputTokens).toBe(4)
    expect(failure.usage?.costUsd).toBeUndefined()
  })

  test("unknown HTTP usage never becomes an invented zero bill", async () => {
    const backend = createNativeJevBackend({ session: "fixture", getApiKey: () => "fixture-key", maxAttempts: 1, postJson: async () => ({ status: 200, body: { answers: { candidate: { type: "choice", choice: "worker|fixture/model-0", confidence: 1, probabilities: { "worker|fixture/model-0": 1 } }, modelAdequacy: { type: "choice", choice: "adequate", confidence: 1, probabilities: { adequate: 1 } } } } }) })
    const selected = await backend.choose(request(1, ["worker"]))
    expect(selected.usage?.costUsd).toBeUndefined()
    expect(selected.usage?.inputTokens).toBeUndefined()
    expect(selected.usage?.outputTokens).toBeUndefined()
  })

  test("retains paid usage when a later stage returns malformed selection", async () => {
    const { backend, calls } = fixture("worker", 60, undefined, "candidate")
    let failure: unknown
    try { await backend.choose(request(61)) } catch (error) { failure = error }
    expect(failure).toBeInstanceOf(NativeJevRequestError)
    if (!(failure instanceof NativeJevRequestError)) throw new Error("expected audited failure")
    expect(failure.usage?.inputTokens).toBe(300)
    expect(failure.usage?.costUsd).toBeCloseTo(0.0000126)
    expect(calls.every((call) => !Object.hasOwn(JSON.parse(call.state), "candidates"))).toBe(true)
  })

  for (const stage of ["role", "candidate"] as const) test(`malformed ${stage} aborts before the next paid stage`, async () => {
    const { backend, calls } = fixture("worker", 255, undefined, stage)
    await expect(backend.choose(request(61))).rejects.toThrow(`malformed Jev ${stage} response`)
    expect(calls).toHaveLength(stage === "role" ? 2 : 3)
  })
})

test("final model criteria retain bounded published model evidence without duplicating source prices", async () => {
  const { candidateCriteria } = await import("./jev-staged-selection")
  const candidate = request(1, ["worker"]).candidates[0]!
  const enriched: NativeCandidate = { ...candidate, facts: {
    ...candidate.facts,
    displayName: "SDK display name", family: "SDK family", canonical: "provider/canonical", inputModalities: ["text", "image"], outputModalities: ["text"],
    published: { source: "https://models.dev/api.json", name: "Published name", description: "d".repeat(2000), family: "Published family", reasoning: true },
    referencePrice: { kind: "public-api-reference", currency: "USD", inputPerMillion: 2.5, outputPerMillion: 7, source: "", revision: "a".repeat(40), asOf: "2026-01-01", checkedAt: Date.now() },
  } }
  const criteria = JSON.parse(Object.values(candidateCriteria([enriched]))[0]!)
  expect(criteria).toMatchObject({ displayName: "SDK display name", family: "SDK family", canonical: "provider/canonical", published: { source: "https://models.dev/api.json", name: "Published name", family: "Published family", reasoning: true }, pricesPerMillion: { input: 0, output: "unknown" } })
  expect(criteria.inputModalities).toEqual(["text", "image"])
  expect(criteria.referencePrice).toMatchObject({ inputPerMillion: 2.5, outputPerMillion: 7, stale: false })
  expect(criteria.outputModalities).toEqual(["text"])
  expect(criteria.published.description).toHaveLength(1600)
  expect(Object.keys(criteria.published).sort()).toEqual(["description", "family", "name", "reasoning", "source"])
  const untrusted = { ...enriched, facts: { ...enriched.facts, published: { source: "unverified", description: "unsupported" } } }
  expect(JSON.parse(Object.values(candidateCriteria([untrusted]))[0]!).published).toBeUndefined()
})

test("noisy escaped multibyte facts trigger size-based recursive batching without losing eligible models", async () => {
  const input = request(50, ["worker"])
  const noisy = '猫"\\'.repeat(2_000)
  const candidates = input.candidates.map(row => ({
    ...row, facts: { ...row.facts, displayName: noisy, canonical: noisy, family: noisy,
      published: { source: "https://models.dev/api.json", description: noisy } },
    knowledge: { ...row.knowledge, summary: noisy, strengths: [noisy, noisy], limitations: [noisy, noisy] },
  }))
  const { backend, calls } = fixture("worker", 49)
  const prompt = "Keep this objective intact.\n" + "a".repeat(5_600)
  expect((await backend.choose({ ...input, candidates, input: { ...input.input, prompt } })).model.id).toBe("model-49")
  const menus = calls.flatMap(call => call.questions.candidate?.type === "choice" ? [Object.keys(call.questions.candidate.criteria)] : [])
  const rounds = new Map<string, string[][]>()
  for (const menu of menus) {
    const round = menu[0]!.split(":")[1]!
    rounds.set(round, [...(rounds.get(round) ?? []), menu])
  }
  expect(rounds.size).toBeGreaterThan(2)
  expect(rounds.get("0")!.flat()).toHaveLength(50)
  expect(new Set(rounds.get("0")!.flat()).size).toBe(50)
  expect(menus.every(menu => menu.length < 60)).toBe(true)
  expect(calls.every(call => JSON.parse(call.state).brief.prompt === prompt)).toBe(true)
})

test("empty, duplicate, oversized brief and over-cap menu do not send an unbounded request or replace a candidate", async () => {
  const stub = fixture("worker", 0)
  const small = request(1, ["worker"])
  await expect(stub.backend.choose({ ...small, candidates: [] })).rejects.toThrow("no eligible candidates")
  await expect(stub.backend.choose({ ...small, candidates: [...small.candidates, ...small.candidates] })).rejects.toThrow("Duplicate")
  await expect(stub.backend.choose({ ...small, input: { ...small.input, prompt: "猫".repeat(10_000) } })).rejects.toThrow("wire budget")
  await expect(stub.backend.choose(request(2_000, ["worker"]))).rejects.toThrow("tournament call budget")
  expect(stub.calls).toHaveLength(0)
})

test.each(["stale", "http"] as const)("a %s reply after a viable batch cannot dispatch a partial winner", async mode => {
  let attempts = 0
  let stale = ""
  const backend = createNativeJevBackend({ session: "fixture", getApiKey: () => undefined, maxAttempts: 9, retryDelaysMs: [0],
    postJson: async (_url, _headers, body) => {
      const { questions } = body as { questions: { candidate: { criteria: Record<string, string> } } }
      attempts++
      if (attempts === 1) stale = Object.keys(questions.candidate.criteria)[0]!
      else if (mode === "http") return { status: 529, body: {} }
      return { status: 200, body: { answers: { candidate: { type: "choice", confidence: 0.99, choice: stale, probabilities: { [stale]: 1 } } },
        usage: { input_tokens: 20, output_tokens: 2 } } }
    },
  })
  await expect(backend.choose(request(61, ["worker"]))).rejects.toThrow("Incomplete Jev tournament (round 1, batch 2/2)")
  expect(attempts).toBe(mode === "stale" ? 2 : 3)
})

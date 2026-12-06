import { expect, test } from "bun:test"
import { createNativeTaskEngine } from "./engine"
import { createHarness } from "./engine.test-support"

test("an unrelated pump cannot reserve an unassigned task while its route is pending", async () => {
  const h = createHarness()
  const selected = { kind: "selected" as const, decisionId: "decision", role: "worker" as const, model: { providerID: "test", id: "model" } }
  let entered!: () => void
  let release!: () => void
  const routing = new Promise<void>(resolve => { entered = resolve })
  const hold = new Promise<void>(resolve => { release = resolve })
  h.router.routeResult = async input => { if (input.prompt === "second") { entered(); await hold }; return selected }
  const engine = createNativeTaskEngine({ repository: h.repository, runtime: h.runtime, router: h.router, modelConcurrency: { "test/model": 1 } })
  const first = await engine.create({ callerSessionID: "root", prompt: "first" })
  const creating = engine.create({ callerSessionID: "root", prompt: "second" })
  await routing
  const pumping = engine.onEvent({ id: "progress", type: "progress", sessionID: first.sessionID!, message: "working" })
  await Bun.sleep(10)
  release()
  const [second] = await Promise.all([creating, pumping])
  expect(second.state).toBe("queued")
  expect(second.sessionID).toBeUndefined()
  expect(h.runtime.starts).toHaveLength(1)
})

test.each(["root", "foreground"] as const)("maintenance rechecks %s activity after awaited model revalidation", async source => {
  const h = createHarness()
  let busy = false
  let entered!: () => void
  let release!: () => void
  const validating = new Promise<void>(resolve => { entered = resolve })
  const hold = new Promise<void>(resolve => { release = resolve })
  const selected = { kind: "selected" as const, decisionId: "maintenance", role: "catalog-researcher" as const, model: { providerID: "test", id: "bound" } }
  h.router.bindResearch = async () => selected
  h.router.revalidateSelected = async () => { entered(); await hold; return selected }
  const engine = createNativeTaskEngine({ repository: h.repository, runtime: h.runtime, router: h.router, canRunMaintenance: async () => source !== "root" || !busy })
  const creating = engine.createResearch({ callerSessionID: "root", prompt: "maintenance", sourceDecisionID: "source", executor: selected.model })
  await validating
  busy = true
  if (source === "foreground") {
    const maintenance = (await h.repository.list())[0]!
    await h.repository.save({ ...maintenance, id: "foreground", maintenance: undefined, state: "awaiting_selection" })
  }
  release()
  const task = await creating
  expect(task.state).toBe("queued")
  expect(task.sessionID).toBeUndefined()
  expect(h.runtime.starts).toHaveLength(0)
})

test("restart cannot backfill a launch receipt and resume a never-admitted initial session", async () => {
  const h = createHarness()
  let writes = 0
  const router = Object.assign(h.router, { recordDispatch: async () => { writes++ } })
  const options = { repository: h.repository, runtime: h.runtime, router }
  const engine = createNativeTaskEngine(options)
  const task = await engine.create({ callerSessionID: "root", prompt: "work" })
  // Reconstruct the durable state at a crash after allocation but before dispatch.
  await h.repository.save({ ...task, dispatchStatus: "launch_pending" })
  h.runtime.starts.length = 0
  writes = 0
  const restarted = createNativeTaskEngine(options)
  await restarted.reconcile()
  expect(await restarted.status(task.id, "root")).toMatchObject({ state: "failed", dispatchStatus: "launch_denied" })
  expect(h.runtime.starts).toHaveLength(0)
  expect(h.runtime.resumes).toHaveLength(0)
  expect(writes).toBe(0)
})

test.each(["ready", "sending", "submitted-at-backend", "historic-empty", "historic-recorded", "denied-uncertain", "denied-ready"] as const)(
  "restart resolves original prompt boundary: %s", async scenario => {
    const h = createHarness()
    const prompts: string[] = []
    let writes = 0
    const router = Object.assign(h.router, { recordDispatch: async () => { writes++ } })
    const runtime = Object.assign(h.runtime, { hasOriginalPrompt: async () => scenario === "submitted-at-backend" })
    runtime.start = async args => { prompts.push(args.prompt) }
    const options = { repository: h.repository, runtime, router }
    const task = await createNativeTaskEngine(options).create({ callerSessionID: "root", prompt: "Check the signed report", scope: "one report" })
    const original = prompts.pop()
    expect(original).toContain(task.prompt)
    const historic = scenario.startsWith("historic")
    await h.repository.save({ ...task, firstPrompt: historic ? undefined : scenario.endsWith("ready") ? "ready" : "sending",
      dispatchStatus: scenario === "historic-empty" ? "pending" : "recorded" })
    if (scenario.startsWith("denied-")) router.revalidateSelected = async () => ({ kind: "awaiting_selection", decisionId: task.decisionId!, candidates: [], reason: "role no longer registered" })
    const restarted = createNativeTaskEngine(options)
    await restarted.reconcile()
    const recovered = await restarted.status(task.id, "root")
    expect(writes).toBe(1)
    expect(prompts).toEqual(scenario === "ready" ? [original!] : [])
    expect(runtime.resumes).toHaveLength(scenario === "submitted-at-backend" ? 1 : 0)
    if (scenario === "denied-ready") {
      expect(recovered.state).toBe("awaiting_selection")
      expect(recovered.sessionID).toBeUndefined()
      expect(recovered.allocationGeneration).toBe(1)
    } else if (scenario === "submitted-at-backend") expect(recovered.firstPrompt).toBe("submitted")
    else if (scenario !== "ready") expect(recovered).toMatchObject({ state: "failed", error: expect.stringContaining("unconfirmed") })
  },
)

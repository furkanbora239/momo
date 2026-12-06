import { describe, expect, test } from "bun:test"
import { createNativeTaskEngine } from "./engine"
import { FakeNativeTaskRouter, FakeNativeTaskRuntime, MemoryNativeTaskRepository } from "./testing"
import { objectivePage } from "../native-runtime/task-tool-output"
import { nextTaskActions } from "../native-runtime/task-tool-brief"

function fixture() {
  const repository = new MemoryNativeTaskRepository()
  const router = new FakeNativeTaskRouter()
  const runtime = new FakeNativeTaskRuntime()
  const engine = createNativeTaskEngine({ repository, router, runtime })
  return { repository, router, runtime, engine }
}

async function succeed(h: ReturnType<typeof fixture>, taskID: string) {
  await h.engine.onEvent({ id: `success-${taskID}`, type: "execution.succeeded", sessionID: `session-${taskID}`, result: "Work done" })
}

describe("native objective verdicts", () => {
  test("#given a simple root task #when execution succeeds #then acceptance still requires explicit evidence", async () => {
    const h = fixture()
    const task = await h.engine.create({ prompt: "Fix the bug", acceptance: "The bug is fixed", callerSessionID: "root" })
    expect(task.objective?.criteria.map((criterion) => criterion.id)).toEqual(["completion"])
    await succeed(h, task.id)
    expect((await h.engine.status(task.id, "root")).objective?.phase).toBe("active")
    await expect(h.engine.accept(task.id, "root")).rejects.toThrow("accepted verdict")
    await expect(h.engine.judge(task.id, "root", "completion", "accepted", task.id, [], [])).rejects.toThrow("explicit evidence")
    await h.engine.judge(task.id, "root", "completion", "accepted", task.id, ["Focused test passed"], [])
    expect((await h.engine.accept(task.id, "root")).objective?.phase).toBe("accepted")
  })

  test("#given deficient work #when revised #then a fresh task keeps root lineage and duplicate key returns one task", async () => {
    const h = fixture()
    h.router.routeResult = (input) => ({ kind: "selected", decisionId: input.decisionId ?? "decision", role: "executor", model: { providerID: "test", id: "model" } })
    const task = await h.engine.create({ prompt: "Build feature", callerSessionID: "root", objective: { text: "Build feature", criteria: [{ id: "ui", text: "UI works" }, { id: "manual", text: "Document usage" }], constraints: ["Keep API stable"], options: ["Use existing components"] } })
    await succeed(h, task.id)
    await h.engine.judge(task.id, "root", "manual", "accepted", task.id, ["Manual checked"], [])
    await h.engine.judge(task.id, "root", "ui", "revision_needed", task.id, [], ["UI state is missing"])
    const input = { rootTaskID: task.id, callerSessionID: "root", sourceTaskID: task.id, revisionKey: "ui-v1", criterionIDs: ["ui"], prompt: "Add missing UI state" }
    const revised = await h.engine.revise(input)
    const brief = h.router.routeInputs.at(-1)!.prompt
    for (const item of [input.prompt, "Build feature", "UI works", "Keep API stable"]) expect(brief.split(item)).toHaveLength(2)
    expect(brief).not.toContain("Document usage")
    expect(revised.id).not.toBe(task.id)
    expect(revised.rootTaskID).toBe(task.id)
    expect(revised.requiredRole).toBeUndefined()
    expect(revised.topology).toBe("department")
    expect(revised.sourceDecisionID).toBe(task.decisionId)
    expect(revised.revisionOfTaskID).toBe(task.id)
    expect(revised.revisionSequence).toBe(1)
    expect(revised.objectiveContext?.constraints).toEqual(["Keep API stable"])
    expect(h.runtime.starts.find((item) => item.taskID === revised.id)?.prompt).toContain("Inherited constraints:\nKeep API stable")
    const restarted = createNativeTaskEngine({ repository: h.repository, router: h.router, runtime: h.runtime })
    expect((await restarted.revise(input)).id).toBe(revised.id)
    expect((await h.repository.list()).filter((item) => item.revisionKey === "ui-v1")).toHaveLength(1)
    await expect(h.engine.accept(task.id, "root")).rejects.toThrow("accepted verdict")
    await expect(h.engine.judge(task.id, "root", "ui", "accepted", task.id, ["Old result"], [])).rejects.toThrow("Latest revision")
    await succeed(h, revised.id)
    await expect(h.engine.judge(task.id, "root", "ui", "accepted", task.id, ["Old result"], [])).rejects.toThrow("latest revision lineage")
    await h.engine.judge(task.id, "root", "ui", "accepted", revised.id, ["New UI state verified"], [])
    expect((await h.engine.accept(task.id, "root")).objective?.phase).toBe("accepted")
    expect((await h.engine.revise(input)).id).toBe(revised.id)
    expect(h.router.routeInputs).toHaveLength(2)
  })

  test("#given unknown or blocked criteria #when accepting #then the objective stays open", async () => {
    const h = fixture()
    const task = await h.engine.create({ prompt: "Investigate", callerSessionID: "root", objective: { text: "Investigate", criteria: [{ id: "a", text: "Find cause" }, { id: "b", text: "Prove fix" }] } })
    await succeed(h, task.id)
    await h.engine.judge(task.id, "root", "a", "accepted", task.id, ["Cause identified"], [])
    await expect(h.engine.accept(task.id, "root")).rejects.toThrow("Every objective criterion")
    await h.engine.judge(task.id, "root", "b", "blocked", task.id, [], ["Missing API access"])
    expect((await h.engine.status(task.id, "root")).objective?.phase).toBe("blocked")
    await expect(h.engine.accept(task.id, "root")).rejects.toThrow("Every objective criterion")
    await h.engine.judge(task.id, "root", "a", "revision_needed", task.id, [], ["Measured value is incomplete"])
    expect(nextTaskActions(await h.engine.status(task.id, "root"), "root")).toContain("revise")
    await expect(h.engine.judge(task.id, "other-session", "a", "accepted", task.id, ["fake"], [])).rejects.toThrow("root session")
  })

  test("#given a failed root execution #when judged or accepted #then no success is inferred", async () => {
    const h = fixture()
    const task = await h.engine.create({ prompt: "Fix", callerSessionID: "root" })
    await h.engine.onEvent({ id: "failed", type: "execution.failed", sessionID: `session-${task.id}`, error: "Missing API" })
    await expect(h.engine.judge(task.id, "root", "completion", "accepted", task.id, ["claimed"], [])).rejects.toThrow("successful evidence task")
    await expect(h.engine.accept(task.id, "root")).rejects.toThrow("accepted verdict")
    await h.engine.judge(task.id, "root", "completion", "blocked", task.id, [], ["Missing API"])
    expect((await h.engine.status(task.id, "root")).objective?.phase).toBe("blocked")
  })

  test("#given a failed department #when revision succeeds #then accepted evidence can finish the objective", async () => {
    const h = fixture()
    h.router.routeResult = (input) => ({ kind: "selected", decisionId: input.decisionId ?? "decision", role: "executor", model: { providerID: "test", id: "model" } })
    const root = await h.engine.create({ prompt: "Implement flow", callerSessionID: "root" })
    await h.engine.onEvent({ id: "root-failed", type: "execution.failed", sessionID: `session-${root.id}`, error: "Incomplete" })
    await h.engine.judge(root.id, "root", "completion", "revision_needed", root.id, [], ["Missing receipt"])
    const revision = await h.engine.revise({ rootTaskID: root.id, callerSessionID: "root", sourceTaskID: root.id, revisionKey: "receipt-r1", criterionIDs: ["completion"], prompt: "Complete receipt" })
    await succeed(h, revision.id)
    await h.engine.judge(root.id, "root", "completion", "accepted", revision.id, ["Receipt verified"], [])
    expect((await h.engine.accept(root.id, "root")).objective?.phase).toBe("accepted")
  })

  test("#given a cheap direct worker #when work is deficient #then revision stays in the direct lane", async () => {
    const h = fixture()
    const constraints = Array.from({ length: 10 }, (_, i) => `Root constraint ${i + 1}.`)
    const root = await h.engine.create({ prompt: "Small fix", callerSessionID: "root", requiredContextLength: 12_000,
      requiredCapabilities: ["vision"], scope: "Fixture only", acceptance: "Run the focused check",
      objective: { text: "Small fix", constraints } })
    await succeed(h, root.id)
    await h.engine.judge(root.id, "root", "completion", "revision_needed", root.id, [], ["One edge case remains"])
    const input = { rootTaskID: root.id, callerSessionID: "root", sourceTaskID: root.id, revisionKey: "edge-r1", criterionIDs: ["completion"], prompt: "Fix edge case" }
    const revised = await h.engine.revise(input)
    expect(revised.rootTaskID).toBe(root.id)
    expect(revised.topology).toBe("direct")
    expect(revised.requiredRole).toBeUndefined()
    expect(revised.revisionEvidenceTaskID).toBe(root.id)
    expect(h.router.routeInputs[1]?.revisionOfTaskID).toBeUndefined()
    expect(h.router.routeInputs[1]).toMatchObject({ requiredContextLength: 12_000, requiredCapabilities: ["vision"],
      scope: "Fixture only", acceptance: "Run the focused check" })
    expect(revised.objectiveContext?.constraints).toEqual(constraints)
    expect(h.router.routeInputs[1]?.prompt).toContain(constraints.at(-1)!)
    expect(h.runtime.starts.at(-1)?.prompt).toContain(constraints.at(-1)!)
    h.runtime.callers.set("root", { role: "planner", rootSessionID: "root" })
    await expect(h.engine.revise(input)).rejects.toThrow("root orchestrator")
    expect(h.router.routeInputs).toHaveLength(2)
  })

  test("#given competing revision keys #when the first is active #then only one route is charged", async () => {
    const h = fixture()
    h.router.routeResult = (input) => ({ kind: "selected", decisionId: input.decisionId ?? "decision", role: "executor", model: { providerID: "test", id: "model" } })
    const root = await h.engine.create({ prompt: "Build feature", callerSessionID: "root" })
    await succeed(h, root.id)
    await h.engine.judge(root.id, "root", "completion", "revision_needed", root.id, [], ["Missing check"])
    const base = { rootTaskID: root.id, callerSessionID: "root", sourceTaskID: root.id, criterionIDs: ["completion"], prompt: "Add check" }
    const results = await Promise.allSettled([h.engine.revise({ ...base, revisionKey: "r1" }), h.engine.revise({ ...base, revisionKey: "r2" })])
    expect(results.filter((item) => item.status === "fulfilled")).toHaveLength(1)
    expect(results.filter((item) => item.status === "rejected")).toHaveLength(1)
    expect(h.router.routeInputs).toHaveLength(2)
    const first = (results.find((item) => item.status === "fulfilled") as PromiseFulfilledResult<Awaited<ReturnType<typeof h.engine.revise>>>).value
    await succeed(h, first.id)
    await expect(h.engine.revise({ ...base, revisionKey: "r3" })).rejects.toThrow("Review revision")
    expect(h.router.routeInputs).toHaveLength(2)
    await h.engine.judge(root.id, "root", "completion", "revision_needed", first.id, [], ["Another check missing"])
    const second = await h.engine.revise({ ...base, sourceTaskID: first.id, revisionKey: "r3", prompt: "Add another check" })
    expect(second.revisionSequence).toBe(2)
    expect(h.router.routeInputs).toHaveLength(3)
  })

  test("#given restart #when reconciling revision #then old terminal owner keeps its original child list", async () => {
    const h = fixture()
    h.router.routeResult = (input) => ({ kind: "selected", decisionId: input.decisionId ?? "decision", role: "executor", model: { providerID: "test", id: "model" } })
    const root = await h.engine.create({ prompt: "Build", callerSessionID: "root" })
    await succeed(h, root.id)
    await h.engine.judge(root.id, "root", "completion", "revision_needed", root.id, [], ["Missing work"])
    const revision = await h.engine.revise({ rootTaskID: root.id, callerSessionID: "root", sourceTaskID: root.id, revisionKey: "r1", criterionIDs: ["completion"], prompt: "Finish" })
    const childrenBefore = (await h.repository.get(root.id))?.childTaskIDs
    const restarted = createNativeTaskEngine({ repository: h.repository, router: h.router, runtime: h.runtime })
    await restarted.reconcile()
    expect((await h.repository.get(root.id))?.childTaskIDs).toEqual(childrenBefore)
    expect((await h.repository.get(revision.id))?.parentTaskID).toBe(root.id)
  })

  test("#given two narrow creates in one user turn #when routing #then the full user objective remains canonical", async () => {
    const h = fixture()
    const turn = { id: "user-message-1", text: "Build a complete checkout flow with tax, accessibility and receipts" }
    const attempts = await Promise.all([h.engine.create({ prompt: "Run a quick checkout pilot", callerSessionID: "root", userTurn: turn, acceptance: "Pilot runs" }), h.engine.create({ prompt: "Run a quick checkout pilot", callerSessionID: "root", userTurn: turn, acceptance: "Pilot runs" })])
    const first = attempts[0]
    expect(attempts[1]?.id).toBe(first.id)
    expect(first.objective?.text).toBe(turn.text)
    expect(first.objective?.criteria).toEqual([{ id: "original_goal", text: turn.text, verdict: "pending" }])
    expect(h.router.routeInputs[0]?.prompt).toContain(turn.text)
    expect((await h.engine.create({ prompt: "Run a quick checkout pilot", callerSessionID: "root", userTurn: turn, acceptance: "Pilot runs" })).id).toBe(first.id)
    await expect(h.engine.create({ prompt: "Run a quick checkout pilot", callerSessionID: "root", userTurn: turn, acceptance: "Pilot passes all checks" })).rejects.toThrow("changed assignment or criteria")
    await expect(h.engine.create({ prompt: "Add receipts only", callerSessionID: "root", userTurn: turn })).rejects.toThrow(`objective task ${first.id}`)
    expect((await h.repository.list()).filter((task) => task.rootSessionID === "root")).toHaveLength(1)
    const concurrent = await Promise.all([h.engine.create({ prompt: "Run a quick checkout pilot", callerSessionID: "root", userTurn: turn, acceptance: "Pilot runs" }), h.engine.create({ prompt: "Run a quick checkout pilot", callerSessionID: "root", userTurn: turn, acceptance: "Pilot runs" })])
    expect(concurrent.map((item) => item.id)).toEqual([first.id, first.id])
  })

  test("#given an inactive managed session #when it creates #then no detached objective is routed", async () => {
    const h = fixture()
    h.runtime.callers.set("inactive-department", { role: "executor", rootSessionID: "root" })
    await expect(h.engine.create({ prompt: "Detached work", callerSessionID: "inactive-department" })).rejects.toThrow("Inactive managed session")
    expect(h.router.routeInputs).toHaveLength(0)
  })

  test("#given large evidence #when reading status #then detail stays bounded and evidence pages remain complete", async () => {
    const h = fixture()
    const task = await h.engine.create({ prompt: "Review", callerSessionID: "root" })
    await succeed(h, task.id)
    const evidence = Array.from({ length: 12 }, (_, index) => `Evidence ${index}: ${"x".repeat(1000)}`)
    await h.engine.judge(task.id, "root", "completion", "accepted", task.id, evidence, [])
    const stored = await h.engine.status(task.id, "root")
    const page = objectivePage(stored, { criterionID: "completion", offset: 10, limit: 2 })
    expect(page.evidence).toEqual(evidence.slice(10))
    expect(JSON.stringify(objectivePage(stored, {})).length).toBeLessThan(5000)
    expect(nextTaskActions(stored, "root")).toEqual(["accept"])
    expect(nextTaskActions(stored, "foreign")).toEqual(["result"])
  })
})

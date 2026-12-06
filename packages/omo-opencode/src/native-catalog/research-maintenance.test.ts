import { afterEach, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createNativeResearchMaintenance } from "./research-maintenance"
import { rankedResearchExecutors } from "./research-discovery"
import { createNativeModelPolicyHealth } from "./model-policy-health"

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))) })
const model = { providerID: "fixture", id: "selected" }
const context = { decisionId: "origin", rootSessionID: "root", parentSessionID: "root", parentRole: "orchestrator" }
async function file() { const directory = await mkdtemp(join(tmpdir(), "maintenance-")); directories.push(directory); return join(directory, "queue.json") }
function options() {
  return { isEligible: async () => true, isBusy: async () => false, inspect: async () => "running", hasKnowledge: async () => false, create: async ({ taskID }: { taskID: string }) => ({ id: taskID, state: "running" }) }
}

test("two verified free quota failures advance to the cheapest known paid executor only after opt-in", async () => {
  const path = await file()
  const starts: { taskID: string; executor: typeof model }[] = []
  const priced = (id: string, price: number) => ({ ...model, id, available: true, toolCall: true, priceSource: "models.dev" as const, priceCurrency: "USD" as const, priceOrigin: "https://models.dev/api.json", inputPricePerMillion: price, outputPricePerMillion: price })
  const models = [priced("expensive", 9), priced("free-b", 0), priced("cheap", 1), priced("free-a", 0)]
  let cheapest = false
  const deps = { ...options(), getExecutors: async () => rankedResearchExecutors(models, cheapest),
    inspect: async () => "failed", failure: async () => ({ quota: true, reason: "observed_free_quota_limit" }),
    create: async ({ taskID, executor }: { taskID: string; executor: typeof model }) => { starts.push({ taskID, executor }); return { id: taskID, state: "running" } },
  }
  const queue = createNativeResearchMaintenance(path, deps)
  await queue.enqueue(model, context); await queue.pump()
  const recovered = createNativeResearchMaintenance(path, deps)
  await Promise.all([recovered.pump(), recovered.pump()])
  await recovered.pump(); await recovered.pump()
  expect(starts.map(s => s.executor.id)).toEqual(["free-a", "free-b"])
  expect(await recovered.list()).toMatchObject([{ status: "paused", quotaExecutors: [{ id: "free-a" }, { id: "free-b" }], reason: "quota_no_alternate_executor" }])
  cheapest = true
  await createNativeResearchMaintenance(path, deps).pump()
  expect(starts.map(s => s.executor.id)).toEqual(["free-a", "free-b", "cheap"])
  expect(new Set(starts.map(s => s.taskID)).size).toBe(3)
})

test("persisted quota reset permits the same free executor once per cooldown across restarts", async () => {
  const path = await file()
  let time = 1000
  const now = () => time
  const health = () => createNativeModelPolicyHealth(`${path}.health`, { now })
  const starts: string[] = []
  const queue = () => createNativeResearchMaintenance(path, {
    ...options(), now, getExecutors: async () => [model],
    quotaCooldownUntil: health().quotaCooldownUntil,
    failure: async id => ({ quota: await health().observedQuota(model, id, "session") }),
    inspect: async () => "failed",
    create: async ({ taskID, executor }) => {
      expect(executor).toEqual(model)
      starts.push(taskID)
      return { id: taskID, state: "running" }
    },
  })
  await queue().enqueue(model, context)
  await queue().pump()
  for (const attempt of [1, 2]) {
    await health().observe(model, { occurredAt: time, message: "quota", taskID: starts.at(-1)!, sessionID: "session", failureID: "failure",
      quota: { type: "provider.free-limit", status: 429, retryAfterMs: 100 } })
    time += 99
    await queue().pump()
    await queue().pump()
    expect(await queue().list()).toMatchObject([{ status: "paused", attempt }])
    expect(starts).toHaveLength(attempt)
    time++
    await queue().pump()
    expect(await queue().list()).toMatchObject([{ status: "running", attempt: attempt + 1 }])
  }
  // The next failed task lacks a verified quota, despite earlier model failures.
  await queue().pump()
  await queue().pump()
  expect(await queue().list()).toMatchObject([{ status: "failed", attempt: 3 }])
  expect(new Set(starts).size).toBe(3)
})

test("legacy no-alternate row parks while off, then resumes once with a distinct task and executor", async () => {
  const path = await file()
  await writeFile(path, JSON.stringify({ version: 1, entries: [{ model, context, status: "failed", executor: model, quotaExecutor: model, taskID: "original", reason: "quota_no_alternate_executor", updatedAt: 1 }] }))
  const starts: string[] = []
  let enabled = false
  const deps = { ...options(), getExecutors: async () => enabled ? [model, { ...model, id: "alternate" }] : [],
    create: async ({ taskID, executor }: { taskID: string; executor: typeof model }) => {
      expect(executor.id).toBe("alternate"); starts.push(taskID); return { id: taskID, state: "running" }
    },
  }
  const queue = createNativeResearchMaintenance(path, deps)
  await queue.pump()
  expect(await queue.list()).toMatchObject([{ status: "paused", reason: "quota_no_alternate_executor", taskID: "original" }])
  const restarted = createNativeResearchMaintenance(path, deps)
  await restarted.pump()
  expect(starts).toEqual([])
  enabled = true
  await Promise.all([restarted.pump(), restarted.pump()])
  await restarted.pump()
  expect(starts).toHaveLength(1)
  expect(starts[0]).not.toBe("original")
})

test("a legacy failed alternate needs task-bound quota evidence before a third launch", async () => {
  const path = await file()
  const alternate = { ...model, id: "alternate" }
  await writeFile(path, JSON.stringify({ version: 1, entries: [{ model, context, status: "failed", executor: alternate, quotaExecutor: model, taskID: "legacy_alt", reason: "observed_free_quota_limit", updatedAt: 1 }] }))
  let confirmed = false
  const starts: string[] = []
  const queue = createNativeResearchMaintenance(path, { ...options(), inspect: async () => "failed",
    failure: async (taskID, executor) => ({ quota: confirmed && taskID === "legacy_alt" && executor.id === "alternate" }),
    getExecutors: async () => [alternate, model, { ...model, id: "third" }],
    create: async ({ taskID, executor }) => { starts.push(executor.id); return { id: taskID, state: "running" } },
  })
  await queue.pump()
  expect(starts).toEqual([])
  confirmed = true
  await queue.pump()
  expect(starts).toEqual(["third"])
  expect(await queue.list()).toMatchObject([{ quotaExecutors: [model, alternate], status: "running" }])
})

test("quota recovery never repeats a pinned executor or researches already saved knowledge", async () => {
  for (const saved of [false, true]) {
    const path = await file()
    let starts = 0
    const queue = createNativeResearchMaintenance(path, { ...options(), getExecutors: async () => [model],
      inspect: async () => "failed", failure: async () => ({ quota: true }), hasKnowledge: async () => starts > 0 && saved,
      create: async ({ taskID }) => { starts++; return { id: taskID, state: "running" } },
    })
    await queue.enqueue(model, context); await queue.pump(); await queue.pump(); await queue.pump()
    expect(starts).toBe(1)
    expect(await queue.list()).toMatchObject([saved ? { status: "completed" } : { status: "paused", reason: "quota_no_alternate_executor" }])
  }
})
test("unbound selected-only maintenance persists paused dedup across restart without spawning", async () => {
  const path = await file()
  let calls = 0
  const deps = { ...options(), create: async ({ taskID }: { taskID: string }) => { calls++; return { id: taskID, state: "running" } } }
  const first = createNativeResearchMaintenance(path, deps)
  await first.enqueue(model, context)
  await first.enqueue(model, context)
  await first.pump()
  const restarted = createNativeResearchMaintenance(path, deps)
  await restarted.enqueue(model, { ...context, decisionId: "new" })
  expect(await restarted.list()).toMatchObject([{ model, status: "paused", reason: "executor_unbound", context }])
  expect(calls).toBe(0)
})
test("binding launches one idle job and allows catalog snapshots during eligibility and create", async () => {
  const path = await file()
  let busy = true
  let known = false
  let state = "running"
  const calls: string[] = []
  const queue = createNativeResearchMaintenance(path, { ...options(), executor: model, isBusy: async () => busy, hasKnowledge: async () => known, inspect: async () => state,
    isEligible: async () => { await queue.list(); return true },
    create: async ({ taskID }) => { await queue.list(); calls.push(taskID); return { id: taskID, state } },
  })
  await queue.enqueue(model, context)
  await queue.enqueue({ ...model, id: "second" }, context)
  await queue.pump()
  expect(calls).toHaveLength(0)
  busy = false
  await Promise.all([queue.pump(), queue.pump()])
  expect(calls).toHaveLength(1)
  await queue.pump()
  expect(calls).toHaveLength(1)
  known = true; state = "succeeded"
  await queue.pump()
  expect((await queue.list())[0]?.status).toBe("completed")
})
test("restart resumes the same interrupted assignment without creating another job", async () => {
  const path = await file()
  let state = "running"
  const starts: string[] = []
  const resumes: string[] = []
  const deps = { ...options(), executor: model, inspect: async () => state,
    create: async ({ taskID }: { taskID: string }) => { starts.push(taskID); return { id: taskID, state } },
    resume: async (taskID: string) => { resumes.push(taskID); state = "running" },
  }
  const first = createNativeResearchMaintenance(path, deps)
  await first.enqueue(model, context); await first.pump()
  state = "interrupted"
  const restarted = createNativeResearchMaintenance(path, deps)
  await restarted.enqueue(model, context); await restarted.pump()
  expect(starts).toHaveLength(1)
  expect(resumes).toEqual(starts)
  expect((await restarted.list())[0]?.status).toBe("running")
})

test("model maintenance task identities remain distinct across project queues", async () => {
  const identities: string[] = []
  for (const path of [await file(), await file()]) {
    const queue = createNativeResearchMaintenance(path, { ...options(), executor: model, create: async ({ taskID }) => { identities.push(taskID); return { id: taskID, state: "running" } } })
    await queue.enqueue(model, context); await queue.pump()
  }
  expect(new Set(identities).size).toBe(2)
})
test("uncertain reserved launch pauses on restart without replay or starving another model", async () => {
  const path = await file()
  await writeFile(path, JSON.stringify({ version: 1, entries: [{ model, context, status: "running", reason: "launch_pending", taskID: "reserved", updatedAt: 1 }] }))
  const starts: string[] = []
  const queue = createNativeResearchMaintenance(path, { ...options(), executor: model, inspect: async () => undefined, create: async ({ taskID }) => { starts.push(taskID); return { id: taskID, state: "running" } } })
  await queue.enqueue({ ...model, id: "later" }, context)
  await queue.pump()
  expect(starts).toHaveLength(1)
  expect(starts[0]).not.toBe("reserved")
  expect((await queue.list())[0]).toMatchObject({ status: "paused", reason: "research_launch_uncertain", taskID: "reserved" })
})

test("dynamic executor selection is snapshotted before asynchronous eligibility and persisted", async () => {
  const path = await file()
  const selected = { providerID: "public", id: "free" }
  const starts: unknown[] = []
  let selections = 0
  const queue = createNativeResearchMaintenance(path, { ...options(),
    getExecutors: async () => { selections++; return [selected] },
    isEligible: async (executor) => { expect(executor.id).toBe("free"); selected.id = "changed"; return true },
    create: async ({ taskID, executor }) => { starts.push(executor); return { id: taskID, state: "running" } },
  })
  await queue.enqueue(model, context)
  await Promise.all([queue.pump(), queue.pump()])
  expect(selections).toBe(1)
  expect(starts).toEqual([{ providerID: "public", id: "free" }])
  expect((await queue.list())[0]?.executor).toEqual(starts[0])
})

test("dynamic restart resumes only the persisted executor without selecting a replacement", async () => {
  const path = await file()
  const assigned = { providerID: "public", id: "original" }
  await writeFile(path, JSON.stringify({ version: 1, entries: [{ model, executor: assigned, context, status: "running", taskID: "existing", updatedAt: 1 }] }))
  const checked: unknown[] = []
  const resumed: string[] = []
  let state = "interrupted"
  const queue = createNativeResearchMaintenance(path, { ...options(),
    getExecutors: async () => { throw new Error("must not reselect persisted assignment") },
    isEligible: async (executor) => { checked.push(executor); return true }, inspect: async () => state,
    resume: async (taskID) => { resumed.push(taskID); state = "running" },
  })
  await queue.pump()
  expect(checked).toEqual([assigned])
  expect(resumed).toEqual(["existing"])
})

test("dynamic mode does not replay legacy interrupted assignments or failed research", async () => {
  const path = await file()
  await writeFile(path, JSON.stringify({ version: 1, entries: [
    { model, context, status: "running", taskID: "legacy", updatedAt: 1 },
    { model: { ...model, id: "failed" }, context, status: "failed", taskID: "failed", updatedAt: 1 },
  ] }))
  let calls = 0
  const queue = createNativeResearchMaintenance(path, { ...options(), getExecutors: async () => { calls++; return [model] }, inspect: async () => "interrupted",
    resume: async () => { calls++ }, create: async ({ taskID }) => { calls++; return { id: taskID, state: "running" } },
  })
  await queue.pump()
  expect(calls).toBe(0)
  expect((await queue.list()).map((item) => item.status)).toEqual(["failed", "failed"])
  expect((await queue.list())[0]?.reason).toBe("research_executor_unknown")
  await queue.enqueue({ ...model, id: "new-model" }, context)
  await queue.pump()
  expect(calls).toBe(2)
  expect((await queue.list())[2]?.status).toBe("running")
})

test("unavailable targets pause without starving another model and are reconsidered later", async () => {
  const path = await file()
  let available = false
  const started: string[] = []
  const queue = createNativeResearchMaintenance(path, { ...options(), executor: model,
    isTargetEligible: async (candidate) => candidate.id !== model.id || available,
    inspect: async () => "failed", create: async ({ model: target, taskID }) => { started.push(target.id); return { id: taskID, state: "running" } },
  })
  await queue.enqueue(model, context)
  await queue.enqueue({ ...model, id: "later" }, context)
  await queue.pump()
  expect(started).toEqual(["later"])
  expect((await queue.list())[0]).toMatchObject({ status: "paused", reason: "target_unavailable" })
  available = true
  await queue.pump()
  expect(started).toEqual(["later", "selected"])
})

test("a persisted queued target covered by publication needs neither an executor nor a completed task", async () => {
  const path = await file()
  const queue = createNativeResearchMaintenance(path, { ...options(), executor: model })
  await queue.enqueue(model, context)
  let covered = true
  const recovered = createNativeResearchMaintenance(path, { ...options(), isCovered: async () => covered,
    getExecutors: async () => { if (covered) throw new Error("unnecessary executor lookup"); return [model] },
  })
  await recovered.pump()
  expect(await recovered.list()).toEqual([{ model, context, status: "covered", reason: "published_description", updatedAt: expect.any(Number) }])
  covered = false
  await recovered.enqueue(model, context)
  await recovered.pump()
  expect(await recovered.list()).toMatchObject([{ status: "running", attempt: 1 }])
})

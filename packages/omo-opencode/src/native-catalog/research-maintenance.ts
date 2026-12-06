import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { dirname } from "node:path"
import { z } from "zod"
import type { NativeModelRef, NativeResearchContext } from "../native-routing/types"

const model = z.object({ providerID: z.string(), id: z.string() })
const entry = z.object({ model, executor: model.optional(), quotaExecutor: model.optional(), quotaExecutors: z.array(model).optional(), attempt: z.number().int().positive().optional(), context: z.object({ decisionId: z.string(), rootSessionID: z.string(), parentSessionID: z.string(), parentRole: z.string() }), status: z.enum(["paused", "queued", "running", "completed", "covered", "failed"]), reason: z.string().optional(), taskID: z.string().optional(), updatedAt: z.number() })
const schema = z.object({ version: z.literal(1), entries: z.array(entry) })
export type NativeResearchMaintenanceEntry = z.infer<typeof entry>

/** Durable, selected-model-only maintenance. Missing facts never hold a user route. */
export function createNativeResearchMaintenance(file: string, options: {
  executor?: NativeModelRef
  getExecutors?: () => Promise<readonly NativeModelRef[]>
  quotaCooldownUntil?: (executor: NativeModelRef) => Promise<number | undefined>
  failure?: (taskID: string, executor: NativeModelRef) => Promise<{ quota: boolean; reason?: string; pending?: boolean }>
  isTargetEligible?: (model: NativeModelRef) => Promise<boolean>
  isEligible(model: NativeModelRef): Promise<boolean>
  isBusy(): Promise<boolean>
  create(input: { model: NativeModelRef; context: NativeResearchContext; executor: NativeModelRef; taskID: string }): Promise<{ id: string; state: string }>
  resume?(taskID: string, context: NativeResearchContext): Promise<void>
  inspect(taskID: string): Promise<string | undefined>
  isCovered?: (model: NativeModelRef) => Promise<boolean>
  hasKnowledge(model: NativeModelRef): Promise<boolean>
  now?: () => number
}) {
  const now = options.now ?? Date.now
  let mutations = Promise.resolve()
  let pumping: Promise<void> | undefined
  async function load(): Promise<NativeResearchMaintenanceEntry[]> {
    try { return schema.parse(JSON.parse(await readFile(file, "utf8"))).entries }
    catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return []
      throw error
    }
  }
  async function save(entries: NativeResearchMaintenanceEntry[]): Promise<void> {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    const temporary = `${file}.${crypto.randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify({ version: 1, entries }), { mode: 0o600 })
    await rename(temporary, file)
  }
  function mutate(operation: (entries: NativeResearchMaintenanceEntry[]) => Promise<void>): Promise<void> {
    const pending = mutations.then(async () => { const entries = await load(); await operation(entries); await save(entries) })
    mutations = pending.catch(() => undefined)
    return pending
  }
  const same = (left: NativeModelRef, right: NativeModelRef) => left.providerID === right.providerID && left.id === right.id
  const exclusions = (item: NativeResearchMaintenanceEntry) => item.quotaExecutors ?? (item.quotaExecutor ? [item.quotaExecutor] : [])
  async function pumpOnce(): Promise<void> {
    // External catalog/runtime operations must never hold the durable storage lock.
    for (const item of await load()) {
      const legacyAlternate = item.status === "failed" && item.quotaExecutor && !item.quotaExecutors && item.reason === "observed_free_quota_limit"
      if (!item.taskID || (item.status !== "running" && !legacyAlternate)) continue
      let state = await options.inspect(item.taskID)
      const assignedExecutor = item.executor ?? options.executor
      if (!legacyAlternate && state === "interrupted" && options.resume && assignedExecutor && !await options.isBusy() && await options.isEligible(assignedExecutor)) {
        await options.resume(item.taskID, item.context as NativeResearchContext)
        state = await options.inspect(item.taskID)
      }
      const known = state === "succeeded" && await options.hasKnowledge(item.model)
      const failure = state === "failed" && assignedExecutor ? await options.failure?.(item.taskID, assignedExecutor) : undefined
      if (failure?.pending) continue
      if (legacyAlternate && !failure?.quota) continue
      await mutate(async (entries) => {
        const current = entries.find((candidate) => same(candidate.model, item.model))
        if (!current || current.status !== item.status || current.taskID !== item.taskID) return
        if (state === "interrupted" && !assignedExecutor && options.getExecutors) { current.status = "failed"; current.reason = "research_executor_unknown" }
        else if (state === "succeeded") { current.status = known ? "completed" : "failed"; current.reason = known ? undefined : "research_finished_without_verified_knowledge" }
        else if (failure?.quota && assignedExecutor && options.getExecutors) {
          const previous = exclusions(current)
          current.quotaExecutors = previous.some(model => same(model, assignedExecutor)) ? previous : [...previous, assignedExecutor]
          current.quotaExecutor ??= assignedExecutor
          current.status = "queued"; current.reason = "observed_free_quota_limit"
        }
        else if (["failed", "cancelled", "awaiting_selection", "waiting_question"].includes(state ?? "")) { current.status = "failed"; current.reason = failure?.reason ?? `research_${state}` }
        else if (state === undefined) { current.status = "paused"; current.reason = "research_launch_uncertain" }
        current.updatedAt = now()
      })
    }
    if (await options.isBusy()) return
    const entries = await load()
    if (entries.some((item) => item.status === "running")) return
    let next: NativeResearchMaintenanceEntry | undefined
    let known = false
    let executor: NativeModelRef | undefined
    for (const item of entries) {
      const legacyParked = item.status === "failed" && item.reason === "quota_no_alternate_executor" && item.executor && item.quotaExecutor && same(item.executor, item.quotaExecutor)
      if (!legacyParked && item.status !== "queued" && (item.status !== "paused" || item.reason === "research_launch_uncertain")) continue
      if (await options.isCovered?.(item.model)) {
        await mutate(async current => {
          const target = current.find(candidate => same(candidate.model, item.model))
          if (target?.status === item.status) {
            target.status = "covered"; target.reason = "published_description"; target.updatedAt = now()
          }
        })
        continue
      }
      known = await options.hasKnowledge(item.model)
      let pauseReason: string | undefined
      if (!known) {
        if (options.isTargetEligible && !await options.isTargetEligible(item.model)) pauseReason = "target_unavailable"
        else {
          const excluded = exclusions(item)
          const ranked = options.getExecutors ? await options.getExecutors() : options.executor ? [options.executor] : []
          pauseReason = excluded.length ? "quota_no_alternate_executor" : "executor_unbound"
          for (const candidate of ranked) {
            if (excluded.some(blocked => same(blocked, candidate))) {
              const until = await options.quotaCooldownUntil?.(candidate)
              if (until === undefined || now() < until) continue
            }
            const ref = { providerID: candidate.providerID, id: candidate.id }
            if (!await options.isEligible(ref)) { pauseReason = "executor_ineligible"; continue }
            executor = ref
            pauseReason = undefined
            break
          }
        }
      }
      if (pauseReason) {
        if (item.status === "paused" && item.reason === pauseReason) continue
        await mutate(async (current) => {
          const target = current.find((candidate) => same(candidate.model, item.model))
          if (target && target.status === item.status) {
            target.status = "paused"; target.reason = pauseReason; target.updatedAt = now()
          }
        })
        continue
      }
      next = item
      break
    }
    if (!next) return
    const targetModel = next.model
    let reserved: NativeResearchMaintenanceEntry | undefined
    await mutate(async (current) => {
      const item = current.find((candidate) => same(candidate.model, targetModel))
      if (!item || current.some((candidate) => candidate.status === "running")) return
      item.updatedAt = now()
      if (known) { item.status = "completed"; item.reason = undefined; return }
      if (!executor) return
      item.status = "running"
      item.executor = executor
      // Legacy IDs used the base alone, then _alt, _alt2, ... . Keep their
      // reservations intact and advance the counter before external dispatch.
      const legacy = item.taskID?.match(/_alt(\d*)$/)
      item.attempt = (item.attempt ?? (legacy ? 1 + Number(legacy[1] || 1) : Number(Boolean(item.taskID)))) + 1
      item.taskID = `ntask_maintenance_${createHash("sha256").update(JSON.stringify([file, item.context.rootSessionID, item.model.providerID, item.model.id])).digest("hex").slice(0, 24)}_try${item.attempt}`
      item.reason = "launch_pending"
      reserved = structuredClone(item)
    })
    if (!reserved || !executor) return
    let reason: string | undefined
    try {
      const task = await options.create({ model: reserved.model, context: reserved.context as NativeResearchContext, executor, taskID: reserved.taskID! })
      // A synchronous failure is inspected like an asynchronous one next pump.
      if (task.state === "awaiting_selection") reason = "research_dispatch_failed"
    } catch (error) { reason = error instanceof Error ? error.message : String(error) }
    await mutate(async (current) => {
      const item = current.find((candidate) => same(candidate.model, targetModel))
      if (!item) return
      item.reason = reason
      if (reason) item.status = "failed"
      item.updatedAt = now()
    })
  }
  return {
    async enqueue(model: NativeModelRef, context: NativeResearchContext): Promise<void> {
      await mutate(async (entries) => {
        const existing = entries.find(item => same(item.model, model))
        if (existing && existing.status !== "covered") return
        if (existing) entries.splice(entries.indexOf(existing), 1)
        const bound = options.executor || options.getExecutors
        entries.push({ model, context, status: bound ? "queued" : "paused", reason: bound ? undefined : "executor_unbound", updatedAt: now() })
      })
    },
    async pump(): Promise<void> {
      pumping ??= pumpOnce().finally(() => { pumping = undefined })
      return pumping
    },
    async list(): Promise<NativeResearchMaintenanceEntry[]> { await mutations; return load() },
  }
}
export type NativeResearchMaintenance = ReturnType<typeof createNativeResearchMaintenance>

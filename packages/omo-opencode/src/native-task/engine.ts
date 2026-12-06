import { createNativeTaskID } from "./id"
import { createHash } from "node:crypto"
import { NativeAssessedTransportError } from "../native-routing"
import { applyRoute, assertCanCreate, hasCapacity, releaseUnstartedSession, routeInput, sameModel } from "./guards"
import type {
  NativeTask,
  NativeTaskEngineOptions,
  NativeTaskKind,
  NativeTaskRequirements,
  NativeObjective,
  NativeObjectiveContext,
} from "./types"
import { signalTaskChildrenDone } from "./events"
import { markNativeExecutionFailurePending, observeNativeExecutionFailure } from "./failure-observation"
import { errorText, isTerminal } from "./lifecycle"
import { confirmOriginalSubmission, runNativeTask } from "./runner"
import { createNativeTaskControls } from "./task-controls"
import { createWorkerContinuity } from "./worker-continuity"
import { createNativeTaskLifecycle } from "./task-lifecycle"

export type NativeTaskCreateInput = NativeTaskRequirements & {
  prompt: string
  scope?: string
  acceptance?: string
  callerSessionID: string
  kind?: NativeTaskKind
  differentFromTaskID?: string
  objective?: { text: string; criteria?: { id: string; text: string }[]; constraints?: string[]; options?: string[] }
  topology?: "direct" | "department"
  revisionOfTaskID?: string
  revisionKey?: string
  criterionIDs?: string[]
  userTurn?: { id: string; text: string }
  revisionEvidenceTaskID?: string
  revisionSequence?: number
}

export type NativeTaskResearchInput = {
  prompt: string
  scope?: string
  acceptance?: string
  callerSessionID: string
  sourceDecisionID: string
  taskID?: string
  executor?: NativeTask["model"]
}

export type NativeTaskEngine = ReturnType<typeof createNativeTaskEngine>

function objectiveCapsule(objective: NativeObjective): NativeObjectiveContext {
  return {
    text: objective.text.slice(0, 1200),
    criteria: objective.criteria.slice(0, 12).map((item) => ({ id: item.id, text: item.text.slice(0, 300) })),
    constraints: objective.constraints.slice(0, 8).map((item) => item.slice(0, 500)),
    options: objective.options.slice(0, 8).map((item) => item.slice(0, 500)),
  }
}

function createRequestFingerprint(input: NativeTaskCreateInput): string {
  return createHash("sha256").update(JSON.stringify({ prompt: input.prompt, scope: input.scope, acceptance: input.acceptance, objective: input.objective, topology: input.topology, requiredContextLength: input.requiredContextLength, requiredCapabilities: input.requiredCapabilities, userTurn: input.userTurn })).digest("hex")
}

export function createNativeTaskEngine(options: NativeTaskEngineOptions) {
  const now = options.now ?? Date.now
  const maxConcurrent = options.maxConcurrent === undefined ? Number.POSITIVE_INFINITY : (options.maxConcurrent === 0 ? Number.POSITIVE_INFINITY : Math.max(1, options.maxConcurrent))
  const taskLocks = new Map<string, Promise<void>>()
  const inPlaceLeases = new Set<string>()
  let pumping: Promise<void> | undefined

  async function save(task: NativeTask): Promise<NativeTask> {
    task.updatedAt = now()
    await options.repository.save(task)
    return task
  }

  async function get(taskID: string): Promise<NativeTask> {
    const task = await options.repository.get(taskID)
    if (task === undefined) throw new Error(`Unknown native task: ${taskID}`)
    return task
  }

  async function belongsTo(task: NativeTask, ancestorID: string): Promise<boolean> {
    let cursor: NativeTask | undefined = task
    while (cursor) {
      if (cursor.id === ancestorID) return true
      cursor = cursor.parentTaskID ? await options.repository.get(cursor.parentTaskID) : undefined
    }
    return false
  }

  async function responsibleOwner(task: NativeTask): Promise<NativeTask> {
    let cursor = task
    while (cursor.parentTaskID && cursor.role !== "planner" && cursor.role !== "executor" && cursor.role !== "reviewer") {
      const parent = await options.repository.get(cursor.parentTaskID)
      if (!parent) break
      cursor = parent
    }
    return cursor.role === "planner" || cursor.role === "executor" || cursor.role === "reviewer" ? cursor : task
  }

  function latestRevision(tasks: NativeTask[], rootID: string, criterionID: string): NativeTask | undefined {
    const revisions = tasks.filter((task) => task.rootTaskID === rootID && task.revisionKey && task.criterionIDs?.includes(criterionID))
    return revisions.reduce<NativeTask | undefined>((latest, task) => !latest || (task.revisionSequence ?? 0) >= (latest.revisionSequence ?? 0) ? task : latest, undefined)
  }

  async function create(input: NativeTaskCreateInput): Promise<NativeTask> {
    if (input.revisionOfTaskID !== undefined || input.revisionEvidenceTaskID !== undefined || input.revisionKey !== undefined) throw new Error("Use revise to create revision work")
    if (input.kind !== "consultation" && input.userTurn) {
      return withTaskLock(`turn:${input.callerSessionID}:${input.userTurn.id}`, async () => {
        const previous = (await options.repository.list()).find((task) => task.parentSessionID === input.callerSessionID && task.userTurnID === input.userTurn?.id && task.id === task.rootTaskID && !task.maintenance)
        if (previous) {
          if (previous.createRequestFingerprint === createRequestFingerprint(input)) return previous
          throw new Error(`This user turn already has objective task ${previous.id}. The changed assignment or criteria were not started; inspect the objective and use judge/revise for follow-up work.`)
        }
        return createTask(input)
      })
    }
    return createTask(input)
  }

  async function judge(taskID: string, callerSessionID: string, criterionID: string, verdict: "accepted" | "revision_needed" | "blocked", evidenceTaskID: string | undefined, evidence: string[], deficiencies: string[]): Promise<NativeTask> {
    return withTaskLock(taskID, async () => {
      const root = await get(taskID)
      if (root.id !== root.rootTaskID || root.rootSessionID !== callerSessionID || root.kind !== "task" || !root.objective) throw new Error("Only the root session can judge its canonical objective")
      if (root.objective.phase === "accepted") throw new Error("Accepted objectives cannot be revised")
      const criterion = root.objective.criteria.find((item) => item.id === criterionID)
      if (!criterion) throw new Error("Unknown objective criterion")
      const source = evidenceTaskID ? await get(evidenceTaskID) : undefined
      if (verdict === "accepted" && (!source || source.state !== "succeeded")) throw new Error("Acceptance requires a successful evidence task")
      if (source && (source.rootTaskID !== root.id || source.kind !== "task" || source.maintenance || source.criterionIDs && !source.criterionIDs.includes(criterionID))) throw new Error("Evidence task is outside this criterion's objective lineage")
      if (verdict !== "blocked") {
        const latest = latestRevision(await options.repository.list(), root.id, criterionID)
        if (latest) {
          if (!isTerminal(latest.state)) throw new Error("Latest revision must finish before another verdict")
          if (verdict === "accepted" && latest.state !== "succeeded") throw new Error("Latest revision must succeed before criterion acceptance")
          if (!source || !await belongsTo(source, latest.id)) throw new Error("Evidence must come from the latest revision lineage")
        }
      }
      if (verdict === "accepted" && evidence.length === 0) throw new Error("Acceptance requires explicit evidence")
      if (verdict !== "accepted" && deficiencies.length === 0) throw new Error("Unaccepted criteria require a deficiency")
      criterion.verdict = verdict
      criterion.evidenceTaskID = evidenceTaskID
      criterion.reviewOwnerTaskID = source ? (await responsibleOwner(source)).id : undefined
      criterion.evidence = evidence
      criterion.deficiencies = deficiencies
      root.objective.phase = root.objective.criteria.some((item) => item.verdict === "blocked") ? "blocked" : root.objective.criteria.some((item) => item.verdict === "revision_needed") ? "revision_needed" : "active"
      return save(root)
    })
  }

  async function accept(taskID: string, callerSessionID: string): Promise<NativeTask> {
    return withTaskLock(taskID, async () => {
      const root = await get(taskID)
      if (root.id !== root.rootTaskID || root.rootSessionID !== callerSessionID || !root.objective) throw new Error("Only the root session can accept its objective")
      if (root.objective.phase === "accepted") return root
      if (root.objective.criteria.some((item) => item.verdict !== "accepted" || !item.evidence?.length)) throw new Error("Every objective criterion needs an accepted verdict and evidence")
      if (root.objective.criteria.some((item) => !item.evidenceTaskID)) throw new Error("Each accepted criterion requires a successful evidence task")
      const evidenceTasks = await Promise.all(root.objective.criteria.map((item) => get(item.evidenceTaskID ?? "")))
      if (evidenceTasks.some((item) => item.state !== "succeeded" || item.rootTaskID !== root.id)) throw new Error("Objective evidence is no longer successful in this lineage")
      root.objective.phase = "accepted"
      return save(root)
    })
  }

  async function revise(input: { rootTaskID: string; callerSessionID: string; sourceTaskID: string; revisionKey: string; prompt: string; criterionIDs: string[] }): Promise<NativeTask> {
    return withTaskLock(input.rootTaskID, async () => reviseLocked(input))
  }

  async function reviseLocked(input: { rootTaskID: string; callerSessionID: string; sourceTaskID: string; revisionKey: string; prompt: string; criterionIDs: string[] }): Promise<NativeTask> {
    const root = await get(input.rootTaskID)
    if (root.id !== root.rootTaskID || root.rootSessionID !== input.callerSessionID || !root.objective) throw new Error("Only the root session can revise its objective")
    const caller = await options.runtime.resolveCaller(input.callerSessionID)
    if (caller.role !== "orchestrator" || caller.rootSessionID !== root.rootSessionID) throw new Error("Revision requires the installed root orchestrator")
    const existing = (await options.repository.list()).find((task) => task.rootTaskID === root.id && task.revisionKey === input.revisionKey)
    if (existing) {
      if (existing.revisionEvidenceTaskID !== input.sourceTaskID || existing.prompt !== input.prompt || JSON.stringify(existing.criterionIDs) !== JSON.stringify(input.criterionIDs)) throw new Error("Revision key already belongs to another request")
      return existing
    }
    if (root.objective.phase === "accepted") throw new Error("Accepted objectives cannot be revised")
    const source = await get(input.sourceTaskID)
    if (source.rootTaskID !== root.id || source.kind !== "task" || !isTerminal(source.state) || source.maintenance || source.criterionIDs && input.criterionIDs.some((id) => !source.criterionIDs?.includes(id))) throw new Error("Revision source must be a completed task covering these criteria")
    if (!input.criterionIDs.length || input.criterionIDs.some((id) => !root.objective?.criteria.some((item) => item.id === id && item.verdict === "revision_needed"))) throw new Error("Revision requires criteria marked revision_needed")
    const prior = (await options.repository.list()).filter((task) => task.rootTaskID === root.id && task.revisionKey !== undefined)
    if (input.criterionIDs.some((id) => prior.filter((task) => task.criterionIDs?.includes(id)).length >= 3)) throw new Error("Revision limit reached for an objective criterion; report the remaining deficiency or blocker")
    const owner = await responsibleOwner(source)
    for (const id of input.criterionIDs) {
      const criterion = root.objective.criteria.find((item) => item.id === id)
      if (criterion?.evidenceTaskID !== source.id || criterion.reviewOwnerTaskID !== owner.id || !criterion.deficiencies?.length) throw new Error("Revision must match the reviewed deficient source and responsible owner")
      const latest = latestRevision(prior, root.id, id)
      if (latest) {
        if (!isTerminal(latest.state)) throw new Error(`Revision ${latest.id} is still active for criterion ${id}`)
        if (!await belongsTo(source, latest.id)) throw new Error(`Review revision ${latest.id} before buying another attempt for criterion ${id}`)
      }
    }
    const revisionSequence = prior.reduce((max, task) => Math.max(max, task.revisionSequence ?? 0), 0) + 1
    const inherited = [root, owner, source]
    const joined = (field: "scope" | "acceptance") => [...new Set(inherited.flatMap(task => task[field] ?? []))].join("\n") || undefined
    const context = Math.max(...inherited.map(task => task.requiredContextLength ?? 0))
    const capabilities = [...new Set(inherited.flatMap(task => task.requiredCapabilities ?? []))]
    const revision = {
      prompt: input.prompt, callerSessionID: input.callerSessionID, kind: "task" as const, revisionEvidenceTaskID: source.id,
      revisionKey: input.revisionKey, revisionSequence, criterionIDs: input.criterionIDs,
      scope: joined("scope"), acceptance: joined("acceptance"), requiredContextLength: context || undefined,
      requiredCapabilities: capabilities.length ? capabilities : undefined,
    }
    if (owner.role === "worker" || owner.role === "explore" || owner.role === "librarian" || owner.role === "research") {
      return createTask({ ...revision, topology: "direct" })
    }
    if (owner.role !== "planner" && owner.role !== "executor" && owner.role !== "reviewer") throw new Error("No responsible role owns this revision")
    if (!owner.decisionId) throw new Error("Responsible department has no durable routing decision")
    return createTask({ ...revision, revisionOfTaskID: owner.id, topology: "department" }, undefined, owner.decisionId)
  }

  async function createResearch(input: NativeTaskResearchInput): Promise<NativeTask> {
    if (!input.executor) throw new Error("Catalog maintenance requires an explicit executor binding")
    const caller = await options.runtime.resolveCaller(input.callerSessionID)
    if (caller.role !== "orchestrator" || caller.rootSessionID !== input.callerSessionID) {
      throw new Error("Catalog research can only be created by the root orchestrator session")
    }
    return createTask({ ...input, kind: "task" }, "catalog-researcher", input.sourceDecisionID, input.executor, input.taskID)
  }

  async function createTask(input: NativeTaskCreateInput, requiredRole?: NativeTask["requiredRole"], sourceDecisionID?: string, executor?: NativeTask["model"], taskID?: string): Promise<NativeTask> {
    const kind = input.kind ?? "task"
    const caller = await options.runtime.resolveCaller(input.callerSessionID)
    const parent = (await options.repository.list()).find((task) => task.sessionID === input.callerSessionID && (task.state === "running" || task.state === "waiting_children" || task.state === "waiting_question"))
    const revisionSource = input.revisionOfTaskID || input.revisionEvidenceTaskID ? await get(input.revisionOfTaskID ?? input.revisionEvidenceTaskID ?? "") : undefined
    const objectiveRoot = revisionSource ? await get(revisionSource.rootTaskID) : parent ? await get(parent.rootTaskID) : undefined
    const parentRole = caller.role
    if (revisionSource && (parentRole !== "orchestrator" || caller.rootSessionID !== objectiveRoot?.rootSessionID || input.callerSessionID !== caller.rootSessionID)) {
      throw new Error("Revision assignment no longer belongs to the root orchestrator")
    }
    if (caller.rootSessionID !== input.callerSessionID && parent === undefined) throw new Error("Inactive managed session cannot create a detached root task")
    if (parent !== undefined && (parent.role !== caller.role || parent.rootSessionID !== caller.rootSessionID)) {
      throw new Error("OpenCode session role or lineage does not match persisted task state")
    }
    assertCanCreate(parentRole, kind)
    if (parent !== undefined && (parent.state === "waiting_question" || parent.state === "waiting_children")) {
      throw new Error("A task can only spawn while its session is actively running")
    }
    if (kind === "consultation" && !caller.model) throw new Error("Select a session model before starting an advisor consultation")
    const excludedAdvisors = kind === "consultation" && caller.model ? [caller.model] : []
    if (input.differentFromTaskID !== undefined) {
      const previous = await options.repository.get(input.differentFromTaskID)
      if (kind !== "consultation" || previous?.parentSessionID !== input.callerSessionID || previous.kind !== "consultation" || previous.state !== "succeeded" || !previous.model) {
        throw new Error("A second opinion requires a completed consultation from this session")
      }
      if (!excludedAdvisors.some(model => sameModel(model, previous.model))) excludedAdvisors.push(previous.model)
    }
    const id = taskID ?? createNativeTaskID()
    if (taskID) {
      const existing = await options.repository.get(taskID)
      if (existing) {
        if (!existing.maintenance || existing.sourceDecisionID !== sourceDecisionID || existing.rootSessionID !== caller.rootSessionID) throw new Error("Maintenance task ID belongs to another assignment")
        return existing
      }
    }
    const timestamp = now()
    const objective: NativeObjective | undefined = kind === "task" && !parent && !revisionSource && !executor ? { text: input.userTurn?.text ?? input.objective?.text ?? input.prompt, criteria: [...(input.userTurn ? [{ id: "original_goal", text: input.userTurn.text }] : []), ...(input.objective?.criteria?.length ? input.objective.criteria : input.userTurn ? [] : [{ id: "completion", text: input.acceptance ?? input.prompt }])].map((item) => ({ ...item, verdict: "pending" as const })), constraints: input.objective?.constraints ?? [], options: input.objective?.options ?? [], phase: "active" } : undefined
    if (objective && new Set(objective.criteria.map((item) => item.id)).size !== objective.criteria.length) throw new Error("Objective criterion IDs must be unique")
    const priorObjective = objectiveRoot?.objective
    const inheritedObjective = priorObjective && {
      ...objectiveCapsule(priorObjective),
      ...(revisionSource ? { constraints: [...priorObjective.constraints] } : {}),
    }
    const task: NativeTask = {
      id,
      rootTaskID: revisionSource?.rootTaskID ?? parent?.rootTaskID ?? id,
      ...(parent !== undefined || revisionSource !== undefined ? { parentTaskID: parent?.id ?? revisionSource?.id } : {}),
      ...(objective ? { objective, objectiveContext: objectiveCapsule(objective) } : { objectiveContext: inheritedObjective }),
      ...(input.topology !== undefined ? { topology: input.topology } : {}),
      ...(input.revisionOfTaskID ? { revisionOfTaskID: input.revisionOfTaskID } : {}),
      ...(input.revisionKey ? { revisionKey: input.revisionKey, revisionSequence: input.revisionSequence } : {}),
      ...(kind === "task" ? { criterionIDs: input.criterionIDs ?? parent?.criterionIDs ?? revisionSource?.criterionIDs ?? objective?.criteria.map((item) => item.id) } : {}),
      ...(input.revisionEvidenceTaskID ? { revisionEvidenceTaskID: input.revisionEvidenceTaskID } : {}),
      ...(input.userTurn ? { userTurnID: input.userTurn.id, objectiveSource: "user_turn" as const } : objective ? { objectiveSource: "assignment" as const } : {}),
      ...(input.userTurn ? { createRequestFingerprint: createRequestFingerprint(input) } : {}),
      rootSessionID: caller.rootSessionID,
      parentSessionID: input.callerSessionID,
      kind,
      ...(excludedAdvisors.length ? { excludedAdvisors } : {}),
      parentRole,
      ...(requiredRole !== undefined ? { requiredRole } : {}),
      ...(sourceDecisionID !== undefined ? { sourceDecisionID } : {}),
      ...(executor ? { maintenance: true as const, model: executor } : {}),
      decisionId: id,
      state: "queued",
      prompt: input.prompt,
      requiredContextLength: input.requiredContextLength,
      requiredCapabilities: input.requiredCapabilities,
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
      ...(input.acceptance !== undefined ? { acceptance: input.acceptance } : {}),
      createdAt: timestamp,
      updatedAt: timestamp,
      attempts: 0,
      routeStatus: "pending",
      activeTools: [],
      childTaskIDs: [],
      processedEventIDs: [],
      lastActivityAt: timestamp,
    }
    await withTaskLock(id, async () => {
      await save(task)
      const assignment = routeInput(task)
      const routed = executor
        ? await options.router.bindResearch?.({ ...assignment, sourceDecisionID }, executor) ?? { kind: "unavailable" as const, reason: "Router does not support explicit maintenance binding" }
        : await options.router.route(assignment)
      applyRoute(task, routed)
      await save(task)
    })
    if (!revisionSource) await linkToParent(task)
    if (task.state === "queued") await pump()
    if (task.delivery?.status === "pending") await controls.deliver(task.id)
    return get(task.id)
  }

  async function linkToParent(task: NativeTask): Promise<void> {
    if (task.parentTaskID === undefined) return
    await withTaskLock(task.parentTaskID, async () => {
      const parent = await get(task.parentTaskID ?? "")
      if (!parent.childTaskIDs.includes(task.id)) parent.childTaskIDs.push(task.id)
      await save(parent)
    })
  }

  async function pump(): Promise<void> {
    if (pumping !== undefined) return pumping
    pumping = pumpQueue().finally(() => { pumping = undefined })
    return pumping
  }

  async function pumpQueue(): Promise<void> {
    const deferredRetries = new Set<string>()
    while (true) {
      const tasks = await options.repository.list()
      const active = tasks.filter((task) => task.state === "running").length
      if (active >= maxConcurrent) return
      let next: NativeTask | undefined
      for (const task of tasks) {
        if (task.workerRetryAt !== undefined && (task.workerRetryAt > now() || deferredRetries.has(task.id))) continue
        if (task.state !== "queued" || task.routeStatus === "pending" || !hasCapacity(task, tasks, maxConcurrent, options.providerConcurrency, options.modelConcurrency, options.defaultConcurrency ?? 5)) continue
        if (tasks.some((candidate) => candidate.failureObservationError !== undefined && sameModel(candidate.model, task.model))) continue
        if (task.maintenance && (tasks.some((candidate) => !candidate.maintenance && ["awaiting_selection", "queued", "running", "waiting_children", "waiting_question"].includes(candidate.state)) || options.canRunMaintenance && !await options.canRunMaintenance(task))) continue
        next = task
        break
      }
      if (next === undefined) return
      const taskID = next.id
      if (next.workerRetryAt !== undefined && next.replacementStart !== "pending") {
        const outcome = await withTaskLock(taskID, async () => workerContinuity.startScheduled(await get(taskID)))
        if (outcome === "pending") deferredRetries.add(taskID)
        else if (outcome === "failed") {
          const failed = await controls.deliver(taskID)
          if (failed.parentTaskID !== undefined) await retryChildWake(await get(failed.parentTaskID), false)
        }
        continue
      }
      if (options.router.revalidateSelected !== undefined && !(await revalidateQueued(next.id))) continue
      await withTaskLock(next.id, async () => {
        const current = await get(next.id)
        if (current.state !== "queued" || current.routeStatus === "pending") return
        if (current.maintenance && options.canRunMaintenance && !await options.canRunMaintenance(current)) return
        const latest = await options.repository.list()
        if (current.maintenance && latest.some(candidate => !candidate.maintenance && ["awaiting_selection", "queued", "running", "waiting_children", "waiting_question"].includes(candidate.state))) return
        if (!hasCapacity(current, latest, maxConcurrent, options.providerConcurrency, options.modelConcurrency, options.defaultConcurrency ?? 5)) return
        if (latest.some(candidate => candidate.failureObservationError !== undefined && sameModel(candidate.model, current.model))) return
        await runNativeTask(current, {
          repository: options.repository,
          runtime: options.runtime,
          save,
          now,
          onAllocated: task => recordDispatch(task, true),
          requireDispatchReceipt: options.router.recordDispatch !== undefined,
          revalidateSelected: options.router.revalidateSelected,
          onResume: controls.resumeExecution,
          consumeInPlaceLease: (taskID) => inPlaceLeases.delete(taskID),
        })
        const finished = await get(current.id)
        if (finished.state === "failed") await recordOutcome(finished)
      })
    }
  }

  async function revalidateQueued(taskID: string): Promise<boolean> {
    let valid = false
    await withTaskLock(taskID, async () => {
      const task = await get(taskID)
      if (task.state !== "queued" || task.decisionId === undefined) return
      // Resolve an ambiguous send before revalidation can rewrite its decision
      // or offer reselection. Never treat that session as an empty allocation.
      if (options.router.recordDispatch && task.sessionID && task.replacementStart !== "pending" &&
          (!task.failedWorkerAttempt || options.runtime.hasOriginalPrompt) && task.firstPrompt !== "ready" && task.firstPrompt !== "submitted") {
        try { await confirmOriginalSubmission(task, options.runtime) } catch (error) {
          task.state = "failed"
          task.result = task.error = errorText(error)
          if (task.dispatchStatus !== "recorded") task.dispatchStatus = "launch_denied"
          task.delivery = { status: "pending", attempts: 0 }
          await save(task)
          return
        }
        await save(task)
      }
      // Existing work cannot be rebound. Its final runtime admission checks
      // the exact receipt against live eligibility without mutating the offer.
      if (options.router.recordDispatch && options.runtime.hasOriginalPrompt && task.sessionID && task.firstPrompt === "submitted") {
        valid = true
        return
      }
      const result = await options.router.revalidateSelected?.(task.decisionId, task.parentSessionID, undefined, task.firstPrompt === "ready" ? task.sessionID : undefined)
      if (result === undefined) { valid = true; return }
      if (result.kind === "selected" && result.role === task.role && sameModel(result.model, task.model) && result.model.variant === task.model?.variant) {
        if (task.sessionID === undefined) task.decisionId = result.decisionId
        await save(task)
        valid = true
      } else {
        if (task.maintenance) {
          task.state = "failed"
          task.error = "Configured maintenance executor is no longer eligible"
          task.delivery = undefined
          await save(task)
          return
        }
        if (task.replacementStart === "pending") {
          task.state = "failed"
          task.workerRetryAt = undefined
          task.error = "The replacement model is no longer available within the original assignment's price and policy bounds. Review the model pool before creating another task."
          task.result = task.error
          task.delivery = { status: "pending", attempts: 0 }
          await save(task)
          return
        }
        if (task.sessionID && task.firstPrompt === "ready" && result.kind !== "selected") {
          releaseUnstartedSession(task)
          applyRoute(task, result)
          await save(task)
          return
        }
        if (task.sessionID !== undefined) {
          task.state = "interrupted"
          task.error = "The original model assignment is no longer available for this existing session. Resume requires the original assignment."
          await save(task)
          return
        }
        applyRoute(task, result)
        await save(task)
      }
    })
    const latest = await get(taskID)
    if (latest.state === "failed" && latest.delivery?.status === "pending") await controls.deliver(taskID)
    return valid
  }

  async function retryChildWake(task: NativeTask, resumeNow = true): Promise<void> {
    let shouldResume = false
    await withTaskLock(task.id, async () => {
      const current = await get(task.id)
      if (current.waitForTaskID !== undefined) return
      if (current.executionOutcome !== undefined && await allChildrenTerminal(current)) current.executionOutcome = undefined
      await signalTaskChildrenDone(current, { repository: options.repository, runtime: options.runtime, save })
      if (current.state === "queued" && current.parentWakeMessage !== undefined) shouldResume = true
    })
    if (shouldResume && resumeNow) await pump()
  }

  async function wakeParentForQuestion(childTaskID: string, questionID: string): Promise<boolean> {
    const child = await get(childTaskID)
    if (child.state !== "waiting_question" || child.question?.id !== questionID || child.answer !== undefined) return true
    if (child.parentTaskID === undefined) return true
    let accepted = false
    await withTaskLock(child.parentTaskID, async () => {
      const parent = await get(child.parentTaskID ?? "")
      if (parent.waitForTaskID === child.id || isTerminal(parent.state)) { accepted = true; return }
      if (parent.state === "queued" && parent.parentWakeID === `question:${child.id}:${questionID}`) { accepted = true; return }
      if (parent.state !== "waiting_children" || parent.waitForTaskID !== undefined) return
      parent.state = "queued"
      parent.executionOutcome = undefined
      parent.parentWakeMessage = `A child task is waiting for a decision. Task ID: ${child.id}. Question ID: ${questionID}. ${child.question?.prompt}. Options: ${JSON.stringify(child.question?.options ?? [])}. Inspect detail if needed. Use momo_task answer with this task ID, question ID, and your answer before continuing.`
      parent.parentWakeID = `question:${child.id}:${questionID}`
      await save(parent)
      accepted = true
    })
    if (accepted) await pump()
    return accepted
  }

  async function releaseWaitSlot(taskID: string, callerSessionID: string): Promise<string | undefined> {
    const parent = (await options.repository.list()).find((task) => task.sessionID === callerSessionID && task.childTaskIDs.includes(taskID) && task.state === "running")
    if (parent === undefined) return undefined
    let released = false
    await withTaskLock(parent.id, async () => {
      const current = await get(parent.id)
      if (current.state !== "running" || !current.childTaskIDs.includes(taskID)) return
      current.waitForTaskID = taskID
      current.state = "waiting_children"
      await save(current)
      released = true
    })
    if (!released) return undefined
    await pump()
    return parent.id
  }

  async function resumeWaitSlot(parentTaskID: string, taskID: string): Promise<void> {
    let queued = false
    await withTaskLock(parentTaskID, async () => {
      const parent = await get(parentTaskID)
      if (parent.waitForTaskID !== taskID || isTerminal(parent.state)) return
      parent.waitForTaskID = undefined
      parent.state = "queued"
      parent.resumeInPlace = true
      await save(parent)
      inPlaceLeases.add(parentTaskID)
      queued = true
    })
    if (queued) await pump()
  }

  async function finishFromInspection(task: NativeTask, result: { state: "succeeded" | "failed"; result?: string; error?: string }): Promise<void> {
    if (await hasOpenChildren(task)) {
      task.state = "waiting_children"
      task.executionOutcome = result
      if (result.state === "failed" && result.error !== undefined && options.onExecutionFailure) markNativeExecutionFailurePending(task, result.error)
      await save(task)
      if (result.state === "failed" && result.error !== undefined) await observeNativeExecutionFailure(task, result.error, { onExecutionFailure: options.onExecutionFailure, save })
      return
    }
    if (result.state === "failed" && result.error !== undefined && await workerContinuity.observe(task, result.error)) {
      if (task.state === "failed") await recordOutcome(task)
      return
    }
    task.state = result.state
    task.result = result.result ?? (result.error ? `Task failed: ${result.error}` : "Task completed without a text result.")
    if (result.error !== undefined) task.error = result.error
    task.delivery = { status: "pending", attempts: 0 }
    if (result.state === "failed" && result.error !== undefined && options.onExecutionFailure) markNativeExecutionFailurePending(task, result.error)
    await save(task)
    if (result.state === "failed" && result.error !== undefined) await observeNativeExecutionFailure(task, result.error, { onExecutionFailure: options.onExecutionFailure, save })
    await recordOutcome(task)
  }

  async function failMissingSession(task: NativeTask): Promise<void> {
    task.state = "failed"
    task.error = "The persisted OpenCode child session no longer exists."
    task.result = task.error
    task.delivery = { status: "pending", attempts: 0 }
    await save(task)
    await recordOutcome(task)
  }

  async function hasOpenChildren(task: NativeTask): Promise<boolean> {
    return !(await allChildrenTerminal(task))
  }

  async function allChildrenTerminal(task: NativeTask): Promise<boolean> {
    if (task.childTaskIDs.length === 0) return true
    const children = await Promise.all(task.childTaskIDs.map((id) => options.repository.get(id)))
    return children.every((child) => child !== undefined && isTerminal(child.state))
  }

  async function recordDispatch(task: NativeTask, launch = false): Promise<void> {
    if (task.dispatchStatus === "recorded" || task.decisionId === undefined || task.sessionID === undefined || task.role === undefined || task.model === undefined) return
    const requiresReceipt = task.dispatchStatus === "launch_pending"
    if (requiresReceipt && options.router.recordDispatch === undefined) return
    if (!requiresReceipt) task.dispatchStatus = "pending"
    await save(task)
    try {
      await options.router.recordDispatch?.(task.decisionId, { taskId: task.id, sessionId: task.sessionID, role: task.role, model: task.model }, task.parentSessionID)
      task.dispatchStatus = "recorded"
      task.dispatchError = undefined
      await save(task)
    } catch (error) {
      task.dispatchError = errorText(error)
      if (requiresReceipt) {
        task.dispatchStatus = "launch_pending"
        throw error
      }
      await save(task)
      if (launch && error instanceof NativeAssessedTransportError) throw error
    }
  }

  async function recordOutcome(task: NativeTask, state = task.state): Promise<void> {
    if (task.state === "cancelled" || task.dispatchStatus === "launch_denied" || task.outcomeStatus === "recorded" ||
      task.outcomeStatus === "not_observed" || task.decisionId === undefined || task.role === undefined || task.model === undefined || !isTerminal(state)) return
    const needsRuntimeEvidence = Boolean(options.router.recordDispatch && options.runtime.hasOriginalPrompt)
    if (needsRuntimeEvidence && (!task.sessionID || task.dispatchStatus !== "recorded")) {
      task.outcomeStatus = "not_observed"
      await save(task)
      return
    }
    if (task.sessionID !== undefined) {
      try {
        const inspection = await options.runtime.inspect(task.sessionID)
        if (inspection.usage !== undefined) task.usage = inspection.usage
        if (needsRuntimeEvidence && (inspection.state !== state || inspection.modelRunObserved !== true ||
            (task.firstPrompt !== "submitted" && !await options.runtime.hasOriginalPrompt?.(task)))) {
          if (inspection.state !== "running") task.outcomeStatus = "not_observed"
          await save(task)
          return
        }
      } catch (error) {
        task.usageError = errorText(error)
        if (needsRuntimeEvidence) { await save(task); return }
      }
      if (task.usage !== undefined || task.usageError !== undefined) {
        await save(task)
      }
    }
    task.outcomeStatus = "pending"
    await save(task)
    try {
      await options.router.recordOutcome?.(task.decisionId, {
        model: task.model,
        role: task.role,
        taskKind: task.kind,
        result: state === "succeeded" ? "success" : state === "failed" ? "failure" : state === "interrupted" ? "timeout" : "unknown",
        provenance: "runtime",
        taskId: task.id,
        ...(task.sessionID !== undefined ? { sessionId: task.sessionID } : {}),
        verification: "unknown",
        ...(task.usage !== undefined ? { inputTokens: task.usage.inputTokens, outputTokens: task.usage.outputTokens } : {}),
        ...(task.startedAt !== undefined ? { durationMs: Math.max(0, now() - task.startedAt) } : {}),
      }, task.parentSessionID)
      task.outcomeStatus = "recorded"
      await save(task)
    } catch (error) {
      task.outcomeError = errorText(error)
      await save(task)
    }
  }

  async function retryRouterRecords(task: NativeTask): Promise<void> {
    if (task.sessionID !== undefined && task.role !== undefined && task.model !== undefined && (task.dispatchStatus === undefined || task.dispatchStatus === "pending")) {
      if (!options.router.recordDispatch || task.firstPrompt === "submitted" || await options.runtime.hasOriginalPrompt?.(task)) await recordDispatch(task)
    }
    if (isTerminal(task.state) && task.outcomeStatus !== "recorded") await recordOutcome(task)
  }

  async function withTaskLock<T>(taskID: string, action: () => Promise<T>): Promise<T> {
    const previous = taskLocks.get(taskID) ?? Promise.resolve()
    let release = () => {}
    const next = new Promise<void>((resolve) => { release = resolve })
    const queued = previous.then(() => next)
    taskLocks.set(taskID, queued)
    await previous
    try { return await action() } finally {
      release()
      if (taskLocks.get(taskID) === queued) taskLocks.delete(taskID)
    }
  }

  const controls = createNativeTaskControls({
    options,
    now,
    get,
    save,
    withTaskLock,
    pump,
    wakeParentForQuestion,
    releaseWaitSlot,
    resumeWaitSlot,
    recordOutcome,
    retryChildWake,
    finishFromInspection,
    failMissingSession,
  })
  const workerContinuity = createWorkerContinuity({
    options, now, save, recordRejectedOutcome: (task) => recordOutcome(task, "failed"),
  })
  const lifecycle = createNativeTaskLifecycle({
    options,
    now,
    get,
    save,
    withTaskLock,
    inPlaceLeases,
    workerContinuity,
    pump,
    controls,
    retryChildWake,
    recordOutcome,
    retryRouterRecords,
    finishFromInspection,
    failMissingSession,
    linkToParent,
  })
  return { create, createResearch, judge, accept, revise, ...controls, ...lifecycle }
}


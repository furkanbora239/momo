import { workerRetryDeadline } from "./worker-continuity"
import { errorText } from "./lifecycle"
import { applyRoute, releaseUnstartedSession } from "./guards"
import { NativeAssessedTransportError } from "../native-routing"
import { NativeContinuationDenied, NativeSubmissionUnconfirmed } from "./continuation"
import type { NativeTask, NativeTaskRepository, NativeTaskRouter, NativeTaskRuntime } from "./types"

// A returned start() only initiates an async request. Missing old markers and
// a crash with a send in flight both require positive backend evidence.
export async function confirmOriginalSubmission(task: NativeTask, runtime: NativeTaskRuntime): Promise<void> {
  if (!await runtime.hasOriginalPrompt?.(task)) throw new NativeSubmissionUnconfirmed(
    `${task.failedWorkerAttempt ? "Replacement" : "Initial"} prompt submission is unconfirmed. Inspect the session before creating another task.`)
  task.firstPrompt = "submitted"
}

export async function runNativeTask(
  task: NativeTask,
  deps: {
    repository: NativeTaskRepository
    runtime: NativeTaskRuntime
    save: (task: NativeTask) => Promise<NativeTask>
    now: () => number
    onAllocated: (task: NativeTask) => Promise<void>
    requireDispatchReceipt: boolean
    onResume: (task: NativeTask) => Promise<void>
    consumeInPlaceLease: (taskID: string) => boolean
    revalidateSelected?: NativeTaskRouter["revalidateSelected"]
  },
): Promise<void> {
  if (deps.consumeInPlaceLease(task.id)) {
    task.resumeInPlace = undefined
    task.state = "running"
    task.lastActivityAt = deps.now()
    await deps.save(task)
    return
  }
  task.resumeInPlace = undefined
  if (task.role === undefined || task.model === undefined) {
    task.state = "failed"
    task.error = "Queued task has no selected role or model."
    task.result = task.error
    task.delivery = { status: "pending", attempts: 0 }
    await deps.save(task)
    return
  }
  task.state = "running"
  if (task.replacementStart !== "pending" || task.attempts < 2) task.attempts += 1
  task.lastActivityAt = deps.now()
  task.startedAt ??= deps.now()
  await deps.save(task)
  const firstLaunch = (task.sessionID === undefined || task.firstPrompt === "ready") && !task.maintenance && !task.failedWorkerAttempt
  try {
    if (task.sessionID === undefined) {
      const session = await deps.runtime.createSession({
        taskID: task.id,
        rootSessionID: task.rootSessionID,
        parentSessionID: task.parentSessionID,
        role: task.role,
        model: task.model,
        ...(task.failedWorkerAttempt ? { replacement: true as const } : {}),
        ...(task.allocationGeneration !== undefined ? { allocationGeneration: task.allocationGeneration } : {}),
      })
      task.sessionID = session.sessionID
      // Persist the gate with the allocation. Restart must not treat this
      // empty, unreceipted session as an ordinary continuation.
      const requireReceipt = deps.requireDispatchReceipt && task.replacementStart !== "pending"
      if (requireReceipt) {
        task.dispatchStatus = "launch_pending"
        task.firstPrompt = "ready"
      }
      await deps.save(task)
      if (task.replacementStart !== "pending") {
        await deps.onAllocated(task)
        if (requireReceipt && task.dispatchStatus !== "recorded") throw new Error("Initial dispatch could not be recorded.")
        if (!requireReceipt) {
          await deps.runtime.start({ sessionID: task.sessionID, prompt: buildTaskPrompt(task) })
          return
        }
      }
    }
    if (task.replacementStart === "pending") {
      const deadlineAt = workerRetryDeadline(task.workerRetryAt)
      await deps.onAllocated(task)
      if (task.dispatchStatus !== "recorded") throw new Error("Replacement dispatch could not be recorded. Review provider availability before continuing.")
      if (deadlineAt !== undefined && deps.now() >= deadlineAt) throw new Error("The provider retry window expired before launch. Check availability before creating another task.")
      task.replacementStart = "issued"
      if (deps.runtime.hasOriginalPrompt) task.firstPrompt = "sending"
      task.workerRetryAt = undefined
      await deps.save(task)
      await deps.runtime.start({ sessionID: task.sessionID, prompt: buildTaskPrompt(task), deadlineAt })
      return
    }
    if (task.dispatchStatus === "launch_pending") throw new Error("Initial dispatch was not recorded before recovery. Create a new task.")
    if (task.firstPrompt === "ready") {
      if (task.dispatchStatus !== "recorded") throw new Error("Initial dispatch has no receipt.")
      task.firstPrompt = "sending"
      await deps.save(task)
      await deps.runtime.start({ sessionID: task.sessionID, prompt: buildTaskPrompt(task) })
      return
    }
    if (deps.requireDispatchReceipt && (!task.failedWorkerAttempt || deps.runtime.hasOriginalPrompt) && task.firstPrompt !== "submitted") {
      await confirmOriginalSubmission(task, deps.runtime)
      await deps.save(task)
    }
    await deps.onResume(task)
  } catch (error) {
    let failure = error
    if (firstLaunch && task.decisionId && task.sessionID && error instanceof NativeAssessedTransportError) {
      const result = await deps.revalidateSelected?.(task.decisionId, task.parentSessionID, error, task.sessionID).catch(revalidationError => {
        failure = revalidationError
        return undefined
      })
      if (result?.kind === "awaiting_selection") {
        // No prompt was issued. Preserve task/decision history, but never reuse
        // the old empty session with a different caller-selected assignment.
        releaseUnstartedSession(task)
        applyRoute(task, result)
        await deps.save(task)
        return
      }
    }
    task.error = errorText(failure)
    if (!task.failedWorkerAttempt && deps.requireDispatchReceipt && task.sessionID && task.dispatchStatus !== "recorded") {
      task.dispatchStatus = "launch_denied"
      task.dispatchError = task.error
    }
    task.workerRetryAt = undefined
    if (failure instanceof NativeContinuationDenied) task.state = "interrupted"
    else if (!(failure instanceof NativeSubmissionUnconfirmed) && task.answerStatus === "pending") task.state = "waiting_question"
    else if (!(failure instanceof NativeSubmissionUnconfirmed) && task.parentWakeMessage !== undefined) task.state = "waiting_children"
    else {
      task.state = "failed"
      task.result = task.error
      task.delivery = { status: "pending", attempts: 0 }
    }
    await deps.save(task)
  }
}

function buildTaskPrompt(task: NativeTask): string {
  const sections = [task.prompt]
  if (task.objectiveContext !== undefined && task.kind === "task") {
    const objective = task.objectiveContext
    sections.push(`Root objective capsule:\n${objective.text.slice(0, 1200)}`)
    if (objective.constraints.length) sections.push(`Inherited constraints:\n${objective.constraints.join("\n")}`)
    if (objective.options.length) sections.push(`Available options (not requirements):\n${objective.options.slice(0, 8).map((item) => item.slice(0, 500)).join("\n")}`)
    const relevant = task.criterionIDs === undefined ? objective.criteria : objective.criteria.filter((criterion) => task.criterionIDs?.includes(criterion.id))
    if (relevant.length) sections.push(`Relevant criteria:\n${relevant.map((criterion) => `${criterion.id}: ${criterion.text}`).join("\n")}`)
  }
  if (task.scope !== undefined) sections.push(`Scope:\n${task.scope}`)
  if (task.acceptance !== undefined) sections.push(`Acceptance criteria:\n${task.acceptance}`)
  if (task.kind === "consultation") sections.push("Provide concise advice. Do not execute the requested work.")
  if (task.role === "advisor") sections.push("Use read-only research tools only. Do not spawn tasks or modify files.")
  return sections.join("\n\n")
}

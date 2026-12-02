// MODIFIED: optional low-context monitoring while retaining full inspection.
import type { NativeTask } from "../native-task"
import { compactTask } from "./task-tool-output"

export function nextTaskActions(task: Pick<NativeTask, "id" | "rootTaskID" | "state" | "kind" | "parentSessionID" | "rootSessionID" | "questionEscalated" | "objective">, callerSessionID?: string): readonly string[] {
  const ownsObjective = task.id === task.rootTaskID && task.rootSessionID === callerSessionID && task.objective !== undefined
  const objectiveActions = () => {
    const criteria = task.objective?.criteria ?? []
    if (task.objective?.phase === "accepted") return ["objective", "result"]
    if (criteria.every((criterion) => criterion.verdict === "accepted" && criterion.evidence?.length)) return ["accept"]
    return ["objective", ...(criteria.some((criterion) => criterion.verdict === "revision_needed") ? ["revise"] : []), "judge", "result"]
  }
  switch (task.state) {
    case "awaiting_selection": return callerSessionID === task.parentSessionID ? ["candidates", "select"] : ["candidates"]
    case "waiting_question": return task.kind === "task" && (callerSessionID === task.parentSessionID || task.questionEscalated && callerSessionID === task.rootSessionID) ? ["detail", "answer"] : ["detail"]
    case "interrupted": return task.kind === "task" ? ["detail", "resume", "cancel"] : ["detail"]
    case "succeeded": return ownsObjective ? objectiveActions() : ["result"]
    case "failed": case "cancelled": return ownsObjective ? objectiveActions() : ["detail", "result"]
    default: return task.kind === "task" ? ["await_notification", "wait", "cancel"] : ["await_notification", "wait"]
  }
}

export function taskToolView(task: NativeTask, view?: "brief" | "full", callerSessionID?: string) {
  const full = compactTask(task)
  if (view !== "brief") return full
  return {
    id: full.id, state: full.state, decisionId: full.selection.required ? full.decisionId : undefined,
    role: full.role, model: full.model, error: full.error, question: full.question, objective: full.objective, topology: full.topology, revisionOfTaskID: full.revisionOfTaskID,
    resultInfo: full.resultInfo ? { available: true, length: full.resultInfo.length, previewOmitted: true } : undefined, verification: full.execution.verification,
    nextActions: nextTaskActions(task, callerSessionID),
  }
}

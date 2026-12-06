export type NativeTaskKind = "task" | "consultation"
export type NativeObjectiveCriterion = { id: string; text: string; verdict: "pending" | "accepted" | "revision_needed" | "blocked"; evidenceTaskID?: string; reviewOwnerTaskID?: string; evidence?: string[]; deficiencies?: string[] }
export type NativeObjective = { text: string; criteria: NativeObjectiveCriterion[]; constraints: string[]; options: string[]; phase: "active" | "revision_needed" | "blocked" | "accepted" }
export type NativeObjectiveContext = { text: string; criteria: { id: string; text: string }[]; constraints: string[]; options: string[] }
export type NativeTaskState =
  | "awaiting_selection"
  | "queued"
  | "running"
  | "waiting_question"
  | "waiting_children"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "interrupted"

export type NativeTaskRole =
  | "orchestrator"
  | "planner"
  | "executor"
  | "reviewer"
  | "worker"
  | "explore"
  | "librarian"
  | "research"
  | "catalog-researcher"
  | "advisor"

export type NativeModelRef = { providerID: string; id: string; variant?: string }
export type NativeCandidate = {
  role: NativeTaskRole
  model: NativeModelRef
  facts?: unknown
  knowledge?: unknown
  probability?: number
  rationale?: string
}

export const nativeTaskCapabilities = ["vision", "audio", "video"] as const
export type NativeTaskRequirements = { requiredContextLength?: number; requiredCapabilities?: readonly (typeof nativeTaskCapabilities[number])[] }

export type NativeRouteInput = NativeTaskRequirements & {
  topology?: "direct" | "department"
  decisionId?: string
  prompt: string
  scope?: string
  acceptance?: string
  parentRole: NativeTaskRole
  requiredRole?: NativeTaskRole
  sourceDecisionID?: string
  excludedAdvisors?: readonly NativeModelRef[]
  rootSessionID: string
  parentSessionID: string
  kind: NativeTaskKind
}

export type NativeRouteResult =
  | { kind: "selected"; decisionId: string; role: NativeTaskRole; model: NativeModelRef; topology?: "direct" | "department"; rationale?: string }
  | { kind: "awaiting_selection"; decisionId: string; reason: string; candidates: readonly NativeCandidate[]; topology?: "direct" | "department"; rationale?: string }
  | { kind: "unavailable"; reason: string }

export type NativeTaskRouter = {
  route(input: NativeRouteInput): Promise<NativeRouteResult>
  bindResearch?(input: NativeRouteInput, model: NativeModelRef): Promise<NativeRouteResult>
  select(
    decisionId: string,
    model: NativeModelRef,
    role: NativeTaskRole,
    callerSessionID: string,
  ): Promise<NativeRouteResult>
  selectWorkerReplacement?(input: { decisionId: string; taskID: string; sessionID: string; callerSessionID: string; excludeProvider: boolean; retryOriginal?: true }): Promise<NativeRouteResult>
  revalidateSelected?(decisionId: string, callerSessionID: string, denied?: import("../native-routing").NativeAssessedTransportError, unsentSessionID?: string): Promise<NativeRouteResult>
  recordDispatch?(decisionId: string, dispatch: { taskId: string; sessionId: string; role: NativeTaskRole; model: NativeModelRef }, callerSessionID: string): Promise<void>
  recordOutcome?(decisionId: string, outcome: {
    model: NativeModelRef
    role: NativeTaskRole | string
    taskKind: NativeTaskKind
    result: "success" | "failure" | "timeout" | "unknown"
    provenance: "runtime"
    durationMs?: number
    inputTokens?: number
    outputTokens?: number
    taskId?: string
    sessionId?: string
    verification?: "unknown" | "tests" | "artifact"
  }, callerSessionID: string): Promise<void>
}

export type NativeTaskQuestion = {
  id: string
  prompt: string
  transport?: "parent"
  options?: string[]
  form?: Record<string, unknown>
}

export type NativeTaskToolActivity = { id: string; name: string; startedAt: number }
export type NativeTaskUsage = { inputTokens: number; outputTokens: number; scope: "session_cumulative" }
export type NativeTaskDeliveryReceipt = { status: "admitted" | "delivered" }
export type NativeTaskDelivery = { receiptVersion?: 2; aggregateTaskID?: string; originalMessageID?: string; status: "pending" | "admitted" | "delivered"; admittedAt?: number; messageID?: string; attemptedAt?: number; deliveredAt?: number; attempts: number; lastError?: string }

export type NativeFailedWorkerAttempt = {
  model: NativeModelRef
  sessionID: string
  decisionId: string
  failureID: string
  reason: "rate_limit" | "payment_required"
  failedAt: number
}

export type NativeTask = NativeTaskRequirements & {
  id: string
  rootTaskID: string
  objective?: NativeObjective
  objectiveContext?: NativeObjectiveContext
  topology?: "direct" | "department"
  topologyRationale?: string
  revisionOfTaskID?: string
  revisionEvidenceTaskID?: string
  revisionKey?: string
  revisionSequence?: number
  criterionIDs?: string[]
  userTurnID?: string
  createRequestFingerprint?: string
  objectiveSource?: "user_turn" | "assignment"
  parentTaskID?: string
  rootSessionID: string
  parentSessionID: string
  sessionID?: string
  kind: NativeTaskKind
  parentRole: NativeTaskRole
  role?: NativeTaskRole
  requiredRole?: NativeTaskRole
  sourceDecisionID?: string
  excludedAdvisors?: readonly NativeModelRef[]
  maintenance?: true
  model?: NativeModelRef
  firstPrompt?: "ready" | "sending" | "submitted"
  resumePromptAttempt?: number
  dispatchStatus?: "pending" | "recorded" | "launch_pending" | "launch_denied"
  outcomeStatus?: "pending" | "recorded" | "not_observed"
  routeStatus?: "pending" | "routed"
  startedAt?: number
  dispatchError?: string
  outcomeError?: string
  failureObservationError?: string
  usage?: NativeTaskUsage
  usageError?: string
  decisionId?: string
  candidates?: readonly NativeCandidate[]
  state: NativeTaskState
  prompt: string
  scope?: string
  acceptance?: string
  createdAt: number
  updatedAt: number
  attempts: number
  allocationGeneration?: number
  pendingWorkerFailure?: { error: string; observedAt: number }
  failedWorkerAttempt?: NativeFailedWorkerAttempt
  workerRetryAt?: number
  replacementStart?: "pending" | "issued"
  toolStarted?: true
  progress?: string
  activeTools: NativeTaskToolActivity[]
  question?: NativeTaskQuestion
  questionDelivery?: "pending" | "sent"
  questionDeadlineAt?: number
  questionEscalated?: boolean
  questionEscalationStatus?: "pending" | "sent"
  answer?: unknown
  answerStatus?: "pending" | "sent"
  childrenWakePending?: boolean
  childrenBatch?: { messageID: string; wakeID: string; childTaskIDs: string[]; message: string; status: "pending" | "admitted" | "delivered"; lastError?: string }
  parentWakeMessage?: string
  parentWakeID?: string
  waitForTaskID?: string
  resumeInPlace?: boolean
  executionOutcome?: { state: "succeeded" | "failed"; result?: string; error?: string }
  childTaskIDs: string[]
  result?: string
  error?: string
  delivery?: NativeTaskDelivery
  lastExecutionSequence?: number
  processedEventIDs: string[]
  lastActivityAt: number
}

export type NativeTaskEvent =
  | { id: string; type: "delivery.consumed"; sessionID: string; inboxID: string }
  | { id: string; type: "execution.started"; sessionID: string; sequence?: number }
  | { id: string; type: "execution.succeeded"; sessionID: string; sequence?: number; result?: string }
  | { id: string; type: "execution.failed"; sessionID: string; sequence?: number; error: string; launchError?: true }
  | { id: string; type: "execution.interrupted"; sessionID: string; sequence?: number; error?: string }
  | { id: string; type: "tool.started"; sessionID: string; toolID: string; toolName: string }
  | { id: string; type: "tool.finished"; sessionID: string; toolID: string }
  | { id: string; type: "progress"; sessionID: string; message: string }
  | { id: string; type: "question.asked"; sessionID: string; question: NativeTaskQuestion }
  | { id: string; type: "question.answered"; sessionID: string; questionID: string; answer: unknown }
  | { id: string; type: "children.waiting"; sessionID: string }

export type NativeTaskRepository = {
  get(taskID: string): Promise<NativeTask | undefined>
  list(): Promise<NativeTask[]>
  save(task: NativeTask): Promise<void>
}

/** Operations implemented directly with OpenCode V2 session and event APIs. */
export type NativeTaskRuntime = {
  resolveCaller(sessionID: string): Promise<{ role: NativeTaskRole; rootSessionID: string; model?: NativeModelRef }>
  createSession(input: { taskID: string; rootSessionID: string; parentSessionID: string; role: NativeTaskRole; model: NativeModelRef; replacement?: true; allocationGeneration?: number }): Promise<{ sessionID: string }>
  hasOriginalPrompt?(task: NativeTask): Promise<boolean>
  start(input: { sessionID: string; prompt: string; deadlineAt?: number }): Promise<void>
  inspect(sessionID: string): Promise<{ state: "running" | "idle" | "interrupted" | "succeeded" | "failed" | "missing"; result?: string; error?: string; modelRunObserved?: boolean; failureID?: string; failureModel?: NativeModelRef; failureAt?: number; rejectedBeforeWork?: true; failureRejection?: import("../native-catalog/model-continuity-evidence").NativeModelRejection; failureQuota?: import("../native-catalog/model-quota-evidence").NativeQuotaFailure; usage?: NativeTaskUsage }>
  resume(input: { taskID: string; sessionID: string; persistAttempt?: (attempt?: number) => Promise<void> }): Promise<void>
  interrupt(input: { sessionID: string }): Promise<void>
  deliver(input: { parentSessionID: string; taskID: string; result: string }): Promise<void | NativeTaskDeliveryReceipt>
  inspectDelivery?(input: { parentSessionID: string; messageID: string }): Promise<"missing" | "admitted" | "delivered">
  closeQuestion?(task: NativeTask): Promise<void>
  retireLegacyQuestion?(task: NativeTask): Promise<void>
  deliveryMessageID?(taskID: string): string
  ask(input: { parentSessionID: string; taskID: string; question: NativeTaskQuestion }): Promise<void>
  escalateQuestion(input: { rootSessionID: string; taskID: string; question: NativeTaskQuestion }): Promise<void>
  answer(input: { sessionID: string; questionID: string; answer: unknown }): Promise<void>
  childrenWakeMessageID?(taskID: string, wakeID: string): string
  continueParent(input: { sessionID: string; taskID: string; message: string; wakeID?: string; childTaskIDs?: string[] }): Promise<void | NativeTaskDeliveryReceipt>
}

export type NativeTaskEngineOptions = {
  canRunMaintenance?: (task: NativeTask) => Promise<boolean>
  onExecutionFailure?: (task: NativeTask, error: string) => Promise<void>
  repository: NativeTaskRepository
  router: NativeTaskRouter
  runtime: NativeTaskRuntime
  maxConcurrent?: number
  defaultConcurrency?: number
  providerConcurrency?: number | Readonly<Record<string, number>>
  modelConcurrency?: number | Readonly<Record<string, number>>
  silenceTimeoutMs?: number
  activeToolTimeoutMs?: number
  questionTimeoutMs?: number
  now?: () => number
}

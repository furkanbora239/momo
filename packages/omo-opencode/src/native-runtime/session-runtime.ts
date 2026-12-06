import { nativeModelRejectionSummary, parseNativeModelRejection, type NativeModelRejection } from "../native-catalog/model-continuity-evidence"
import { parseNativeQuotaFailure, type NativeQuotaFailure } from "../native-catalog/model-quota-evidence"
import { createHash, randomUUID } from "node:crypto"
import { isMessageNotFoundError, type FormFields, type SessionInfo, type V2Event } from "@opencode/client"
import type { NativeTask, NativeTaskEvent, NativeTaskQuestion, NativeTaskRepository, NativeTaskRole, NativeTaskRuntime } from "../native-task/types"
import { NativeContinuationDenied, NativeSubmissionUnconfirmed, nativeModelAdmissionDenial, nativeModelAdmissionMarker } from "../native-task"
import { NativeAssessedTransportError, type NativeHostRequest } from "../native-routing"
import { childrenWakeMessageID, deliveryMessageID } from "./delivery-message-id"
import { discoverNativeV2Client, type NativeV2Client } from "./v2-service-client"

type NativeSessionMetadata = {
  version: 1
  taskID: string
  rootSessionID: string
  parentSessionID: string
  role: NativeTaskRole
  model: { providerID: string; id: string; variant?: string }
}

export type NativeSessionRuntime = NativeTaskRuntime & {
  guardManagedGeneration(event: NativeHostRequest & { sessionID: string; agent: string; model: NonNullable<SessionInfo["model"]> }, readSession: () => Promise<SessionInfo>): Promise<void>
  onFormEvent(event: V2Event): Promise<boolean>
  askParent(sessionID: string, prompt: string, options: string[] | undefined, signal: AbortSignal): Promise<unknown>
  currentUserTurn(sessionID: string): Promise<{ id: string; text: string } | undefined>
}

export function createNativeSessionRuntime(input: {
  client?: NativeV2Client
  repository: NativeTaskRepository
  hasDispatchForSession: (sessionID: string) => Promise<boolean>
  resolveOwnedRole: (session: SessionInfo) => NativeTaskRole | undefined
  resolveOwnedAgentID: (role: NativeTaskRole) => string | undefined
  isRegisteredOwnedAgent?: (id: string) => Promise<boolean>
  isUnconfiguredDefault?: (model: NonNullable<SessionInfo["model"]>) => Promise<boolean>
  verifySessionOwner: (session: SessionInfo) => Promise<void>
  beforeModelRequest?: (session: SessionInfo) => Promise<void>
  beforeTaskTransport?: (task: NativeTask, model: NonNullable<SessionInfo["model"]>, initialPrompt: boolean, host?: NativeHostRequest) => Promise<void>
  onParentAnswer?: (taskID: string, questionID: string, answer: unknown, replyingSessionID: string) => Promise<void>
  onEvent?: (event: NativeTaskEvent) => Promise<void>
}): NativeSessionRuntime {
  const parentAnswers = new Map<string, { questionID: string; resolve: (answer: unknown) => void; signal: AbortSignal }>()
  let clientPromise: Promise<NativeV2Client> | undefined
  const client = () => {
    clientPromise ??= input.client === undefined ? discoverNativeV2Client() : Promise.resolve(input.client)
    return clientPromise
  }

  async function resolveCaller(sessionID: string): ReturnType<NativeTaskRuntime["resolveCaller"]> {
    const session = await ownedSession(sessionID)
    if (session.agent && await input.isRegisteredOwnedAgent?.(session.agent) === false) {
      throw new Error("Only sessions running an installed momo agent can create native tasks")
    }
    const model = session.model && { providerID: session.model.providerID, id: session.model.id }
    const metadata = readNativeMetadata(session.metadata?.momoNativeTask)
    if (metadata !== undefined) {
      const task = await input.repository.get(metadata.taskID)
      if (task === undefined || task.sessionID !== session.id || task.role !== metadata.role || task.rootSessionID !== metadata.rootSessionID || task.parentSessionID !== metadata.parentSessionID) {
        throw new Error("OpenCode child session metadata does not match the durable native task record")
      }
      const role = input.resolveOwnedRole(session)
      if (role !== metadata.role) throw new Error("OpenCode child session role does not match its durable assignment")
      return { role, rootSessionID: metadata.rootSessionID, ...(model ? { model } : {}) }
    }
    if (session.parentID !== undefined) throw new Error("Untracked OpenCode child sessions cannot create native tasks")
    const role = input.resolveOwnedRole(session)
    if (role === undefined) throw new Error("Only sessions running an installed momo agent can create native tasks")
    return { role, rootSessionID: session.id, ...(model ? { model } : {}) }
  }

  async function currentUserTurn(sessionID: string): Promise<{ id: string; text: string } | undefined> {
    const session = await ownedSession(sessionID)
    if (session.parentID !== undefined) return undefined
    const messages = await (await client()).session.context({ sessionID })
    const latest = messages.filter(message => message.type === "user").at(-1)
    if (latest === undefined) return undefined
    return { id: latest.id, text: latest.text }
  }

  async function createSession(args: Parameters<NativeTaskRuntime["createSession"]>[0]): Promise<{ sessionID: string }> {
    const api = await client()
    const allocationKey = args.allocationGeneration === undefined ? args.taskID : `${args.taskID}:allocation:${args.allocationGeneration}`
    const sessionID = stableID("ses", args.replacement ? `replacement:${allocationKey}` : allocationKey, 26)
    const agentID = input.resolveOwnedAgentID(args.role)
    if (agentID === undefined || await input.isRegisteredOwnedAgent?.(agentID) === false) {
      throw new Error(`No installed momo agent is registered for role ${args.role}`)
    }
    const expected: NativeSessionMetadata = {
      version: 1,
      taskID: args.taskID,
      rootSessionID: args.rootSessionID,
      parentSessionID: args.parentSessionID,
      role: args.role,
      model: args.model,
    }
    const existing = await findSession(api, sessionID)
    if (existing !== undefined) {
      await input.verifySessionOwner(existing)
      const parent = await ownedSession(args.parentSessionID)
      if (!sameMetadata(readNativeMetadata(existing.metadata?.momoNativeTask), expected) || existing.parentID !== args.parentSessionID || existing.agent !== agentID || !await matchesHostModel(existing.model, args.model) || existing.projectID !== parent.projectID || existing.location.directory !== parent.location.directory) {
        throw new Error("Deterministic OpenCode session ID is already owned by another task")
      }
      return { sessionID: existing.id }
    }
    const parent = await ownedSession(args.parentSessionID)
    const created = await api.session.create({
      id: sessionID,
      parentID: args.parentSessionID,
      title: `momo task ${args.taskID}`,
      agent: agentID,
      model: { providerID: args.model.providerID, id: args.model.id, ...(args.model.variant === undefined ? {} : { variant: args.model.variant }) },
      location: { directory: parent.location.directory },
      metadata: { momoNativeTask: expected },
    })
    if (created.id !== sessionID || created.parentID !== args.parentSessionID || created.agent !== agentID || !await matchesHostModel(created.model, args.model) || created.projectID !== parent.projectID || created.location.directory !== parent.location.directory) {
      throw new Error("OpenCode child session does not match its durable task assignment")
    }
    return { sessionID: created.id }
  }

  async function start(args: Parameters<NativeTaskRuntime["start"]>[0]): Promise<void> {
    await ownedSession(args.sessionID)
    const task = await findTaskBySession(input.repository, args.sessionID)
    const messageID = startMessageID(task.id, task.failedWorkerAttempt !== undefined)
    const api = await client()
    await admitModelRequest(args.sessionID, task, true)
    if (args.deadlineAt !== undefined && Date.now() >= args.deadlineAt) {
      throw new Error("The provider retry window expired before prompt admission. Check availability before creating another task.")
    }
    launchPrompt(api, args.sessionID, args.prompt, messageID, onLaunchError)
  }

  async function hasOriginalPrompt(task: NativeTask): Promise<boolean> {
    if (!task.sessionID) return false
    await ownedSession(task.sessionID)
    const id = startMessageID(task.id, task.failedWorkerAttempt !== undefined)
    try {
      const message = await (await client()).session.message.get({ sessionID: task.sessionID, messageID: id })
      return message.type === "user" && message.id === id
    } catch (error) {
      if (isMessageNotFoundError(error) || asRecord(error)?.status === 404) return false
      throw error
    }
  }

  async function resume(args: Parameters<NativeTaskRuntime["resume"]>[0]): Promise<void> {
    const task = await input.repository.get(args.taskID)
    if (task === undefined || task.sessionID !== args.sessionID) throw new Error("Cannot resume an unknown native task session")
    const previousAttempt = task.resumePromptAttempt
    if (previousAttempt !== undefined) {
      const delivery = await inspectDelivery({ parentSessionID: args.sessionID, messageID: resumeMessageID(task.id, previousAttempt) })
      if (delivery === "admitted") return
      if (delivery === "missing" || (await inspect(args.sessionID)).state !== "interrupted") {
        throw new NativeSubmissionUnconfirmed("Previous continuation has no confirmed interruption. Inspect the session before continuing.")
      }
    }
    const messageID = resumeMessageID(task.id, task.attempts)
    const api = await client()
    await args.persistAttempt?.(task.attempts)
    try { await admitModelRequest(args.sessionID, task) }
    catch (error) {
      // The guard rejected before any prompt POST, so retry after restoring
      // the previous receipt (if any), not as an ambiguous handoff.
      await args.persistAttempt?.(previousAttempt)
      throw error
    }
    launchPrompt(api, args.sessionID, `Resume the existing task from its current session state. Continue the same work and report the result.`, messageID, onLaunchError)
  }

  async function inspect(sessionID: string): Promise<Awaited<ReturnType<NativeTaskRuntime["inspect"]>>> {
    const api = await client()
    try {
      await ownedSession(sessionID)
      const [active, session, messages] = await Promise.all([
        api.session.active(),
        api.session.get({ sessionID }),
        api.session.context({ sessionID }),
      ])
      const usage = sessionUsage(session)
      if (active[sessionID] !== undefined) return { state: "running", ...(usage !== undefined ? { usage } : {}) }
      const result = resultFromMessages(messages)
      const denial = result.error && nativeModelAdmissionDenial(result.error)
      if (denial) return { state: "interrupted", error: denial, ...(usage !== undefined ? { usage } : {}) }
      const modelRun = result.model !== undefined && sameModel(session.model, result.model) &&
        (result.generated || result.failureRejection !== undefined) ? { modelRunObserved: true } : {}
      if (result.aborted) return { state: "interrupted", ...(usage !== undefined ? { usage } : {}) }
      if (session.outcome === "succeeded") return { state: "succeeded", result: result.text, ...modelRun, ...(usage !== undefined ? { usage } : {}) }
      if (session.outcome === "failed" || result.completed && result.error !== undefined) {
        const metadata = readNativeMetadata(session.metadata?.momoNativeTask)
        const initialPrompt = metadata && startMessageID(metadata.taskID, false)
        const tokens = session.tokens
        const rejectedBeforeWork = session.outcome === "failed" && result.failureRejection !== undefined &&
          tokens.input === 0 && tokens.output === 0 && tokens.reasoning === 0 && tokens.cache?.read === 0 && tokens.cache?.write === 0 &&
          messages[0]?.type === "user" && messages[0].id === initialPrompt &&
          messages[1]?.type === "assistant" && messages[1].id === result.failureID && messages[1].content.length === 0 &&
          messages.slice(2).every(message => message.type === "idle")
        return {
          state: "failed", error: result.error, failureID: result.failureID, failureModel: result.failureModel, ...modelRun,
          failureAt: result.failureAt, failureQuota: result.failureQuota, failureRejection: result.failureRejection,
          ...(rejectedBeforeWork ? { rejectedBeforeWork: true } : {}), result: result.text, ...(usage !== undefined ? { usage } : {}),
        }
      }
      if (session.outcome === "interrupted") return { state: "interrupted", ...(usage !== undefined ? { usage } : {}) }
      if (result.completed) {
        return { state: "succeeded", result: result.text, ...modelRun, ...(usage !== undefined ? { usage } : {}) }
      }
      return { state: "idle", ...(usage !== undefined ? { usage } : {}) }
    } catch (error) {
      if (isNotFound(error)) return { state: "missing" }
      throw error
    }
  }

  async function interrupt(args: Parameters<NativeTaskRuntime["interrupt"]>[0]): Promise<void> {
    await ownedSession(args.sessionID)
    await (await client()).session.interrupt({ sessionID: args.sessionID })
  }

  async function deliver(args: Parameters<NativeTaskRuntime["deliver"]>[0]): Promise<{ status: "admitted" | "delivered" }> {
    const task = await input.repository.get(args.taskID)
    if (task === undefined || task.parentSessionID !== args.parentSessionID) throw new Error("Cannot deliver a result for an unknown native task parent")
    await ownedSession(args.parentSessionID)
    const messageID = deliveryMessageID(args.taskID)
    const api = await client()
    if (await inspectDelivery({ parentSessionID: args.parentSessionID, messageID }) === "delivered") return { status: "delivered" }
    if (task.parentSessionID === task.rootSessionID && await nativeChildResultDelivered(api, args.parentSessionID, task, args.result)) return { status: "delivered" }
    if (task.parentSessionID === task.rootSessionID) {
      const queued = (await api.session.inbox.list({ sessionID: args.parentSessionID })).find(item => item.id === messageID)
      if (queued?.delivery === "steer") return { status: "admitted" }
      if (queued !== undefined) {
        await admitModelRequest(args.parentSessionID)
        await api.session.inbox.update({ sessionID: args.parentSessionID, inboxID: messageID, delivery: "steer" })
        return { status: "admitted" }
      }
    }
    if (task.parentSessionID === task.rootSessionID) await admitModelRequest(args.parentSessionID)
    await api.session.synthetic({
      sessionID: args.parentSessionID,
      id: messageID,
      text: args.result,
      description: `Native task ${args.taskID} result`,
      metadata: { momoNativeDelivery: { taskID: args.taskID, messageID } },
      delivery: task.parentSessionID === task.rootSessionID ? "steer" : "queue",
      resume: task.parentSessionID === task.rootSessionID,
    })
    return { status: "admitted" }
  }

  async function nativeChildResultDelivered(api: NativeV2Client, parentSessionID: string, task: NativeTask, result: string): Promise<boolean> {
    if (!task.sessionID || task.state !== "succeeded" || task.result !== result || task.attempts !== 1) return false
    const opening = `<background-result kind="subagent" sessionID="${task.sessionID}" state="completed" description="momo task ${task.id}">\n`
    const closing = "\n</background-result>"
    try {
      const messages = await api.session.context({ sessionID: parentSessionID })
      return messages.some((message) => message.type === "synthetic" &&
        message.metadata?.source === "subagent" &&
        message.metadata?.childID === task.sessionID &&
        message.metadata?.state === "completed" &&
        message.text.startsWith(opening) &&
        message.text.endsWith(closing) &&
        message.text.slice(opening.length, -closing.length).trim() === result.trim())
    } catch (_error) {
      return false
    }
  }

  async function inspectDelivery(args: { parentSessionID: string; messageID: string }): Promise<"missing" | "admitted" | "delivered"> {
    await ownedSession(args.parentSessionID)
    const api = await client()
    if ((await api.session.inbox.list({ sessionID: args.parentSessionID })).some((message) => message.id === args.messageID)) return "admitted"
    try {
      const message = await api.session.message.get({ sessionID: args.parentSessionID, messageID: args.messageID })
      return message.id === args.messageID ? "delivered" : "missing"
    } catch (error) {
      const response = asRecord(error)
      if (isMessageNotFoundError(error) || response?.status === 404 || response?.statusCode === 404) return "missing"
      throw error
    }
  }

  async function closeQuestion(task: NativeTask): Promise<void> {
    const api = await client()
    if (task.question === undefined) return
    const inboxID = questionNotificationID(task.id, task.question.id)
    for (const sessionID of new Set([task.parentSessionID, task.rootSessionID])) {
      if ((await api.session.inbox.list({ sessionID })).some((item) => item.id === inboxID)) await api.session.inbox.cancel({ sessionID, inboxID })
    }
    if (task.question.transport !== "parent") await closeForwardedQuestionForms(api, task)
  }

  async function retireLegacyQuestion(task: NativeTask): Promise<void> {
    const api = await client()
    await closeForwardedQuestionForms(api, task)
    if (task.sessionID === undefined || task.question === undefined) return
    if (!(await api.session.form.list({ sessionID: task.sessionID })).some(form => form.id === task.question?.id)) return
    await api.session.interrupt({ sessionID: task.sessionID })
    if ((await api.session.form.list({ sessionID: task.sessionID })).some(form => form.id === task.question?.id)) {
      await api.session.form.cancel({ sessionID: task.sessionID, formID: task.question.id })
    }
  }

  async function askParent(sessionID: string, prompt: string, options: string[] | undefined, signal: AbortSignal): Promise<unknown> {
    const session = await ownedSession(sessionID)
    const caller = await resolveCaller(sessionID)
    const task = await findTaskBySession(input.repository, sessionID)
    if (session.parentID === undefined || task.kind !== "task" || task.maintenance || caller.rootSessionID !== task.rootSessionID || task.state !== "running") {
      throw new Error("Only a running managed task can ask its parent")
    }
    if (parentAnswers.has(sessionID)) throw new Error("This task already has a pending parent question")
    if (input.onEvent === undefined) throw new Error("Native task event handler is not wired")
    const id = randomUUID()
    const answer = Promise.withResolvers<unknown>()
    const abort = () => answer.resolve(undefined)
    // The durable question remains pending if an execution or its host stops.
    signal.throwIfAborted()
    signal.addEventListener("abort", abort, { once: true })
    parentAnswers.set(sessionID, { questionID: id, resolve: answer.resolve, signal })
    try {
      await input.onEvent({ id: `ask-parent:${id}`, type: "question.asked", sessionID, question: { id, prompt, options, transport: "parent" } })
      const value = await answer.promise
      signal.throwIfAborted()
      return value
    } finally {
      parentAnswers.delete(sessionID)
      signal.removeEventListener("abort", abort)
    }
  }

  async function ask(args: Parameters<NativeTaskRuntime["ask"]>[0]): Promise<void> {
    const api = await client()
    await ownedSession(args.parentSessionID)
    if (!await questionIsPending(args.taskID, args.question.id, false)) return
    if ((await requiredTask(args.taskID)).parentTaskID !== undefined) return
    await notifyParentQuestion(api, args.parentSessionID, args.taskID, args.question)

    if (!await questionIsPending(args.taskID, args.question.id, false)) await closeQuestion(await requiredTask(args.taskID))
  }

  async function escalateQuestion(args: Parameters<NativeTaskRuntime["escalateQuestion"]>[0]): Promise<void> {
    await ownedSession(args.rootSessionID)
    const api = await client()
    if (!await questionIsPending(args.taskID, args.question.id, true)) return
    await notifyParentQuestion(api, args.rootSessionID, args.taskID, args.question)
    if (!await questionIsPending(args.taskID, args.question.id, true)) await closeQuestion(await requiredTask(args.taskID))
  }

  async function notifyParentQuestion(api: NativeV2Client, sessionID: string, taskID: string, question: NativeTaskQuestion): Promise<void> {
    const id = questionNotificationID(taskID, question.id)
    if (await inspectDelivery({ parentSessionID: sessionID, messageID: id }) !== "missing") return
    await admitModelRequest(sessionID)
    await api.session.synthetic({
      sessionID, id,
      text: `A child task is waiting for a decision. Task ID: ${taskID}. Question ID: ${question.id}. ${question.prompt}. Fields and options: ${JSON.stringify(question.form ?? { options: question.options })}. Inspect the task and available evidence. Use momo_task answer for this task and question. If essential user-specific input is missing and you are the root orchestrator, ask a contextual user question before answering the child.`,
      description: `Native task ${taskID} question ${question.id}`,
      metadata: { momoNativeQuestionNotification: { taskID, questionID: question.id } },
      delivery: "steer", resume: true,
    })
  }

  async function answer(args: Parameters<NativeTaskRuntime["answer"]>[0]): Promise<void> {
    const api = await client()
    await ownedSession(args.sessionID)
    const task = await findTaskBySession(input.repository, args.sessionID)
    if (task.question?.transport !== "parent"
      && (await api.session.form.list({ sessionID: args.sessionID })).some(form => form.id === args.questionID)) {
      try {
        const form = await api.session.form.get({ sessionID: args.sessionID, formID: args.questionID })
        await admitModelRequest(args.sessionID, task)
        await api.session.form.reply({
          sessionID: args.sessionID,
          formID: args.questionID,
          answer: normalizeAnswer(args.answer, form.fields),
        })
        await closeForwardedQuestionForms(api, task)
        return
      } catch (error) {
        if (!isNotFound(error)) throw error
      }
    }
    const messageID = stableID("msg", `answer:${task.id}:${args.questionID}`, 26)
    if (await inspectDelivery({ parentSessionID: args.sessionID, messageID }) !== "missing") return
    await admitModelRequest(args.sessionID, task)
    const waiter = parentAnswers.get(args.sessionID)
    if (waiter?.questionID === args.questionID && !waiter.signal.aborted) {
      waiter.resolve(args.answer)
      return
    }
    await api.session.synthetic({
      sessionID: args.sessionID, id: messageID,
      text: `Your parent answered the pending question ${args.questionID}: ${JSON.stringify(args.answer)}. Continue the same task with this answer.`,
      description: `Native task ${task.id} parent answer`, delivery: "steer", resume: true,
    })
  }

  async function continueParent(args: Parameters<NativeTaskRuntime["continueParent"]>[0]): Promise<{ status: "admitted" | "delivered" }> {
    await ownedSession(args.sessionID)
    const messageID = childrenWakeMessageID(args.taskID, args.wakeID ?? args.message)
    const api = await client()
    const existing = await inspectDelivery({ parentSessionID: args.sessionID, messageID })
    if (existing !== "missing") return { status: existing === "delivered" ? "delivered" : "admitted" }
    const task = input.beforeTaskTransport ? await findTaskBySession(input.repository, args.sessionID) : undefined
    if (task && task.id !== args.taskID) throw new Error("Child wake does not belong to this parent task")
    const ids = new Set((args.childTaskIDs ?? []).map(deliveryMessageID))
    const queued = (await api.session.inbox.list({ sessionID: args.sessionID })).filter(item => ids.has(item.id))
    await admitModelRequest(args.sessionID, task)
    for (const item of queued) await api.session.inbox.cancel({ sessionID: args.sessionID, inboxID: item.id })
    if (queued.length) await admitModelRequest(args.sessionID, task)
    await api.session.synthetic({ sessionID: args.sessionID, id: messageID, text: args.message, description: `Native task ${args.taskID} children ready`, metadata: { momoNativeChildrenWake: { taskID: args.taskID, wakeID: args.wakeID ?? args.message, childTaskIDs: args.childTaskIDs ?? [] } }, delivery: "steer", resume: true })
    return { status: "admitted" }
  }

  async function onFormEvent(event: V2Event): Promise<boolean> {
    if (event.type === "form.created") return isForwardedForm(event.data.form.metadata)
    if (event.type !== "form.replied") return false
    const api = await client()
    await ownedSession(event.data.sessionID)
    const form = await api.session.form.get({ sessionID: event.data.sessionID, formID: event.data.id })
    const metadata = asRecord(form.metadata)
    const kind = metadata?.momoNativeFormKind
    if (metadata === undefined || (kind !== "question" && kind !== "escalation")) return false
    if (typeof metadata.momoNativeTaskID !== "string" || typeof metadata.momoNativeQuestionID !== "string") return true
    const task = await input.repository.get(metadata.momoNativeTaskID)
    if (task === undefined || task.sessionID === undefined || task.question?.id !== metadata.momoNativeQuestionID || task.state !== "waiting_question" || task.answer !== undefined) return true
    const expectedParent = kind === "escalation" ? task.rootSessionID : task.parentSessionID
    if (expectedParent !== event.data.sessionID || (kind === "escalation" && task.questionEscalated !== true)) return true
    if (input.onParentAnswer === undefined) throw new Error("Native task answer callback is not wired")
    await input.onParentAnswer(task.id, task.question.id, event.data.answer, event.data.sessionID)
    return true
  }

  async function ownedSession(sessionID: string): Promise<SessionInfo> {
    const session = await (await client()).session.get({ sessionID })
    await input.verifySessionOwner(session)
    return session
  }

  async function admitModelRequest(sessionID: string, knownTask?: NativeTask, initialPrompt = false): Promise<void> {
    try { await assertModelRequest(sessionID, knownTask, initialPrompt) }
    catch (error) {
      if (initialPrompt || !input.beforeTaskTransport || error instanceof NativeSubmissionUnconfirmed) throw error
      throw new NativeContinuationDenied(error instanceof Error ? error.message : String(error), { cause: error })
    }
  }

  async function guardManagedGeneration(event: Parameters<NativeSessionRuntime["guardManagedGeneration"]>[0], readSession: () => Promise<SessionInfo>): Promise<void> {
    // Native OpenCode can restart an already-accepted request without a momo
    // prompt or wake POST. The dispatch ledger is independent of the task store.
    try {
      const session = await readSession()
      if (session.id !== event.sessionID) throw new Error("Host session lookup returned another session")
      if (session.parentID === undefined && session.metadata?.momoNativeTask === undefined) return
      const task = await lookupTaskBySession(input.repository, event.sessionID)
      if (!task && session.metadata?.momoNativeTask === undefined) {
        if (!await input.hasDispatchForSession(session.id)) return
        throw new Error("Native child ownership is ambiguous: recorded momo dispatch has no matching task assignment; restore the task store before continuing")
      }
      if (!task || !activeHostAssignment(task, session, event)) throw new Error("Native managed generation has no matching active assignment")
      const identity = admissionIdentity(task)
      const sessionIdentity = hostSessionIdentity(session)
      const submitted = task.firstPrompt === "submitted"
      const baseURL = event.baseURL, request = event.request
      await assertModelRequest(event.sessionID, task, false, session, event)
      const [current, latest] = await Promise.all([input.repository.get(task.id), readSession()])
      if (!current || identity !== admissionIdentity(current) || !activeHostAssignment(current, latest, event) ||
          sessionIdentity !== hostSessionIdentity(latest) || (submitted && current.firstPrompt !== "submitted") ||
          event.baseURL !== baseURL || event.request !== request || !current.model || !await matchesHostModel(latest.model, current.model)) {
        throw new Error("Native managed generation changed during admission")
      }
    } catch (error) {
      throw new Error(`${nativeModelAdmissionMarker}${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async function matchesHostModel(actual: SessionInfo["model"], expected: NonNullable<SessionInfo["model"]>) {
    if (sameModel(actual, expected)) return true
    return actual?.variant === "default" && expected.variant === undefined && actual.providerID === expected.providerID &&
      actual.id === expected.id && await input.isUnconfiguredDefault?.(actual) === true
  }

  async function assertModelRequest(sessionID: string, knownTask: NativeTask | undefined, initialPrompt: boolean, owned?: SessionInfo, host?: NativeHostRequest): Promise<void> {
    const session = owned ?? await ownedSession(sessionID)
    const metadata = readNativeMetadata(session.metadata?.momoNativeTask)
    if ((!knownTask && !metadata && session.parentID === undefined) ||
        (input.beforeTaskTransport === undefined && input.isRegisteredOwnedAgent === undefined)) return input.beforeModelRequest?.(session)
    const task = knownTask ?? (metadata && await input.repository.get(metadata.taskID))
    if (!task || task.sessionID !== session.id || !session.model || !task.model || !await matchesHostModel(session.model, task.model) ||
        (task.role !== undefined && session.agent !== input.resolveOwnedAgentID(task.role)) ||
        (input.beforeTaskTransport && (!metadata || metadata.taskID !== task.id || metadata.role !== task.role ||
          metadata.parentSessionID !== task.parentSessionID || session.parentID !== task.parentSessionID ||
          metadata.rootSessionID !== task.rootSessionID || !sameModel(metadata.model, task.model)))) {
      throw new Error("Native child session no longer matches its durable model assignment")
    }
    await input.beforeModelRequest?.({ ...session, model: task.model })
    if (session.agent === undefined || await input.isRegisteredOwnedAgent?.(session.agent) === false) {
      if (initialPrompt) throw new NativeAssessedTransportError("Native child role is no longer registered as an installed momo agent")
      throw new Error("Native child role is no longer registered as an installed momo agent")
    }
    if (input.beforeTaskTransport && task.decisionId && !initialPrompt && task.firstPrompt !== "submitted" && !await hasOriginalPrompt(task)) {
      throw new NativeSubmissionUnconfirmed("Native continuation requires evidence of the original prompt submission")
    }
    await input.beforeTaskTransport?.(task, task.model, initialPrompt, host)
  }

  async function questionIsPending(taskID: string, questionID: string, escalated: boolean): Promise<boolean> {
    const task = await input.repository.get(taskID)
    return task !== undefined && task.state === "waiting_question" && task.question?.id === questionID && task.answer === undefined && task.questionEscalated === escalated
  }

  async function requiredTask(taskID: string): Promise<NativeTask> {
    const task = await input.repository.get(taskID)
    if (task === undefined) throw new Error("Native task disappeared during question delivery")
    return task
  }

  async function onLaunchError(sessionID: string, error: unknown): Promise<void> {
    const detail = error instanceof Error ? error.message : String(error)
    if (input.beforeTaskTransport) {
      // A lost HTTP response is not a model failure. If the service already
      // owns the execution, continue to use its durable runtime events.
      const inspected = await inspect(sessionID).catch(() => undefined)
      const denial = nativeModelAdmissionDenial(detail) ?? (inspected?.state === "interrupted" ? inspected.error : undefined)
      if (denial !== undefined) {
        await input.onEvent?.({ id: stableID("evt", `admission:${sessionID}:${detail}`, 26), type: "execution.interrupted", sessionID, error: denial })
        return
      }
      if (inspected?.state === "running" || inspected?.modelRunObserved) return
    }
    await input.onEvent?.({ id: stableID("evt", `launch-error:${sessionID}:${detail}`, 26), type: "execution.failed", sessionID, error: detail, launchError: true })
  }

  return {
    guardManagedGeneration,
    hasOriginalPrompt,
    resolveCaller,
    currentUserTurn,
    createSession,
    start,
    inspect,
    resume,
    interrupt,
    deliver,
    deliveryMessageID,
    childrenWakeMessageID,
    inspectDelivery,
    closeQuestion,
    retireLegacyQuestion,
    ask,
    escalateQuestion,
    answer,
    continueParent,
    onFormEvent,
    askParent,
  }
}

function activeHostAssignment(task: NativeTask, session: SessionInfo, event: Parameters<NativeSessionRuntime["guardManagedGeneration"]>[0]) {
  return task.sessionID === event.sessionID && session.id === event.sessionID && session.parentID === task.parentSessionID &&
    !["cancelled", "succeeded", "failed"].includes(task.state) && event.agent === session.agent && sameModel(session.model, event.model)
}

function hostSessionIdentity(session: SessionInfo) {
  return JSON.stringify([session.id, session.agent, session.model, session.parentID, session.projectID,
    session.location.directory, readNativeMetadata(session.metadata?.momoNativeTask)])
}

function admissionIdentity(task: NativeTask) {
  return JSON.stringify([task.sessionID, task.parentSessionID, task.rootSessionID, task.role, task.model, task.decisionId,
    task.dispatchStatus, task.requiredContextLength, task.requiredCapabilities, task.failedWorkerAttempt?.sessionID])
}

function isForwardedForm(value: unknown): boolean {
  const metadata = asRecord(value)
  return metadata?.momoNativeFormKind === "question" || metadata?.momoNativeFormKind === "escalation"
}

function launchPrompt(api: NativeV2Client, sessionID: string, prompt: string, messageID: string, onError: (sessionID: string, error: unknown) => Promise<void>): void {
  try {
    void api.session.prompt({
      sessionID,
    id: messageID,
    text: prompt,
    delivery: "queue",
    }).catch((error: unknown) => onError(sessionID, error))
  } catch (error) {
    void onError(sessionID, error)
  }
}

async function findSession(api: NativeV2Client, sessionID: string): Promise<SessionInfo | undefined> {
  try {
    return await api.session.get({ sessionID })
  } catch (error) {
    if (isNotFound(error)) return undefined
    throw error
  }
}

async function lookupTaskBySession(repository: NativeTaskRepository, sessionID: string): Promise<NativeTask | undefined> {
  const tasks = await repository.list()
  if (tasks.some(task => task.failedWorkerAttempt?.sessionID === sessionID)) throw new Error("Superseded native worker session")
  const active = tasks.filter(task => task.sessionID === sessionID)
  if (active.length > 1) throw new Error("Ambiguous native session ownership")
  return active[0]
}

async function findTaskBySession(repository: NativeTaskRepository, sessionID: string): Promise<NativeTask> {
  const task = await lookupTaskBySession(repository, sessionID)
  if (task === undefined) throw new Error("Cannot start an OpenCode session without a durable native task record")
  return task
}

function questionFormID(kind: "question" | "escalation", taskID: string, questionID: string): string {
  return stableID("frm", `${kind}:${taskID}:${questionID}`, 24)
}

function questionNotificationID(taskID: string, questionID: string): string {
  return stableID("msg", `question-notification:${taskID}:${questionID}`, 26)
}

async function closeForwardedQuestionForms(api: NativeV2Client, task: NativeTask): Promise<void> {
  const expectedIDs = new Set([
    questionFormID("question", task.id, task.question?.id ?? ""),
    questionFormID("escalation", task.id, task.question?.id ?? ""),
  ])
  for (const sessionID of new Set([task.parentSessionID, task.rootSessionID])) {
    const activeForms = await api.session.form.list({ sessionID })
    for (const form of activeForms) if (expectedIDs.has(form.id)) await api.session.form.cancel({ sessionID, formID: form.id })
  }
}

function normalizeAnswer(value: unknown, fields: FormFields): Record<string, string | number | boolean | string[]> {
  const input = asRecord(value)
  const result: Record<string, string | number | boolean | string[]> = {}
  if (input !== undefined) {
    for (const field of fields) {
      const answer = input[field.key]
      if (isAnswerValue(answer)) result[field.key] = answer
    }
    return result
  }
  if (fields.length === 1 && isAnswerValue(value)) result[fields[0].key] = value
  return result
}

function isAnswerValue(value: unknown): value is string | number | boolean | string[] {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" || (Array.isArray(value) && value.every((item) => typeof item === "string"))
}

function resultFromMessages(messages: Awaited<ReturnType<NativeV2Client["session"]["context"]>>): { completed: boolean; text: string; model?: NativeTask["model"]; generated?: boolean; error?: string; failureID?: string; failureModel?: NativeTask["model"]; failureAt?: number; failureQuota?: NativeQuotaFailure; failureRejection?: NativeModelRejection; aborted?: boolean } {
  const latest = [...messages].reverse().find((message) => message.type === "assistant")
  if (latest?.type !== "assistant" || latest.time.completed === undefined) return { completed: false, text: "" }
  const text = latest.content.filter((part) => part.type === "text").map((part) => part.text).join("")
  const error = latest.error === undefined ? undefined : nativeModelRejectionSummary(latest.error) ?? JSON.stringify(latest.error)
  const generated = latest.content.length > 0 || Object.values(latest.tokens ?? {}).some(value => typeof value === "number" && value > 0)
  return { completed: true, text, model: latest.model, generated,
    ...(error !== undefined ? { error, failureID: latest.id, failureModel: latest.model, failureAt: latest.time.completed, failureQuota: parseNativeQuotaFailure(latest.error), failureRejection: parseNativeModelRejection(latest.error) } : {}), ...(latest.error?.type === "aborted" ? { aborted: true } : {}) }
}

function sessionUsage(session: SessionInfo): { inputTokens: number; outputTokens: number; scope: "session_cumulative" } | undefined {
  const inputTokens = session.tokens.input
  const outputTokens = session.tokens.output
  if (!Number.isFinite(inputTokens) || !Number.isFinite(outputTokens) || (inputTokens === 0 && outputTokens === 0)) return undefined
  return { inputTokens, outputTokens, scope: "session_cumulative" }
}

function readNativeMetadata(value: unknown): NativeSessionMetadata | undefined {
  const record = asRecord(value)
  if (record?.version !== 1 || typeof record.taskID !== "string" || typeof record.rootSessionID !== "string" || typeof record.parentSessionID !== "string" || !isRole(record.role) || !isModel(record.model)) return undefined
  return { version: 1, taskID: record.taskID, rootSessionID: record.rootSessionID, parentSessionID: record.parentSessionID, role: record.role, model: record.model }
}

function sameMetadata(actual: NativeSessionMetadata | undefined, expected: NativeSessionMetadata): boolean {
  return actual !== undefined && JSON.stringify(actual) === JSON.stringify(expected)
}

function isModel(value: unknown): value is { providerID: string; id: string; variant?: string } {
  const record = asRecord(value)
  return typeof record?.providerID === "string" && typeof record.id === "string" &&
    (record.variant === undefined || typeof record.variant === "string")
}

function sameModel(actual: SessionInfo["model"], expected: { providerID: string; id: string; variant?: string }): boolean {
  return actual?.providerID === expected.providerID && actual.id === expected.id && actual.variant === expected.variant
}

function isRole(value: unknown): value is NativeTaskRole {
  return value === "orchestrator" || value === "planner" || value === "executor" || value === "reviewer" || value === "worker" || value === "explore" || value === "librarian" || value === "research" || value === "catalog-researcher" || value === "advisor"
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function isNotFound(error: unknown): boolean {
  const record = asRecord(error)
  const message = error instanceof Error ? error.message : String(error)
  return record?.status === 404 || record?.statusCode === 404 || /session not found|not found.*session|form not found/i.test(message)
}

function startMessageID(taskID: string, replacement: boolean): string {
  return stableID("msg", replacement ? `replacement-start:${taskID}` : `start:${taskID}`, 26)
}

function resumeMessageID(taskID: string, attempt: number): string {
  return stableID("msg", `resume:${taskID}:${attempt}`, 26)
}

function stableID(prefix: string, source: string, length: number): string {
  const hex = createHash("sha256").update(source).digest("hex")
  return `${prefix}_${hex.slice(0, length)}`
}

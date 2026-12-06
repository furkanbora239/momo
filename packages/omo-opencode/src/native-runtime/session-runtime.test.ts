import { describe, expect, it } from "bun:test"
import type { FormDetail, SessionInfo, SessionMessageInfo } from "@opencode/client"
import type { NativeTask, NativeTaskQuestion, NativeTaskRepository } from "../native-task/types"
import { taskDetail } from "./task-tool-output"
import { deliveryMessageID } from "./delivery-message-id"
import { createNativeSessionRuntime } from "./session-runtime"
import type { NativeV2Client } from "./v2-service-client"
import { NativeAssessedTransportError } from "../native-routing"
import { transportChanged } from "../native-routing/assessed-transport"

function harness(beforeModelRequest?: (session: SessionInfo) => Promise<void>, onQuestion?: (question: NativeTaskQuestion) => void,
  beforeTaskTransport?: (task: NativeTask, model: NonNullable<SessionInfo["model"]>) => Promise<void>,
  isRegisteredOwnedAgent?: (id: string) => Promise<boolean>, isUnconfiguredDefault?: () => Promise<boolean>) {
  const sessions = new Map<string, SessionInfo>()
  const forms = new Map<string, FormDetail>()
  const inbox = new Map<string, { id: string; sessionID: string; delivery: string }>()
  const calls: Array<{ name: string; input: unknown }> = []
  let promptResponse: Promise<unknown> = Promise.resolve({})
  let afterInboxUpdate: (() => Promise<void>) | undefined
  let activeSessions: Record<string, { type: "running" }> = {}
  let contextMessages: SessionMessageInfo[] = []
  let messageError: Error | undefined
  const dispatchedSessions = new Set<string>()
  const task: NativeTask = {
    id: "ntask_9f1bb0c3-2d9f-4b64-9ab5-73e92710fdc1",
    rootTaskID: "ntask_9f1bb0c3-2d9f-4b64-9ab5-73e92710fdc1",
    rootSessionID: "ses_root",
    parentSessionID: "ses_root",
    sessionID: "ses_child",
    kind: "task",
    parentRole: "orchestrator",
    role: "worker",
    model: { providerID: "momo-qa", id: "momo-qa-model" },
    state: "waiting_question",
    prompt: "do work",
    createdAt: 1,
    updatedAt: 1,
    attempts: 1,
    activeTools: [],
    childTaskIDs: [],
    processedEventIDs: [],
    lastActivityAt: 1,
    question: { id: "form_child", prompt: "Which project?", form: { fields: [{ key: "projectName", type: "string", required: true }] } },
    questionEscalated: false,
  }
  const repository = {
    get: async (id: string) => id === task.id ? task : undefined,
    list: async () => [task],
    save: async () => undefined,
  } satisfies NativeTaskRepository
  const childMetadata = {
    version: 1,
    taskID: task.id,
    rootSessionID: task.rootSessionID,
    parentSessionID: task.parentSessionID,
    role: task.role,
    model: task.model,
  }
  sessions.set("ses_root", makeSession({ id: "ses_root", agent: "orchestrator", model: { providerID: "momo-qa", id: "root-model" } }))
  sessions.set("ses_child", makeSession({ id: "ses_child", agent: "momo-worker", parentID: "ses_root", metadata: { momoNativeTask: childMetadata } }))

  const client = {
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const session = sessions.get(sessionID)
        if (session === undefined) throw new Error("Session not found")
        return session
      },
      create: async (input: unknown) => {
        calls.push({ name: "create", input })
        const params = input as Record<string, unknown>
        const created = makeSession({ id: String(params.id), agent: String(params.agent), parentID: String(params.parentID), metadata: params.metadata as Record<string, unknown>, model: params.model as { providerID: string; id: string } })
        sessions.set(created.id, created)
        return created
      },
      active: async () => activeSessions,
      context: async () => contextMessages,
      message: { get: async ({ messageID }: { messageID: string }) => {
        if (messageError !== undefined) throw messageError
        const message = contextMessages.find(item => item.id === messageID)
        if (message === undefined) throw Object.assign(new Error("Message not found"), { status: 404 })
        return message
      } },
      prompt: (input: unknown) => { calls.push({ name: "prompt", input }); return promptResponse },
      synthetic: async (input: unknown) => {
        calls.push({ name: "synthetic", input })
        const item = input as { id: string; sessionID: string; delivery: string }
        inbox.set(item.id, item)
        return {}
      },
      inbox: {
        list: async ({ sessionID }: { sessionID: string }) => [...inbox.values()].filter((item) => item.sessionID === sessionID),
        cancel: async (input: { sessionID: string; inboxID: string }) => { calls.push({ name: "inbox.cancel", input }); inbox.delete(input.inboxID) },
        update: async (input: { sessionID: string; inboxID: string; delivery: string }) => { calls.push({ name: "inbox.update", input }); const item = inbox.get(input.inboxID); if (item !== undefined) item.delivery = input.delivery; await afterInboxUpdate?.() },
      },
      interrupt: async (input: unknown) => { calls.push({ name: "interrupt", input }); return {} },
      form: {
        list: async ({ sessionID }: { sessionID: string }) => [...forms.values()].filter((form) => form.sessionID === sessionID),
        create: async (input: unknown) => {
          calls.push({ name: "form.create", input })
          const params = input as Record<string, unknown>
          const form = makeForm(String(params.id), String(params.sessionID), String(params.title), params.metadata as Record<string, unknown> | undefined)
          forms.set(`${form.sessionID}:${form.id}`, form)
          return form
        },
        get: async ({ sessionID, formID }: { sessionID: string; formID: string }) => {
          const form = forms.get(`${sessionID}:${formID}`)
          if (form === undefined) throw new Error("Form not found")
          return form
        },
        reply: async (input: unknown) => { calls.push({ name: "form.reply", input }) },
        cancel: async ({ sessionID, formID }: { sessionID: string; formID: string }) => { calls.push({ name: "form.cancel", input: { sessionID, formID } }); forms.delete(`${sessionID}:${formID}`) },
      },
    },
  } as unknown as NativeV2Client
  return {
    task,
    calls,
    inbox,
    sessions,
    forms,
    repository,
    dispatchedSessions,
    runtime: createNativeSessionRuntime({
      client,
      repository,
      hasDispatchForSession: async id => dispatchedSessions.has(id),
      resolveOwnedRole: (session) => session.agent === "orchestrator" ? "orchestrator" : session.agent === "worker" || session.agent === "momo-worker" ? "worker" : undefined,
      resolveOwnedAgentID: (role) => role === "worker" ? "momo-worker" : "momo-orchestrator",
      verifySessionOwner: async () => undefined,
      beforeModelRequest,
      beforeTaskTransport,
      isRegisteredOwnedAgent,
      isUnconfiguredDefault,
      onEvent: async (event) => {
        if (event.type !== "question.asked") return
        task.state = "waiting_question"
        task.question = event.question
        onQuestion?.(event.question)
      },
      onParentAnswer: async (taskID, questionID, answer, replyingSessionID) => { calls.push({ name: "parent.answer", input: { taskID, questionID, answer, replyingSessionID } }) },
    }),
    setAfterInboxUpdate: (action: (() => Promise<void>) | undefined) => { afterInboxUpdate = action },
    setPromptResponse: (response: Promise<unknown>) => { promptResponse = response },
    setActive: (value: Record<string, { type: "running" }>) => { activeSessions = value },
    setContext: (value: SessionMessageInfo[]) => { contextMessages = value },
    setMessageError: (error: Error) => { messageError = error },
  }
}

function makeSession(input: { id: string; agent?: string; parentID?: string; metadata?: Record<string, unknown>; outcome?: "succeeded" | "failed" | "interrupted"; model?: { providerID: string; id: string }; tokens?: { input: number; output: number } }): SessionInfo {
  return {
    id: input.id,
    ...(input.parentID !== undefined ? { parentID: input.parentID } : {}),
    projectID: "project-momo",
    ...(input.agent !== undefined ? { agent: input.agent } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.outcome !== undefined ? { outcome: input.outcome } : {}),
    cost: 0,
    tokens: { input: input.tokens?.input ?? 0, output: input.tokens?.output ?? 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    location: { directory: "/workspace" },
  }
}

function makeForm(id: string, sessionID: string, title: string, metadata?: Record<string, unknown>): FormDetail {
  return { id, sessionID, title, ...(metadata !== undefined ? { metadata } : {}), fields: [{ key: "projectName", type: "string", required: true }], state: { status: "pending" } }
}

describe("native V2 session runtime", () => {
  it("checks the managed assignment after admission and before submitting the model prompt", async () => {
    let admitted = false
    const h = harness(async () => { admitted = true }, undefined, async (task, model) => {
      expect(admitted).toBe(true)
      expect(task.sessionID).toBe("ses_child")
      expect(model).toEqual(task.model!)
      throw new NativeAssessedTransportError(transportChanged)
    })
    h.sessions.set("ses_child", { ...h.sessions.get("ses_child")!, model: h.task.model })
    await expect(h.runtime.start({ sessionID: "ses_child", prompt: "work" })).rejects.toThrow(transportChanged)
    expect(h.calls.some(call => call.name === "prompt")).toBe(false)
  })

  it("rejects unavailable provider admission before any native generation or form reply", async () => {
    const h = harness(async () => { throw new Error("provider disabled") })
    const task = await h.repository.get("ntask_9f1bb0c3-2d9f-4b64-9ab5-73e92710fdc1")
    if (!task) throw new Error("Fixture task missing")
    h.forms.set("ses_child:form_child", makeForm("form_child", "ses_child", "Question"))
    await expect(h.runtime.start({ sessionID: "ses_child", prompt: "work" })).rejects.toThrow("provider disabled")
    await expect(h.runtime.resume({ taskID: task.id, sessionID: "ses_child" })).rejects.toThrow("provider disabled")
    await expect(h.runtime.continueParent({ sessionID: "ses_child", taskID: task.id, message: "children ready" })).rejects.toThrow("provider disabled")
    await expect(h.runtime.answer({ sessionID: "ses_child", questionID: "form_child", answer: { projectName: "test" } })).rejects.toThrow("provider disabled")
    await expect(h.runtime.deliver({ taskID: task.id, parentSessionID: "ses_root", result: "done" })).rejects.toThrow("provider disabled")
    expect(h.calls.filter((call) => ["prompt", "synthetic", "form.reply"].includes(call.name))).toEqual([])
  })

  it("persists deterministic child identity and rejects an unowned caller", async () => {
    const h = harness()
    const root = await h.runtime.resolveCaller("ses_root")
    expect(root).toEqual({ role: "orchestrator", rootSessionID: "ses_root", model: { providerID: "momo-qa", id: "root-model" } })
    const child = await h.runtime.resolveCaller("ses_child")
    expect(child).toEqual({ role: "worker", rootSessionID: "ses_root" })
    await expect(h.runtime.resolveCaller("ses_unowned")).rejects.toThrow("Session not found")

    const created = await h.runtime.createSession({
      taskID: "ntask_9f1bb0c3-2d9f-4b64-9ab5-73e92710fdc1",
      rootSessionID: "ses_root",
      parentSessionID: "ses_root",
      role: "worker",
      model: { providerID: "momo-qa", id: "momo-qa-model" },
    })
    expect(created.sessionID).toMatch(/^ses_[a-f0-9]{26}$/)
    const args = h.calls.find((call) => call.name === "create")?.input as Record<string, unknown>
    expect(args).toMatchObject({
      id: created.sessionID,
      parentID: "ses_root",
      agent: "momo-worker",
      model: { providerID: "momo-qa", id: "momo-qa-model" },
      location: { directory: "/workspace" },
    })
    expect((args.metadata as Record<string, unknown>).momoNativeTask).toMatchObject({ taskID: h.task.id, rootSessionID: "ses_root", role: "worker" })
  })

  it("only confirms the deterministic original user message in the task session", async () => {
    const h = harness()
    await h.runtime.start({ sessionID: h.task.sessionID!, prompt: h.task.prompt })
    const { id } = h.calls.find(call => call.name === "prompt")!.input as { id: string }
    for (const [messageID, type, confirmed] of [["another", "user", false], [id, "synthetic", false], [id, "user", true]] as const) {
      h.setContext([{ id: messageID, type, text: h.task.prompt, time: { created: 1 } }])
      expect(await h.runtime.hasOriginalPrompt!(h.task)).toBe(confirmed)
    }
  })

  it("never uses the original attempt's proof or replays an ambiguous replacement continuation", async () => {
    const h = harness(undefined, undefined, async () => {})
    const sessionID = h.task.sessionID!
    h.sessions.set(sessionID, { ...h.sessions.get(sessionID)!, model: h.task.model })
    h.task.decisionId = "replacement-decision"
    await h.runtime.start({ sessionID, prompt: h.task.prompt })
    const original = (h.calls.at(-1)!.input as { id: string }).id
    h.task.failedWorkerAttempt = { model: h.task.model!, sessionID: "old", decisionId: "old-decision", failureID: "rejected", reason: "rate_limit", failedAt: 1 }
    h.task.replacementStart = "issued"
    await h.runtime.start({ sessionID, prompt: h.task.prompt })
    const replacement = (h.calls.at(-1)!.input as { id: string }).id
    expect(replacement).not.toBe(original)
    h.calls.length = 0
    const user = (id: string): SessionMessageInfo => ({ id, type: "user", text: "work", time: { created: 1 } })
    h.setContext([user(original)])
    const resume = () => h.runtime.resume({ taskID: h.task.id, sessionID, persistAttempt: async attempt => { h.task.resumePromptAttempt = attempt } })
    await expect(resume()).rejects.toThrow("requires evidence of the original prompt")
    expect(h.task.resumePromptAttempt).toBeUndefined()
    expect(h.calls).toHaveLength(0)
    h.setContext([user(replacement)])
    await resume()
    const resumed = (h.calls.at(-1)!.input as { id: string }).id
    expect(h.task.resumePromptAttempt).toBe(1)
    h.task.attempts++
    await expect(resume()).rejects.toThrow("no confirmed interruption")
    h.inbox.set(resumed, { id: resumed, sessionID, delivery: "queue" })
    await resume()
    expect(h.calls.filter(call => call.name === "prompt")).toHaveLength(1)
  })

  it.each(["resume", "children", "answer", "form"] as const)("runs final receipt guard for %s without issuing a denied request", async action => {
    let admitted = false
    let checks = 0
    const h = harness(undefined, undefined, async (_task, _model, initial?: boolean) => {
      checks++
      expect(initial).toBe(false)
      if (!admitted) throw new Error("live route requirements not met")
    })
    const sessionID = h.task.sessionID!
    h.sessions.set(sessionID, { ...h.sessions.get(sessionID)!, model: h.task.model })
    h.task.decisionId = "decision"
    h.task.firstPrompt = "submitted"
    if (action === "form") h.forms.set("ses_child:form_child", makeForm("form_child", sessionID, "Question"))
    const run = () => action === "resume" ? h.runtime.resume({ taskID: h.task.id, sessionID })
      : action === "children" ? h.runtime.continueParent({ sessionID, taskID: h.task.id, message: "children ready" })
      : h.runtime.answer({ sessionID, questionID: h.task.question!.id, answer: "Yes" })
    await expect(run()).rejects.toThrow("live route requirements not met")
    expect(h.calls).toHaveLength(0)
    admitted = true
    await run()
    expect(checks).toBe(2)
    expect(h.calls.filter(call => ["prompt", "synthetic", "form.reply"].includes(call.name))).toHaveLength(1)
  })

  it("gates host-owned generations only for positively managed sessions", async () => {
    let checked = 0
    let available = false
    const h = harness(undefined, undefined, async () => {
      checked++
      if (!available) throw new Error("required capability disappeared")
    })
    h.task.decisionId = "decision"
    h.task.firstPrompt = "submitted"
    const child = { ...h.sessions.get("ses_child")!, model: h.task.model }
    const event = { sessionID: child.id, agent: child.agent!, model: h.task.model! }
    const root = h.sessions.get("ses_root")!
    await h.runtime.guardManagedGeneration({ ...event, sessionID: root.id }, async () => root)
    await h.runtime.guardManagedGeneration({ ...event, sessionID: "unrelated" }, async () => ({
      ...child, id: "unrelated", metadata: undefined,
    }))
    expect(checked).toBe(0)
    await expect(h.runtime.guardManagedGeneration(event, async () => { throw new Error("temporary session lookup failure") })).rejects.toThrow("temporary session lookup failure")
    await expect(h.runtime.guardManagedGeneration({ ...event, model: { ...event.model, variant: "wrong" } }, async () => child)).rejects.toThrow("no matching active assignment")
    await expect(h.runtime.guardManagedGeneration(event, async () => child)).rejects.toThrow("required capability disappeared")
    available = true
    await h.runtime.guardManagedGeneration(event, async () => child)
    expect(checked).toBe(2)
  })

  it("treats cold identity failures and superseded attempts as distinct from an unmanaged child", async () => {
    const h = harness()
    const child = { ...h.sessions.get("ses_child")!, metadata: undefined, model: h.task.model }
    const event = { sessionID: child.id, agent: child.agent!, model: h.task.model! }
    h.task.failedWorkerAttempt = { sessionID: child.id, model: event.model, decisionId: "old", failureID: "receipt", failedAt: 1, reason: "rate_limit" }
    h.task.sessionID = "replacement"
    await expect(h.runtime.guardManagedGeneration(event, async () => child)).rejects.toThrow("Superseded")
    h.repository.list = async () => { throw Error("unreadable task store") }
    await expect(h.runtime.guardManagedGeneration(event, async () => child)).rejects.toThrow("unreadable task store")
    const root = h.sessions.get("ses_root")!
    await h.runtime.guardManagedGeneration({ ...event, sessionID: root.id }, async () => root)
    await expect(h.runtime.guardManagedGeneration(event, async () => root)).rejects.toThrow("another session")
    h.repository.list = async () => []
    await expect(h.runtime.guardManagedGeneration(event, async () => { throw Error("missing host session") })).rejects.toThrow("missing host session")
  })

  it("blocks an unmarked child with a dispatch receipt but no task, without blocking an untracked sibling or root", async () => {
    const h = harness()
    h.repository.list = async () => []
    const child = { ...h.sessions.get("ses_child")!, metadata: undefined, model: h.task.model }
    h.dispatchedSessions.add(child.id)
    const guard = (session: SessionInfo) => h.runtime.guardManagedGeneration({
      sessionID: session.id, agent: session.agent!, model: session.model!,
    }, async () => session)
    await expect(guard(child)).rejects.toThrow("Native child ownership is ambiguous")
    await guard({ ...child, id: "ses_unmanaged" })
    await guard(h.sessions.get("ses_root")!)
  })

  it.each(["task", "session", "host"])("rejects %s drift across asynchronous host admission", async kind => {
    const event = { sessionID: "ses_child", agent: "momo-worker", model: { providerID: "momo-qa", id: "momo-qa-model" }, baseURL: "https://one.invalid" }
    const h = harness(undefined, undefined, async () => {
      await Promise.resolve()
      if (kind === "task") h.task.sessionID = "replacement"
      if (kind === "session") h.sessions.set(event.sessionID, { ...h.sessions.get(event.sessionID)!, metadata: undefined })
      if (kind === "host") event.baseURL = "https://two.invalid"
    })
    h.sessions.set(event.sessionID, { ...h.sessions.get(event.sessionID)!, model: event.model })
    await expect(h.runtime.guardManagedGeneration(event, async () => h.sessions.get(event.sessionID)!)).rejects.toThrow("changed during admission")
    expect(h.calls).toEqual([])
  })

  it("accepts a host default sentinel only without a configured override, never as an effort selection", async () => {
    let unconfigured = true
    const h = harness(undefined, undefined, async (_, model) => { expect(model.variant).toBeUndefined() }, undefined, async () => unconfigured)
    const child = { ...h.sessions.get("ses_child")!, model: { ...h.task.model!, variant: "default" } }
    const event = { sessionID: child.id, agent: child.agent!, model: child.model }
    await h.runtime.guardManagedGeneration(event, async () => child)
    unconfigured = false
    await expect(h.runtime.guardManagedGeneration(event, async () => child)).rejects.toThrow("assignment")
    unconfigured = true
    h.task.model = { ...h.task.model!, variant: "quick" }
    await expect(h.runtime.guardManagedGeneration(event, async () => child)).rejects.toThrow("assignment")
  })

  it("rejects a role that disappears after allocation and before the first prompt", async () => {
    let registered = true
    const h = harness(undefined, undefined, undefined, async () => registered)
    const allocation = { taskID: h.task.id, rootSessionID: "ses_root", parentSessionID: "ses_root",
      role: "worker" as const, model: h.task.model! }
    const { sessionID } = await h.runtime.createSession(allocation)
    h.task.sessionID = sessionID
    registered = false
    await expect(h.runtime.start({ sessionID, prompt: "Run the check" })).rejects.toThrow("no longer registered")
    await expect(h.runtime.createSession(allocation)).rejects.toThrow("No installed momo agent")
    expect(h.calls.map(call => call.name)).toEqual(["create"])
  })

  it("anchors a root objective to the latest genuine user turn, ignoring synthetic wakes", async () => {
    const h = harness()
    h.setContext([
      { id: "first", type: "user", time: { created: 1 }, text: "Earlier task" },
      { id: "wake", type: "synthetic", time: { created: 2 }, text: "Child finished", metadata: { momoNativeDelivery: { taskID: h.task.id } } },
      { id: "current", type: "user", time: { created: 3 }, text: "Build the full study" },
      { id: "question", type: "synthetic", time: { created: 4 }, text: "Answer this child" },
    ])
    expect(await h.runtime.currentUserTurn("ses_root")).toEqual({ id: "current", text: "Build the full study" })
    expect(await h.runtime.currentUserTurn("ses_child")).toBeUndefined()
  })

  it("admits deterministic root results for steering and launches task prompts without waiting for generation", async () => {
    const h = harness()
    await h.runtime.deliver({ parentSessionID: "ses_root", taskID: h.task.id, result: "done" })
    const result = h.calls.find((call) => call.name === "synthetic")?.input as Record<string, unknown>
    expect(result).toMatchObject({ sessionID: "ses_root", delivery: "steer", resume: true, text: "done" })

    let release: (() => void) | undefined
    h.setPromptResponse(new Promise<void>((resolve) => { release = resolve }))
    const prior = h.calls.find((call) => call.name === "prompt")
    expect(prior).toBeUndefined()
    await expect(h.runtime.start({ sessionID: "ses_child", prompt: "execute" })).resolves.toBeUndefined()
    const prompt = h.calls.find((call) => call.name === "prompt")?.input as Record<string, unknown>
    expect(prompt).toMatchObject({ sessionID: "ses_child", text: "execute", delivery: "queue" })
    release?.()
  })

  it("uses the delivered native child result without waking the root a second time", async () => {
    const h = harness()
    h.task.state = "succeeded"
    h.task.result = "done"
    h.setContext([{ id: "host-result", type: "synthetic", time: { created: 2 }, metadata: { source: "subagent", childID: h.task.sessionID, state: "completed" }, text: `<background-result kind="subagent" sessionID="${h.task.sessionID}" state="completed" description="momo task ${h.task.id}">\ndone\n</background-result>` }])
    expect(await h.runtime.deliver({ parentSessionID: "ses_root", taskID: h.task.id, result: "done" })).toEqual({ status: "delivered" })
    expect(h.calls.filter((call) => ["synthetic", "inbox.update"].includes(call.name))).toHaveLength(0)
  })

  it("keeps root notification when a native result belongs to another child", async () => {
    const h = harness()
    h.task.state = "succeeded"
    h.task.result = "done"
    h.setContext([{ id: "other-host-result", type: "synthetic", time: { created: 2 }, metadata: { source: "subagent", childID: "ses_other", state: "completed" }, text: '<background-result kind="subagent" sessionID="ses_other" state="completed" description="momo task other">\ndone\n</background-result>' }])
    expect(await h.runtime.deliver({ parentSessionID: "ses_root", taskID: h.task.id, result: "done" })).toEqual({ status: "admitted" })
    expect(h.calls.filter((call) => call.name === "synthetic")).toHaveLength(1)
  })

  it("keeps root notification for a synthetic lookalike without host child ownership", async () => {
    const h = harness()
    h.task.state = "succeeded"
    h.task.result = "done"
    h.setContext([{ id: "lookalike", type: "synthetic", time: { created: 2 }, metadata: { source: "other", childID: h.task.sessionID, state: "completed" }, text: `<background-result kind="subagent" sessionID="${h.task.sessionID}" state="completed" description="momo task ${h.task.id}">\ndone\n</background-result>` }])
    expect(await h.runtime.deliver({ parentSessionID: "ses_root", taskID: h.task.id, result: "done" })).toEqual({ status: "admitted" })
    expect(h.calls.filter((call) => call.name === "synthetic")).toHaveLength(1)
  })

  it("keeps root notification for a host marker with stale body or an earlier attempt", async () => {
    const h = harness()
    h.task.state = "succeeded"
    h.task.result = "current result"
    const marker = (body: string) => ({ id: "host-result", type: "synthetic" as const, time: { created: 2 }, metadata: { source: "subagent", childID: h.task.sessionID, state: "completed" }, text: `<background-result kind="subagent" sessionID="${h.task.sessionID}" state="completed" description="momo task ${h.task.id}">\n${body}\n</background-result>` })
    h.setContext([marker("old result")])
    expect(await h.runtime.deliver({ parentSessionID: "ses_root", taskID: h.task.id, result: "current result" })).toEqual({ status: "admitted" })
    expect(h.calls.filter((call) => call.name === "synthetic")).toHaveLength(1)

    h.inbox.clear()
    h.calls.length = 0
    h.task.attempts = 2
    h.setContext([marker("current result")])
    expect(await h.runtime.deliver({ parentSessionID: "ses_root", taskID: h.task.id, result: "current result" })).toEqual({ status: "admitted" })
    expect(h.calls.filter((call) => call.name === "synthetic")).toHaveLength(1)
  })

  it("retries a queued root result with one steer operation and preserves its identity", async () => {
    let admissions = 0
    const h = harness(async () => { admissions += 1 })
    const messageID = deliveryMessageID(h.task.id)
    h.inbox.set(messageID, { id: messageID, sessionID: "ses_root", delivery: "queue" })

    expect(await h.runtime.deliver({ parentSessionID: "ses_root", taskID: h.task.id, result: "done" })).toEqual({ status: "admitted" })

    expect(h.calls.filter(call => ["inbox.update", "synthetic"].includes(call.name))).toEqual([
      { name: "inbox.update", input: { sessionID: "ses_root", inboxID: messageID, delivery: "steer" } },
    ])
    expect(admissions).toBe(1)
    expect(h.inbox.get(messageID)?.delivery).toBe("steer")
  })

  it("does not steer an already admitted root result again", async () => {
    let admissions = 0
    const h = harness(async () => { admissions += 1 })
    const messageID = deliveryMessageID(h.task.id)
    h.inbox.set(messageID, { id: messageID, sessionID: "ses_root", delivery: "steer" })

    expect(await h.runtime.deliver({ parentSessionID: "ses_root", taskID: h.task.id, result: "done" })).toEqual({ status: "admitted" })
    expect(h.calls.filter(call => ["inbox.update", "synthetic"].includes(call.name))).toHaveLength(0)
    expect(admissions).toBe(0)
  })

  it("does not wake again after a consumed steer loses its response", async () => {
    let admissions = 0
    const h = harness(async () => { admissions += 1 })
    const messageID = deliveryMessageID(h.task.id)
    const args = { parentSessionID: "ses_root", taskID: h.task.id, result: "done" }
    h.inbox.set(messageID, { id: messageID, sessionID: "ses_root", delivery: "queue" })
    h.setAfterInboxUpdate(async () => {
      h.inbox.delete(messageID)
      h.setContext([{ id: messageID, type: "assistant", agent: "orchestrator", model: h.task.model!, time: { created: 1, completed: 2 }, content: [] }])
      throw Object.assign(new Error("response lost after acceptance"), { status: 503 })
    })

    await expect(h.runtime.deliver(args)).rejects.toThrow("response lost after acceptance")
    expect(await h.runtime.deliver(args)).toEqual({ status: "delivered" })
    expect(admissions).toBe(1)
    expect(h.calls.filter(call => ["inbox.update", "synthetic"].includes(call.name))).toHaveLength(1)
  })

  it("blocks a queued root steer when fresh model admission fails", async () => {
    const h = harness(async () => { throw new Error("provider disabled") })
    const messageID = deliveryMessageID(h.task.id)
    h.inbox.set(messageID, { id: messageID, sessionID: "ses_root", delivery: "queue" })

    await expect(h.runtime.deliver({ parentSessionID: "ses_root", taskID: h.task.id, result: "done" })).rejects.toThrow("provider disabled")
    expect(h.calls.filter(call => ["inbox.update", "synthetic"].includes(call.name))).toEqual([])
    expect(h.inbox.get(messageID)?.delivery).toBe("queue")
  })

  it("forwards answers built from exposed long native question identifiers", async () => {
    const h = harness()
    const key = "k".repeat(140)
    const value = "v".repeat(300)
    const fields = [{ key, type: "string" as const, options: [{ value, label: "Continue" }] }]
    h.task.question = { id: "form_child", prompt: "Choose", form: { fields } }
    h.forms.set("ses_child:form_child", { ...makeForm("form_child", "ses_child", "Choose"), fields })
    const exposed = taskDetail(h.task).questionFields?.[0]
    expect(exposed?.key).toBe(key)
    const option = exposed?.options?.[0]
    expect(typeof option === "object" && option?.value).toBe(value)
    if (!exposed?.key || typeof option !== "object" || option === null) throw new Error("Missing answer schema")
    await h.runtime.answer({ sessionID: "ses_child", questionID: "form_child", answer: { [exposed.key]: option.value } })
    expect(h.calls.find((call) => call.name === "form.reply")?.input).toMatchObject({ answer: { [key]: value } })
  })

  it("retracts queued department notifications before one aggregate wake", async () => {
    const h = harness()
    h.task.parentTaskID = "department"
    h.task.rootSessionID = "ses_other_root"
    h.task.state = "succeeded"
    await h.runtime.deliver({ parentSessionID: "ses_root", taskID: h.task.id, result: "done" })
    const result = h.calls.find((call) => call.name === "synthetic")?.input as Record<string, unknown>
    expect(result).toMatchObject({ delivery: "queue", resume: false })
    await h.runtime.continueParent({ sessionID: "ses_root", taskID: "department", message: "children ready", wakeID: "same-children", childTaskIDs: [h.task.id] })
    expect(h.calls.filter((call) => call.name === "inbox.cancel")).toHaveLength(1)
    expect(h.calls.at(-1)?.input).toMatchObject({ delivery: "steer", resume: true })
    expect(await h.runtime.inspectDelivery!({ parentSessionID: "ses_root", messageID: h.runtime.childrenWakeMessageID!("department", "same-children") })).toBe("admitted")
  })

  it("does not wake a department twice when its aggregate child notice is admitted", async () => {
    const h = harness()
    const messageID = h.runtime.childrenWakeMessageID!("department", "same-children")
    h.inbox.set(messageID, { id: messageID, sessionID: "ses_root", delivery: "steer" })

    expect(await h.runtime.continueParent({ sessionID: "ses_root", taskID: "department", message: "children ready", wakeID: "same-children", childTaskIDs: [h.task.id] })).toEqual({ status: "admitted" })
    expect(h.calls.filter(call => ["inbox.cancel", "synthetic"].includes(call.name))).toHaveLength(0)
  })

  it("retracts a resolved question notification and ignores a late forwarded answer", async () => {
    const h = harness()
    await h.runtime.ask({ parentSessionID: "ses_root", taskID: h.task.id, question: h.task.question! })
    const forwarded = makeForm("legacy-forwarded", "ses_root", "Question", { momoNativeFormKind: "question", momoNativeTaskID: h.task.id, momoNativeQuestionID: h.task.question!.id })
    expect(h.inbox.size).toBe(1)
    h.task.answer = "accepted"
    h.task.state = "queued"
    await h.runtime.closeQuestion!(h.task)
    expect(h.inbox.size).toBe(0)
    h.forms.set(`ses_root:${forwarded.id}`, forwarded)
    await h.runtime.onFormEvent({ id: "late", created: 1, type: "form.replied", data: { sessionID: "ses_root", id: forwarded.id, answer: { projectName: "late" } } })
    expect(h.calls.filter((call) => call.name === "parent.answer")).toHaveLength(0)
    expect(h.task.answer).toBe("accepted")
  })

  it("lets the scheduler wake managed parents without forms or synthetic bypass", async () => {
    const h = harness()
    h.task.parentTaskID = "department"
    await h.runtime.ask({ parentSessionID: "ses_root", taskID: h.task.id, question: h.task.question! })
    expect(h.calls.filter((call) => call.name === "form.create")).toHaveLength(0)
    expect(h.calls.filter((call) => call.name === "synthetic")).toHaveLength(0)
  })

  it("notifies the root model about a direct or escalated question without creating a form", async () => {
    const h = harness()
    await h.runtime.ask({ parentSessionID: "ses_root", taskID: h.task.id, question: h.task.question! })
    expect(h.calls.find((call) => call.name === "synthetic")?.input).toMatchObject({
      sessionID: "ses_root", resume: true, delivery: "steer",
      metadata: { momoNativeQuestionNotification: { taskID: h.task.id, questionID: h.task.question!.id } },
    })
    h.task.questionEscalated = true
    await h.runtime.escalateQuestion({ rootSessionID: "ses_root", taskID: h.task.id, question: h.task.question! })
    expect(h.calls.filter((call) => call.name === "synthetic")).toHaveLength(1)
    expect(h.calls.filter((call) => call.name === "form.create")).toHaveLength(0)
  })

  it("delivers a recovered parent answer exactly once into the same worker session", async () => {
    const h = harness()
    h.task.question = { id: "parent-question", prompt: "Which project?", transport: "parent" }
    const args = { sessionID: "ses_child", questionID: "parent-question", answer: "momo" }
    await h.runtime.answer(args)
    await h.runtime.answer(args)
    expect(h.calls.filter((call) => call.name === "synthetic").map(call => call.input)).toMatchObject([
      { sessionID: "ses_child", resume: true, delivery: "steer" },
    ])
    expect(h.calls.filter((call) => call.name === "form.reply")).toHaveLength(0)
  })

  it("resumes the original session if the waiting tool aborts during admission", async () => {
    const question = Promise.withResolvers<NativeTaskQuestion>()
    const controller = new AbortController()
    const h = harness(async () => controller.abort(new Error("service stopped")), question.resolve)
    h.task.state = "running"
    const waiting = h.runtime.askParent("ses_child", "Which project?", undefined, controller.signal)
    const aborted = waiting.then(() => undefined, (error: unknown) => error)
    const { id } = await question.promise
    await h.runtime.answer({ sessionID: "ses_child", questionID: id, answer: "momo" })
    expect(await aborted).toEqual(new Error("service stopped"))
    expect(h.calls.filter(call => call.name === "synthetic").map(call => call.input)).toMatchObject([
      { sessionID: "ses_child", resume: true, delivery: "steer" },
    ])
  })

  it("marks forwarded momo forms consumed so parent questions do not re-enter task event mapping", async () => {
    const h = harness()
    const consumed = await h.runtime.onFormEvent({
      id: "forwarded-created", created: 1, type: "form.created",
      data: { form: { id: "frm-forwarded", sessionID: "ses_root", title: "Question", fields: [], metadata: { momoNativeFormKind: "question" } } },
    })
    const original = await h.runtime.onFormEvent({
      id: "original-created", created: 2, type: "form.created",
      data: { form: { id: "frm-original", sessionID: "ses_child", title: "Question", fields: [], metadata: {} } },
    })
    expect(consumed).toBe(true)
    expect(original).toBe(false)
  })

  it("reconciles an aborted assistant step as interruption even when native outcome says failed", async () => {
    const h = harness()
    const session = h.sessions.get("ses_child")!
    h.sessions.set("ses_child", { ...session, outcome: "failed" })
    h.setContext([{
      id: "assistant-aborted", type: "assistant", agent: "momo-worker", model: { providerID: "momo-qa", id: "momo-qa-model" },
      time: { created: 1, completed: 2 }, content: [], error: { type: "aborted", message: "Step interrupted" },
    }])
    expect(await h.runtime.inspect("ses_child")).toEqual({ state: "interrupted" })
  })

  it("inspects the immutable assistant failure identity, originating model and completion time", async () => {
    const h = harness()
    const session = h.sessions.get("ses_child")!
    h.sessions.set("ses_child", { ...session, outcome: "failed" })
    const error = { type: "aborted" as const, message: "Step interrupted" }
    h.setContext([{
      id: "assistant-old", type: "assistant", agent: "momo-worker", model: { providerID: "momo-qa", id: "old-model" },
      time: { created: 1, completed: 1000 }, content: [],
      error: { ...error, type: "api" as const, message: "Model trains on request data. Privacy settings prohibit it." },
    }])
    const inspected = await h.runtime.inspect("ses_child")
    expect(inspected).toMatchObject({ state: "failed", failureID: "assistant-old", failureModel: { providerID: "momo-qa", id: "old-model" }, failureAt: 1000 })
  })

  it("preserves newer native typed quota evidence without interpreting assistant prose", async () => {
    const h = harness()
    const session = h.sessions.get("ses_child")!
    h.sessions.set("ses_child", { ...session, outcome: "failed" })
    const quota = { type: "provider.free-limit", status: 429, retryAfterMs: 37_243_000, message: "Free usage limit reached" }
    const message = { id: "quota-message", type: "assistant", agent: "momo-worker", model: { providerID: "free", id: "beam" }, time: { created: 1, completed: 1000 }, content: [], error: quota }
    // Native 2.1 emits a newer variant than the installed client declaration.
    h.setContext(JSON.parse(JSON.stringify([message])))
    expect(await h.runtime.inspect("ses_child")).toMatchObject({ state: "failed", failureID: "quota-message", failureAt: 1000, failureModel: message.model, failureQuota: { type: "provider.free-limit", status: 429, retryAfterMs: 37_243_000 } })
    h.setContext(JSON.parse(JSON.stringify([{ ...message, error: { type: "api", message: JSON.stringify(quota) } }])))
    expect((await h.runtime.inspect("ses_child")).failureQuota).toBeUndefined()
  })

  it("inspects native active state and completed assistant context instead of idle events", async () => {
    const h = harness()
    h.setActive({ ses_child: { type: "running" } })
    expect(await h.runtime.inspect("ses_child")).toEqual({ state: "running" })
    h.setActive({})
    h.sessions.set("ses_child", makeSession({
      id: "ses_child",
      agent: "momo-worker",
      parentID: "ses_root",
      outcome: "succeeded",
      tokens: { input: 31, output: 9 },
      metadata: { momoNativeTask: {
        version: 1,
        taskID: h.task.id,
        rootSessionID: "ses_root",
        parentSessionID: "ses_root",
        role: "worker",
        model: h.task.model,
      } },
    }))
    h.setContext([{
      id: "assistant-1",
      type: "assistant",
      agent: "momo-worker",
      model: { providerID: "momo-qa", id: "momo-qa-model" },
      time: { created: 1, completed: 2 },
      finish: "stop",
      content: [{ type: "text", text: "native result" }],
    }])

    expect(await h.runtime.inspect("ses_child")).toEqual({ state: "succeeded", result: "native result", usage: { inputTokens: 31, outputTokens: 9, scope: "session_cumulative" } })
    expect(await h.runtime.inspect("ses_missing")).toEqual({ state: "missing" })
  })
})

it("does not replay delivery when a non-404 message lookup contains not-found prose", async () => {
  const h = harness()
  h.setMessageError(Object.assign(new Error("upstream message not found in replica"), { status: 503 }))
  await expect(h.runtime.inspectDelivery!({ parentSessionID: "ses_root", messageID: "msg_result" })).rejects.toThrow("upstream message not found")
})

it("accepts the native typed missing-message result without matching error prose", async () => {
  const h = harness()
  h.setMessageError(Object.assign(new Error("localized provider message"), { _tag: "MessageNotFoundError" }))
  expect(await h.runtime.inspectDelivery!({ parentSessionID: "ses_root", messageID: "msg_result" })).toBe("missing")
})

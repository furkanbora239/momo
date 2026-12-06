import type { JobClassificationBatch } from "../native-catalog/job-classification-codec"
import type { SessionInfo } from "@opencode/client"
import { isObsoleteNativeDiscoveryFailure, connectedNativeProviders, createNativeControlStores, resolveNativeCatalogHealthDirectory, type NativeCatalogAdapter, type NativeCatalogContext } from "../native-catalog"
import type { createNativeRouter, NativeHostRequest, NativeJevRequest } from "../native-routing"
import type { NativeTask } from "../native-task"
import { createProviderHealthStore } from "../shared/provider-health"
import { isProviderDisabled } from "../shared/provider-toggles"
import { isModelAllowed } from "../shared/model-pool"
import { isOfficialPublicProvider, knownNativeAnonymousModel } from "../native-catalog/public-provider"
import { isNativeModelProviderConnected } from "../native-catalog/provider-admission"
import type { ModelInfo, ProviderInfo } from "@opencode/client"
import type { NativeModelRef } from "../native-routing"

export function createNativeTaskTransportAdmission(router: Pick<ReturnType<typeof createNativeRouter>, "assertExecutionTransport">) {
  return async (task: NativeTask, model: NativeModelRef, initialPrompt: boolean, host?: NativeHostRequest) => {
    if (!task.decisionId || task.dispatchStatus !== "recorded" || !task.sessionID || !task.role) {
      throw new Error("Native child task has no recorded dispatch receipt")
    }
    await router.assertExecutionTransport(task.decisionId, task.parentSessionID, model, task.role, {
      host, taskId: task.id, sessionId: task.sessionID, continuation: initialPrompt ? undefined : true,
      requirements: { requiredContextLength: task.requiredContextLength, requiredCapabilities: task.requiredCapabilities },
    })
  }
}

export function createNativeModelAdmission(input: {
  context: NativeCatalogContext
  homeDirectory: string
  catalog: NativeCatalogAdapter
  managerProviderID: string
  managerPublicModelID?: string
  reject: (message: string) => never
}) {
  const controls = createNativeControlStores(input.homeDirectory)
  const health = createProviderHealthStore(() => resolveNativeCatalogHealthDirectory(input.homeDirectory))

  function publicModels() {
    const models = input.catalog.snapshot().models.filter(model => model.anonymousAccess === true)
    return input.managerPublicModelID ? [...models, { providerID: input.managerProviderID, id: input.managerPublicModelID }] : models
  }

  function allowPublicModel(provider: ProviderInfo, ref: NativeModelRef, model: ModelInfo | undefined): boolean {
    if (ref.providerID === input.managerProviderID && ref.id === input.managerPublicModelID) return isOfficialPublicProvider(provider, model)
    return !!model && knownNativeAnonymousModel(provider, model)
  }

  function connected() {
    return connectedNativeProviders({ context: input.context, toggles: controls.readProviderToggles, health: health.readProviderHealth, now: Date.now, publicModels: publicModels(), allowPublicModel })
  }

  async function assertManagerProvider() {
    const current = await connected()
    if (!current.providers.some((provider) => provider.id === input.managerProviderID)) {
      input.reject(`Jev provider ${input.managerProviderID} is unavailable: ${current.unavailable[input.managerProviderID]?.reason ?? "not registered"}`)
    }
    if (current.publicOnlyProviders.includes(input.managerProviderID) && (!input.managerPublicModelID ||
      !isNativeModelProviderConnected(current, { providerID: input.managerProviderID, id: input.managerPublicModelID }))) {
      input.reject(`Jev provider ${input.managerProviderID} requires an active OpenCode integration connection`)
    }
    return current
  }

  function workerProviderConnected(current: Awaited<ReturnType<typeof connected>>, model: NativeModelRef) {
    // The separate public manager binding is not permission to run a worker.
    if (current.publicOnlyProviders.includes(model.providerID) &&
      model.providerID === input.managerProviderID && model.id === input.managerPublicModelID) return false
    return isNativeModelProviderConnected(current, model)
  }

  async function beforeRoutingRequest(request: NativeJevRequest): Promise<void> {
    const current = await input.catalog.catalog.listAvailable()
    const allowed = new Set(current.filter((model) => model.available).map((model) => `${model.providerID}/${model.id}`))
    // The manager is a separate provider from the worker pool. Check it last,
    // after any asynchronous catalog reconciliation, for every HTTP attempt.
    const providers = await assertManagerProvider()
    const pool = controls.readPool()
    for (const candidate of request.candidates) {
      if (!allowed.has(`${candidate.model.providerID}/${candidate.model.id}`) || !workerProviderConnected(providers, candidate.model)
        || !isModelAllowed(pool, candidate.model.providerID, candidate.model.id)
        || !input.catalog.pool.isAllowed(candidate.model)
        || (candidate.role === "advisor" && !input.catalog.pool.isConsultationAllowed(candidate.model))) input.reject("Native catalog eligibility changed before the Jev request")
    }
  }

  async function beforeModelRequest(session: SessionInfo): Promise<void> {
    if (!session.model) input.reject("Native session has no model assignment")
    const model = { providerID: session.model.providerID, id: session.model.id }
    const current = await input.catalog.catalog.listAvailable()
    const providers = await connected()
    if (!current.some((item) => item.available && item.providerID === model.providerID && item.id === model.id &&
      (session.parentID === undefined || session.model?.variant === undefined || item.effortVariants?.includes(session.model.variant)))) {
      input.reject("Native session model or selected effort is no longer available")
    }
    // The root model is the user's /models selection; the pool governs children.
    if (session.parentID !== undefined && (!input.catalog.pool.isAllowed(model)
      || (session.agent === "momo-advisor" && !input.catalog.pool.isConsultationAllowed(model)))) input.reject("Native child model is no longer in its allowed pool")
    if (!workerProviderConnected(providers, model)) input.reject("Native session provider is no longer available")
    const blocked = health.readProviderHealth()[model.providerID.trim().toLowerCase()]
    if (isProviderDisabled(controls.readProviderToggles(), model.providerID) || (blocked && !isObsoleteNativeDiscoveryFailure(blocked) && Date.now() < blocked.unavailableUntil)) input.reject("Native provider became unavailable before execution")
    if (session.parentID !== undefined && !isModelAllowed(controls.readPool(), model.providerID, model.id)) input.reject("Native child model left the allowed pool before execution")
  }

  async function beforeClassificationRequest(batch: JobClassificationBatch): Promise<void> {
    const available = await input.catalog.catalog.listAvailable()
    const providers = await assertManagerProvider()
    const pool = controls.readPool()
    for (const { input: entry } of batch.entries) {
      const model = entry.model
      if (!workerProviderConnected(providers, model) || !available.some(row => row.available && row.providerID === model.providerID && row.id === model.id)
        || !isModelAllowed(pool, model.providerID, model.id) || !input.catalog.pool.isAllowed(model)) input.reject("Classification model eligibility changed before the Jev request")
    }
  }

  function revision(): string {
    const snapshot = input.catalog.snapshot()
    return JSON.stringify({ pool: controls.readPool(), toggles: controls.readProviderToggles(), health: health.readProviderHealth(),
      providers: snapshot.connectedProviders, unavailable: snapshot.unavailableProviders,
      models: snapshot.models.map(model => [model.providerID, model.id, model.available]) })
  }

  return { assertManagerProvider, beforeRoutingRequest, beforeClassificationRequest, beforeModelRequest, revision }
}

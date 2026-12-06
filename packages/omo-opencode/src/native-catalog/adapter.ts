import type { ModelInfo, ProviderInfo } from "@opencode/client"
import { join } from "node:path"
import { createNativeLedgerOutcomeReader } from "../native-routing/outcome-reader"
import type { NativeCatalog, NativeKnowledge, NativeKnowledgeFact, NativeModelRef, NativeOutcomeStore, NativePool } from "../native-routing/types"
import { isModelAllowed } from "../shared/model-pool"
import { isProviderDisabled } from "../shared/provider-toggles"
import { createProviderHealthStore } from "../shared/provider-health"
import { createNativeControlStores } from "./native-control-stores"
import { createNativeLiveModelCache, fetchNativeLiveModels, type NativeLiveModel, type NativeLiveModelsResult } from "./live-models"
import { nativeModelFacts, resolveNativePriceSource } from "./model-facts"
import { matchesReferenceTransport, registryPrice } from "./reference-prices"
import { sharedSnapshotFacts } from "./shared-snapshot-facts"
import { hasUsableModelKnowledge, hasVerifiedKnowledgeSource } from "./knowledge-facts"
import { readBundledModelKnowledge } from "./model-cards"
import { createNativeCatalogKnowledgeStore } from "./knowledge-store"
import { resolveNativeCatalogHealthDirectory, resolveNativeOmoDirectory } from "./paths"
import { isOfficialPublicProvider, knownNativeAnonymousModel } from "./public-provider"
import { connectedNativeProviders, isNativeModelProviderConnected, isObsoleteNativeDiscoveryFailure } from "./provider-admission"
import type { NativeCatalogAdapterOptions, NativeCatalogModelFacts, NativeCatalogSnapshot } from "./types"
import { nativeRuntimeBinding, nativeTargetConfiguration, matchesHostRequest } from "./runtime-transport"

export function createNativeCatalogAdapter(options: NativeCatalogAdapterOptions) {
  const now = options.now ?? Date.now
  const liveModelCache = createNativeLiveModelCache()
  const omoDirectory = resolveNativeOmoDirectory(options.homeDirectory)
  const controlStores = createNativeControlStores(options.homeDirectory)
  const healthStore = createProviderHealthStore(() => resolveNativeCatalogHealthDirectory(options.homeDirectory))
  const knowledgeStore = options.knowledgeStore ?? createNativeCatalogKnowledgeStore(join(omoDirectory, "native", "catalog-knowledge.json"))
  const markUnavailable = options.markProviderUnavailable ?? healthStore.markProviderUnavailable
  const runtimeFacts = new WeakMap<NativeModelRef, { transport?: string; card?: NativeKnowledgeFact }>()
  let snapshotValue: NativeCatalogSnapshot = {
    fetchedAt: "", connectedProviders: [], models: [], sources: {}, transportModelIDs: {}, unregisteredLiveModels: {}, unavailableProviders: {},
  }
  let bootstrapValue: ReadonlyMap<string, NativeKnowledgeFact> = new Map()
  let advisorModels = new Set((options.advisorModels ?? []).map((model) => `${model.providerID}/${model.id}`))
  let refreshPromise: ReturnType<typeof refreshSnapshot> | undefined
  let refreshGeneration = 0
  let pendingGeneration = 0

  async function refreshSnapshot() {
    const [providerResponse, modelResponse] = await Promise.all([options.context.provider.list(), options.context.model.list()])
    const providers = providerResponse.data
    const models = modelResponse.data
    const [publishedModels, priceRegistry, sharedCatalog] = await Promise.all([
      options.readPublishedModels?.(models, providers) ?? new Map(),
      options.readPriceRegistry?.(),
      options.readSharedCatalog?.(),
    ])
    const publicModels = models.filter((model) => {
      const published = publishedModels.get(`${model.providerID}/${model.id}`)
      const provider = providers.find((item) => item.id === model.providerID)
      if (options.readSharedCatalog) return provider !== undefined && knownNativeAnonymousModel(provider, model)
      if (model.id !== model.modelID) return false
      return provider !== undefined && isOfficialPublicProvider(provider, model) && published?.inputPricePerMillion === 0 && published.outputPricePerMillion === 0
    }).map((model) => ({ providerID: model.providerID, id: model.id }))
    const publicKeys = new Set(publicModels.map((model) => `${model.providerID}/${model.id}`))
    const publicOnlyProviders = new Set<string>()
    const toggles = options.readToggles?.() ?? controlStores.readProviderToggles()
    const health = options.readHealth?.() ?? healthStore.readProviderHealth()
    const unavailableProviders: Record<string, { reason: string; until?: number; statusCode?: number }> = {}
    const configuredProviders = providers.filter((provider) => {
      const providerHealth = health[provider.id.trim().toLowerCase()]
      if (provider.activation === "disabled" || isProviderDisabled(toggles, provider.id)) {
        unavailableProviders[provider.id] = { reason: provider.activation === "disabled" ? "disabled in OpenCode provider settings" : "disabled by provider toggle" }
        return false
      }
      if (providerHealth && !isObsoleteNativeDiscoveryFailure(providerHealth) && now() < providerHealth.unavailableUntil) {
        unavailableProviders[provider.id] = { reason: providerHealth.reason, until: providerHealth.unavailableUntil }
        return false
      }
      return true
    })
    const connectionStates = await Promise.all(configuredProviders.map(async (provider) => {
      if (!provider.integrationID) return { provider, connected: true }
      const connected = await options.context.integration.connection.active(provider.integrationID)
      if (!connected && isOfficialPublicProvider(provider) && publicModels.some((model) => model.providerID === provider.id)) {
        publicOnlyProviders.add(provider.id)
        return { provider, connected: true }
      }
      if (!connected) unavailableProviders[provider.id] = { reason: "no active OpenCode integration connection" }
      return { provider, connected: connected !== undefined, connection: connected }
    }))
    const activeProviders = connectionStates.filter((item) => item.connected).map((item) => item.provider)
    const liveByProvider = new Map<string, NativeLiveModelsResult>()
    await Promise.all(activeProviders.map(async (provider) => {
      liveByProvider.set(provider.id, publicOnlyProviders.has(provider.id)
        ? { models: new Map(), authoritative: false }
        : await fetchNativeLiveModels(options, provider, models, markUnavailable, liveModelCache))
    }))
    for (const [providerID, live] of liveByProvider) {
      if (live.unavailable) unavailableProviders[providerID] = { ...live.unavailable }
    }

    const eligibleIDs = new Set(activeProviders.map((provider) => provider.id))
    const activeByID = new Map(connectionStates.map(state => [state.provider.id, state]))
    const facts: NativeCatalogModelFacts[] = []
    const bootstrap = new Map<string, NativeKnowledgeFact>()
    const unavailableModels: Record<string, { reason: string; until: number }> = {}
    const sources: Record<string, readonly string[]> = {}
    const transportModelIDs: Record<string, string> = {}
    const unregisteredLiveModels: Record<string, string[]> = {}
    for (const model of models) {
      if (!eligibleIDs.has(model.providerID) || !model.enabled || model.status === "deprecated") continue
      if (publicOnlyProviders.has(model.providerID) && !publicKeys.has(`${model.providerID}/${model.id}`)) continue
      const live = liveByProvider.get(model.providerID)
      if (live?.unavailable) continue
      const liveRecord = live?.models.get(model.modelID)
      if (live?.authoritative && !liveRecord) continue
      const modelRef = { providerID: model.providerID, id: model.id }
      const state = activeByID.get(model.providerID)
      const binding = state && nativeRuntimeBinding(state.provider, model)
      const oauth = state?.connection?.type === "credential" && state.connection.method === "oauth"
      // These sources are keyed by the visible ID, not the exact deployment.
      // An alias rebound to another offer cannot inherit their ability or price.
      const rebound = model.id !== model.modelID
      const metadata = rebound ? undefined : publishedModels.get(`${model.providerID}/${model.id}`)
      const published = oauth && metadata
        ? { ...metadata, inputPricePerMillion: undefined, outputPricePerMillion: undefined }
        : metadata
      const metadataPrice = published?.inputPricePerMillion !== undefined && published.outputPricePerMillion !== undefined
        ? { inputPerMillion: published.inputPricePerMillion, outputPerMillion: published.outputPricePerMillion, source: published.source }
        : undefined
      const researchedPrice = options.readSharedCatalog || rebound ? undefined : knowledgeStore.readPrice(modelRef)
      const publishedPrice = researchedPrice ?? metadataPrice
      const anonymousAccess = options.readSharedCatalog !== undefined && publicKeys.has(`${model.providerID}/${model.id}`)
      const price = anonymousAccess ? { source: "opencode.model.list" as const, verified: true }
        : researchedPrice ? { source: "provider" as const, verified: true }
        : metadataPrice ? { source: "models.dev" as const, verified: true } : resolveNativePriceSource(model, options)
      const fact = oauth || (rebound && price.source !== "configuration") ? nativeModelFacts({ ...model, cost: [] }, "unknown", false, liveRecord?.contextLength)
        : nativeModelFacts(model, price.source, price.verified, liveRecord?.contextLength, publishedPrice)
      const sharedFacts = sharedSnapshotFacts(sharedCatalog, model, state?.provider)
      const referencePrice = options.readSharedCatalog ? sharedFacts?.referencePrice : registryPrice(priceRegistry, model, state?.provider)
      const policy = await options.modelPolicyHealth?.get(modelRef)
      if (policy) unavailableModels[`${model.providerID}/${model.id}`] = { reason: policy.reason, until: policy.unavailableUntil }
      const enriched = { ...fact, ...(anonymousAccess ? { anonymousAccess } : {}), ...(published ? { published } : {}), ...(referencePrice ? { referencePrice } : {}),
        ...(binding && state ? { transportModelID: model.modelID, effortVariants: binding.efforts.map(option => option.id), effortOptions: binding.efforts,
          targetConfiguration: nativeTargetConfiguration(state.provider, model, binding) } : {}),
        ...(sharedFacts ? { sharedCatalog: sharedFacts.sharedCatalog } : {}) }
      const row = policy ? { ...enriched, available: false } : enriched
      facts.push(row)
      const key = `${model.providerID}/${model.id}`
      if (options.readSharedCatalog && matchesReferenceTransport(model, state?.provider, true)) {
        const card = readBundledModelKnowledge(modelRef, { canonical: `${model.providerID}/${model.modelID}` })
        if (card) bootstrap.set(key, card)
      }
      runtimeFacts.set(row, { transport: binding?.transport, card: bootstrap.get(key) })
      transportModelIDs[key] = model.modelID
      sources[key] = liveRecord === undefined
        ? ["opencode.provider.list", "opencode.model.list"]
        : ["opencode.provider.list", "opencode.model.list", "provider.GET /models"]
    }
    collectUnregisteredLiveModels(activeProviders, models, liveByProvider, unregisteredLiveModels)
    const maintenance = await options.readMaintenance?.()
    const snapshot: NativeCatalogSnapshot = {
      fetchedAt: new Date(now()).toISOString(),
      connectedProviders: activeProviders.filter((provider) => !liveByProvider.get(provider.id)?.unavailable).map((provider) => provider.id),
      models: facts,
      sources,
      transportModelIDs,
      unregisteredLiveModels,
      unavailableProviders,
      unavailableModels,
      ...(sharedCatalog ? { sharedCatalog: { revision: sharedCatalog.manifest.sha256, source: sharedCatalog.source,
        asOf: sharedCatalog.manifest.asOf, checkedAt: sharedCatalog.checkedAt, stale: sharedCatalog.stale } } : {}),
      ...(maintenance ? { maintenance: { queued: maintenance.filter((item) => item.status === "queued").length, paused: maintenance.filter((item) => item.status === "paused").length, running: maintenance.filter((item) => item.status === "running").length, completed: maintenance.filter((item) => item.status === "completed").length, failed: maintenance.filter((item) => item.status === "failed").length, pauseReasons: [...new Set(maintenance.filter((item) => item.status === "paused").map((item) => item.reason ?? "unknown"))] } } : {}),
    }
    return { snapshot, bootstrap }
  }

  function collectUnregisteredLiveModels(
    providers: readonly ProviderInfo[],
    models: readonly ModelInfo[],
    liveByProvider: ReadonlyMap<string, NativeLiveModelsResult>,
    result: Record<string, string[]>,
  ): void {
    for (const provider of providers) {
      const live = liveByProvider.get(provider.id)
      if (!live?.authoritative || live.unavailable) continue
      const knownIDs = new Set(models.filter((model) => model.providerID === provider.id).map((model) => model.modelID))
      const unknown = [...live.models.keys()].filter((modelID) => !knownIDs.has(modelID))
      if (unknown.length > 0) result[provider.id] = unknown
    }
  }

  async function refresh(): Promise<NativeCatalogSnapshot> {
    if (!refreshPromise) {
      pendingGeneration = ++refreshGeneration
      refreshPromise = refreshSnapshot()
    }
    const generation = pendingGeneration
    const pending = refreshPromise
    let result: Awaited<typeof pending>
    try {
      result = await pending
    } finally {
      if (refreshPromise === pending) refreshPromise = undefined
    }
    const { snapshot, bootstrap } = result
    const current = await connectedNativeProviders({
      context: options.context,
      toggles: () => options.readToggles?.() ?? controlStores.readProviderToggles(),
      health: () => options.readHealth?.() ?? healthStore.readProviderHealth(),
      now,
      publicModels: snapshot.models.filter((model) => options.readSharedCatalog ? model.anonymousAccess === true :
        model.inputPricePerMillion === 0 && model.outputPricePerMillion === 0),
      allowPublicModel: options.readSharedCatalog ? (provider, _ref, model) => !!model && knownNativeAnonymousModel(provider, model) : undefined,
    })
    const allowed = new Set(current.providers.map((provider) => provider.id))
    const models = snapshot.models.filter(model => isNativeModelProviderConnected(current, model) &&
      (model.anonymousAccess !== true || current.publicModelKeys.has(`${model.providerID}/${model.id}`)))
    const visibleKeys = new Set(models.map(model => `${model.providerID}/${model.id}`))
    const filterModelKeys = <T>(records: Readonly<Record<string, T>>) =>
      Object.fromEntries(Object.entries(records).filter(([key]) => visibleKeys.has(key)))
    const visible: NativeCatalogSnapshot = {
      ...snapshot,
      connectedProviders: snapshot.connectedProviders.filter((id) => allowed.has(id)),
      models,
      sources: filterModelKeys(snapshot.sources),
      transportModelIDs: filterModelKeys(snapshot.transportModelIDs),
      unavailableModels: filterModelKeys(snapshot.unavailableModels ?? {}),
      unregisteredLiveModels: Object.fromEntries(Object.entries(snapshot.unregisteredLiveModels).filter(([id]) => allowed.has(id))),
      unavailableProviders: { ...snapshot.unavailableProviders, ...current.unavailable },
    }
    if (generation === refreshGeneration) {
      snapshotValue = visible
      bootstrapValue = new Map(visible.models.flatMap(model => {
        const key = `${model.providerID}/${model.id}`
        const card = bootstrap.get(key)
        return card ? [[key, card] as const] : []
      }))
    }
    return visible
  }

  async function currentBinding(ref: NativeModelRef) {
    // Do not reuse a public cache generation or an in-flight catalog refresh
    // as proof of which transport the native alias currently resolves to.
    const models = (await options.context.model.list()).data.filter(model =>
      model.providerID === ref.providerID && model.id === ref.id)
    const providers = (await options.context.provider.list()).data.filter(provider => provider.id === ref.providerID)
    if (models.length !== 1 || providers.length !== 1 || !models[0]!.enabled ||
        models[0]!.status === "deprecated" || providers[0]!.activation === "disabled") return
    const binding = nativeRuntimeBinding(providers[0]!, models[0]!)
    return binding && { binding, model: models[0]! }
  }

  const catalog: NativeCatalog = {
    listAvailable: async () => (await refresh()).models,
    capturedTransport: row => runtimeFacts.get(row)?.transport,
    async readTransport(ref, host) {
      const first = await currentBinding(ref)
      if (!host || !first) return first?.binding.transport
      if (!await matchesHostRequest(first.binding, first.model, ref.variant, host)) return
      // Reading a streamed request body and resolving two registry resources
      // are asynchronous. Reject observed movement; these are not atomic reads.
      const last = await currentBinding(ref)
      if (last?.binding.transport === first.binding.transport) return last.binding.transport
    },
  }
  const pool = {
    isAllowed(model) { return isModelAllowed(options.readPool?.() ?? controlStores.readPool(), model.providerID, model.id) },
    isConsultationAllowed(model) {
      return advisorModels.size > 0 && advisorModels.has(`${model.providerID}/${model.id}`) && isModelAllowed(options.readPool?.() ?? controlStores.readPool(), model.providerID, model.id)
    },
  } satisfies NativePool
  const knowledge: NativeKnowledge = {
    get(model) {
      const key = `${model.providerID}/${model.id}`
      if (options.readSharedCatalog) {
        const captured = runtimeFacts.get(model)
        return (captured ? captured.card : bootstrapValue.get(key)) ?? { model: { providerID: model.providerID, id: model.id }, known: false }
      }
      const current = snapshotValue.models.find((item) => item.providerID === model.providerID && item.id === model.id)
      let local = options.readKnowledge?.(model)
      try {
        local ??= knowledgeStore.read(model)
      } catch (error) {
        options.onError?.(`native catalog knowledge read failed for ${model.providerID}/${model.id}`, error)
      }
      if (local && hasUsableModelKnowledge(local)) return local
      return readBundledModelKnowledge(model, { canonical: current?.canonical, transportID: snapshotValue.transportModelIDs[key] })
        ?? (local ? hasVerifiedKnowledgeSource(local) ? local : { ...local, known: false } : { model, known: false })
    },
    research: options.researchModel,
    researchFailed(model, error) { options.onError?.(`model knowledge research failed for ${model.providerID}/${model.id}`, error) },
  }
  const ledgerOutcomes = options.routerStore ? createNativeLedgerOutcomeReader(options.routerStore) : undefined
  const outcomes: NativeOutcomeStore = {
    list: () => options.listOutcomes?.() ?? ledgerOutcomes?.list() ?? [],
  }

  return {
    catalog,
    pool,
    knowledge,
    outcomes,
    refresh,
    async listProviderIDs() { return (await options.context.provider.list()).data.map((provider) => provider.id) },
    snapshot: () => snapshotValue,
    knowledgeStore,
    setAdvisorModels(models: readonly NativeModelRef[]) { advisorModels = new Set(models.map((model) => `${model.providerID}/${model.id}`)) },
  }
}

export type NativeCatalogAdapter = ReturnType<typeof createNativeCatalogAdapter>

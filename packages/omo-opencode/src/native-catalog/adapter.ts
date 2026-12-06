import type { ModelInfo, ProviderInfo } from "@opencode/client"
import { join } from "node:path"
import { createNativeLedgerOutcomeReader } from "../native-routing/outcome-reader"
import type { NativeCatalog, NativeKnowledge, NativeModelRef, NativeOutcomeStore, NativePool } from "../native-routing/types"
import { isModelAllowed } from "../shared/model-pool"
import { isProviderDisabled } from "../shared/provider-toggles"
import { createProviderHealthStore } from "../shared/provider-health"
import { createNativeControlStores } from "./native-control-stores"
import { createNativeLiveModelCache, fetchNativeLiveModels, type NativeLiveModel, type NativeLiveModelsResult } from "./live-models"
import { nativeModelFacts, resolveNativePriceSource } from "./model-facts"
import { registryPrice } from "./reference-prices"
import { hasUsableModelKnowledge, hasVerifiedKnowledgeSource } from "./knowledge-facts"
import { readBundledModelKnowledge } from "./model-cards"
import { createNativeCatalogKnowledgeStore } from "./knowledge-store"
import { resolveNativeCatalogHealthDirectory, resolveNativeOmoDirectory } from "./paths"
import { isOfficialPublicProvider } from "./public-provider"
import { officialOpenAIResponses, sameOpenAIConnection } from "./official-openai-responses"
import { connectedNativeProviders, isObsoleteNativeDiscoveryFailure } from "./provider-admission"
import type { NativeCatalogAdapterOptions, NativeCatalogModelFacts, NativeCatalogSnapshot } from "./types"

export function createNativeCatalogAdapter(options: NativeCatalogAdapterOptions) {
  const now = options.now ?? Date.now
  const liveModelCache = createNativeLiveModelCache()
  const omoDirectory = resolveNativeOmoDirectory(options.homeDirectory)
  const controlStores = createNativeControlStores(options.homeDirectory)
  const healthStore = createProviderHealthStore(() => resolveNativeCatalogHealthDirectory(options.homeDirectory))
  const knowledgeStore = options.knowledgeStore ?? createNativeCatalogKnowledgeStore(join(omoDirectory, "native", "catalog-knowledge.json"))
  const markUnavailable = options.markProviderUnavailable ?? healthStore.markProviderUnavailable
  let snapshotValue: NativeCatalogSnapshot = {
    fetchedAt: "", connectedProviders: [], models: [], sources: {}, transportModelIDs: {}, unregisteredLiveModels: {}, unavailableProviders: {},
  }
  let advisorModels = new Set((options.advisorModels ?? []).map((model) => `${model.providerID}/${model.id}`))
  let refreshPromise: ReturnType<typeof refreshSnapshot> | undefined
  let refreshGeneration = 0
  let pendingGeneration = 0

  async function refreshSnapshot() {
    const [providerResponse, modelResponse] = await Promise.all([options.context.provider.list(), options.context.model.list()])
    const providers = providerResponse.data
    const models = modelResponse.data
    const [publishedModels, priceRegistry] = await Promise.all([
      options.readPublishedModels?.(models, providers) ?? new Map(),
      options.readPriceRegistry?.(),
    ])
    const publicModels = models.filter((model) => {
      const published = publishedModels.get(`${model.providerID}/${model.id}`)
      const provider = providers.find((item) => item.id === model.providerID)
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
    const officialIDs = new Set<string>()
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
      const official = officialOpenAIResponses(state?.provider, model)
      if (official) officialIDs.add(model.id)
      const oauth = model.providerID === "openai" && state?.provider.integrationID === "openai" &&
        state.connection?.type === "credential" && state.connection.method === "oauth"
      const { referencePrice: publishedReference, ...metadata } = publishedModels.get(`${model.providerID}/${model.id}`) ?? {}
      const publishedMetadata = metadata.source && !(oauth && !official)
        ? { ...metadata, source: metadata.source }
        : undefined
      const published = oauth && publishedMetadata
        ? { ...publishedMetadata, inputPricePerMillion: undefined, outputPricePerMillion: undefined }
        : publishedMetadata
      const metadataPrice = published?.inputPricePerMillion !== undefined && published.outputPricePerMillion !== undefined
        ? { inputPerMillion: published.inputPricePerMillion, outputPerMillion: published.outputPricePerMillion, source: published.source }
        : undefined
      // Historical research cards lack a transport binding; never use them for billing.
      const own = resolveNativePriceSource(model, options)
      const fact = oauth ? nativeModelFacts({ ...model, cost: [] }, "unknown", false, liveRecord?.contextLength)
        : metadataPrice ? nativeModelFacts(model, "models.dev", true, liveRecord?.contextLength, metadataPrice)
          : nativeModelFacts(model, own.source, own.verified, liveRecord?.contextLength)
      const referencePrice = (!oauth || official)
        ? (official ? publishedReference : undefined) ?? registryPrice(priceRegistry, model, state?.provider)
        : undefined
      const policy = await options.modelPolicyHealth?.get(modelRef)
      if (policy) unavailableModels[`${model.providerID}/${model.id}`] = { reason: policy.reason, until: policy.unavailableUntil }
      const referencePriceUnknownReason = oauth && !official
        ? "Effective OpenAI OAuth transport does not match the official exact model"
        : "No complete exact-model public rates for the verified transport in the available sources"
      const enriched = { ...fact, ...(published ? { published } : {}),
        ...(referencePrice ? { referencePrice } : { referencePriceUnknownReason }) }
      facts.push(policy ? { ...enriched, available: false } : enriched)
      const key = `${model.providerID}/${model.id}`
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
      ...(maintenance ? { maintenance: { covered: maintenance.filter(item => item.status === "covered").length, queued: maintenance.filter((item) => item.status === "queued").length, paused: maintenance.filter((item) => item.status === "paused").length, running: maintenance.filter((item) => item.status === "running").length, completed: maintenance.filter((item) => item.status === "completed").length, failed: maintenance.filter((item) => item.status === "failed").length, pauseReasons: [...new Set(maintenance.filter((item) => item.status === "paused").map((item) => item.reason ?? "unknown"))] } } : {}),
    }
    return { snapshot, officialIDs, connection: connectionStates.find(item => item.provider.id === "openai")?.connection }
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
    let observed: Awaited<ReturnType<typeof refreshSnapshot>>
    try {
      observed = await pending
    } finally {
      if (refreshPromise === pending) refreshPromise = undefined
    }
    const { snapshot } = observed
    const current = await connectedNativeProviders({
      context: options.context,
      toggles: () => options.readToggles?.() ?? controlStores.readProviderToggles(),
      health: () => options.readHealth?.() ?? healthStore.readProviderHealth(),
      now,
      publicModels: snapshot.models.filter((model) => model.inputPricePerMillion === 0 && model.outputPricePerMillion === 0),
    })
    const allowed = new Set(current.providers.map((provider) => provider.id))
    // Admission above waited on other providers. Revalidate official Responses
    // references if inventory or the active connection changed meanwhile.
    const stableIDs = new Set<string>()
    if (observed.officialIDs.size) {
      const latest = (await options.context.model.list()).data
      const provider = current.providers.find(item => item.id === "openai")
      const connection = await options.context.integration.connection.active("openai")
      for (const model of latest) {
        if (!sameOpenAIConnection(observed.connection, connection) || !model.enabled || model.status === "deprecated" ||
          !officialOpenAIResponses(provider, model)) continue
        stableIDs.add(model.id)
      }
    }
    const filterKeys = <T>(records: Readonly<Record<string, T>>) => Object.fromEntries(Object.entries(records).filter(([key]) => allowed.has(key.split("/")[0])))
    const visible: NativeCatalogSnapshot = {
      ...snapshot,
      connectedProviders: snapshot.connectedProviders.filter((id) => allowed.has(id)),
      models: snapshot.models.filter((model) => allowed.has(model.providerID) && (!current.publicOnlyProviders.includes(model.providerID) || model.inputPricePerMillion === 0 && model.outputPricePerMillion === 0))
        .filter(model => model.providerID !== "openai" || !observed.officialIDs.has(model.id) || stableIDs.has(model.id)),
      sources: filterKeys(snapshot.sources),
      transportModelIDs: filterKeys(snapshot.transportModelIDs),
      unregisteredLiveModels: filterKeys(snapshot.unregisteredLiveModels),
      unavailableProviders: { ...snapshot.unavailableProviders, ...current.unavailable },
    }
    if (generation === refreshGeneration) snapshotValue = visible
    return visible
  }

  const catalog: NativeCatalog = { listAvailable: async () => (await refresh()).models }
  const pool = {
    isAllowed(model) { return isModelAllowed(options.readPool?.() ?? controlStores.readPool(), model.providerID, model.id) },
    isConsultationAllowed(model) {
      const models = options.readAdvisorModels?.()
      const listed = models ? models.some(item => item.providerID === model.providerID && item.id === model.id) : advisorModels.has(`${model.providerID}/${model.id}`)
      return listed && isModelAllowed(options.readPool?.() ?? controlStores.readPool(), model.providerID, model.id)
    },
  } satisfies NativePool
  const knowledge: NativeKnowledge = {
    get(model) {
      let local = options.readKnowledge?.(model)
      try {
        local ??= knowledgeStore.read(model)
      } catch (error) {
        options.onError?.(`native catalog knowledge read failed for ${model.providerID}/${model.id}`, error)
      }
      if (local && hasUsableModelKnowledge(local)) return local
      const key = `${model.providerID}/${model.id}`
      const current = snapshotValue.models.find((item) => item.providerID === model.providerID && item.id === model.id)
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

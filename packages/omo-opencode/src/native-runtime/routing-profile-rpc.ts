import type { Plugin } from "@opencode/plugin"
import { z } from "zod"
import type { ManagerConfig } from "../config/schema/decision-engine"
import type { createNativeControlStores, NativeCatalogAdapter } from "../native-catalog"
import type { NativeRouter } from "../native-routing/router"
import { isProviderDisabled, setProviderDisabled } from "../shared/provider-toggles"
import { isOfficialFreeJev } from "./free-jev"
import type { createNativeModelAdmission } from "./model-admission"
import { routingModel, routingProfile, routingProfileID, routingProfileLabel, type createRoutingProfileStore } from "./routing-profile"
import type { createRoutingAssistant } from "./routing-assistant"

const providerRow = z.object({
  id: z.string(), allowed: z.boolean(), connected: z.boolean(), reason: z.string().optional(), until: z.number().optional(),
})
const modelRow = z.object({
  ...routingModel.shape,
  available: z.boolean(), type: z.string().optional(), displayName: z.string().optional(), toolCall: z.boolean().optional(),
  inputPricePerMillion: z.number().optional(), outputPricePerMillion: z.number().optional(), reason: z.string().optional(),
})
export const routingStatus = z.object({
  revision: z.string().max(128), active: routingProfileID, profiles: z.partialRecord(routingProfileID, routingProfile),
  labels: z.record(routingProfileID, routingProfileLabel).default({}), showOnStartup: z.boolean().default(true), legacy: routingProfile,
  jev: z.object({ free: z.boolean().optional(), label: z.string(), available: z.boolean(), reason: z.string().optional(), retryAt: z.number().optional() }),
  openAIDecisions: z.object({ available: z.boolean(), reason: z.string().optional() }).optional(),
  models: z.array(modelRow), providers: z.array(providerRow),
  lastDecision: z.object({
    status: z.string(), reason: z.string().optional(), selected: z.object({ model: routingModel, role: z.string(), by: z.string() }).optional(),
  }).optional(),
})
export type RoutingStatus = z.infer<typeof routingStatus>

export const routingSuggestion = z.object({
  decision: routingModel, workers: z.array(routingModel),
  reasons: z.object({ decision: z.string(), workers: z.string() }),
})

export function registerRoutingProfileRpc(ctx: Pick<Plugin.Context, "rpc">, deps: {
  profiles: ReturnType<typeof createRoutingProfileStore>
  assistant: ReturnType<typeof createRoutingAssistant>
  catalog: Pick<NativeCatalogAdapter, "refresh" | "listProviderIDs">
  manager: ManagerConfig["jev"]
  controls: ReturnType<typeof createNativeControlStores>
  admission: Pick<ReturnType<typeof createNativeModelAdmission>, "assertManagerProvider">
  router: Pick<NativeRouter, "status">
}) {
  const { profiles, catalog, manager, controls } = deps
  const freeJev = isOfficialFreeJev(manager)
  async function snapshot(): Promise<RoutingStatus> {
    const [catalogue, providerIDs, history] = await Promise.all([catalog.refresh(), catalog.listProviderIDs(), deps.router.status()])
    const toggles = controls.readProviderToggles()
    const status = await deps.admission.assertManagerProvider().then(
      () => ({ available: history.jevRetryAt === undefined, reason: history.jevRetryAt ? "Jev circuit breaker is open" : undefined }),
      (error: unknown) => ({ available: false, reason: error instanceof Error ? error.message.slice(0, 240) : "Jev provider unavailable" }),
    )
    const stored = profiles.read()
    const { revision, active, profiles: saved } = stored
    const effectiveProfiles = Object.fromEntries(Object.entries(saved).map(([id, profile]) => [id, profile && profiles.effective(profile)]))
    if (profiles.read().revision !== revision) throw new Error("Routing settings changed. Refresh the panel.")
    const result = routingStatus.parse({
      revision, active, profiles: effectiveProfiles, labels: stored.labels, showOnStartup: stored.showOnStartup, legacy: profiles.legacy(),
      jev: { free: freeJev, label: `${manager.provider_id}/${manager.model}`, ...status, retryAt: history.jevRetryAt },
      lastDecision: history.lastDecision,
      models: catalogue.models.map(model => ({
        ...model, reason: catalogue.unavailableModels?.[`${model.providerID}/${model.id}`]?.reason.slice(0, 240),
      })),
      providers: providerIDs.map(id => ({
        id, allowed: !isProviderDisabled(toggles, id), connected: catalogue.connectedProviders.includes(id),
        reason: catalogue.unavailableProviders[id]?.reason?.slice(0, 240), until: catalogue.unavailableProviders[id]?.until,
      })),
    })
    return JSON.parse(JSON.stringify(result)) as RoutingStatus
  }

  return ctx.rpc.register({
    id: "momo.routing",
    methods: {
      snapshot: { input: z.strictObject({}), output: routingStatus },
      save: { input: z.strictObject({ revision: z.string().max(128), profileID: routingProfileID, profile: routingProfile.refine(p => p.decision.kind !== "openai-decisions", "OpenAI Decisions is retired"), activate: z.boolean().optional() }), output: z.object({ revision: z.string() }) },
      profileCreate: { input: z.strictObject({ revision: z.string().max(128), profileID: routingProfileID, label: routingProfileLabel, copyFrom: routingProfileID.optional(), preset: z.literal("jev").optional() }).refine(p => !p.copyFrom || !p.preset, "Choose either a preset or a source profile"), output: z.object({ revision: z.string() }) },
      profileRename: { input: z.strictObject({ revision: z.string().max(128), profileID: routingProfileID, label: routingProfileLabel }), output: z.object({ revision: z.string() }) },
      profileActivate: { input: z.strictObject({ revision: z.string().max(128), profileID: routingProfileID }), output: z.object({ revision: z.string() }) },
      profileStartup: { input: z.strictObject({ revision: z.string().max(128), showOnStartup: z.boolean() }), output: z.object({ revision: z.string() }) },
      suggest: { input: z.strictObject({ model: routingModel, profileID: routingProfileID }), output: routingSuggestion },
      provider: { input: z.strictObject({ providerID: z.string().min(1), allowed: z.boolean() }), output: z.strictObject({}) },
    },
    events: {},
  }, {
    snapshot,
    async save({ revision, profileID, profile, activate = true }) {
      const state = profiles.read()
      if (state.revision !== revision) throw new Error("Routing settings changed. Reopen the panel to get the latest settings.")
      if (profile.decision.kind === "openai-decisions") throw new Error("OpenAI Decisions is retired")
      const previous = state.profiles[profileID] ?? profiles.legacy()
      const valid = await deps.assistant.validate(profile, profiles.effective(previous))
      return { revision: profiles.save(revision, profileID, valid, activate).revision }
    },
    async profileCreate({ revision, profileID, label, copyFrom, preset }) {
      const cleanLabel = routingProfileLabel.parse(label)
      const state = profiles.read()
      if (state.revision !== revision) throw new Error("Routing settings changed. Reopen the panel to get the latest settings.")
      if (preset && (copyFrom || !freeJev)) throw new Error("Jev preset requires the official free binding and no source profile")
      if (preset && profileID === state.active) throw new Error("Choose a new, inactive profile ID for the Jev preset")
      const profile = copyFrom === undefined
        ? { decision: { kind: preset ?? "manual" as const }, pool: { mode: "paused" as const, models: [] }, advisors: [], research: { kind: "off" as const } }
        : state.profiles[copyFrom] ?? (copyFrom === "auto" ? profiles.legacy() : undefined)
      if (!profile) throw new Error("Source routing profile is not configured")
      return { revision: profiles.create(revision, profileID, cleanLabel, profile).revision }
    },
    async profileRename({ revision, profileID, label }) {
      const cleanLabel = routingProfileLabel.parse(label)
      return { revision: profiles.rename(revision, profileID, cleanLabel).revision }
    },
    async profileActivate({ revision, profileID }) { return { revision: profiles.activate(revision, profileID).revision } },
    async profileStartup({ revision, showOnStartup }) { return { revision: profiles.startup(revision, showOnStartup).revision } },
    suggest: input => deps.assistant.suggest(input.model, input.profileID),
    async provider({ providerID, allowed }) {
      if (!(await catalog.listProviderIDs()).includes(providerID)) throw new Error("Provider is no longer registered in OpenCode")
      controls.writeProviderToggles(setProviderDisabled(controls.readProviderToggles(), providerID, !allowed))
      return {}
    },
  })
}

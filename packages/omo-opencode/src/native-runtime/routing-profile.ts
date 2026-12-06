import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { z } from "zod"
import type { ModelPool } from "../shared/model-pool"

export const routingProfileID = z.string().min(1).max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).refine(
  id => !["__proto__", "prototype", "constructor"].includes(id),
)
export type RoutingProfileID = string
const safeText = z.string().min(1).max(256).refine(value => value.trim() === value && !/[\u0000-\u001f\u007f-\u009f]/u.test(value))
export const routingProfileLabel = z.string().trim().min(1).max(48).refine(value => !/[\u0000-\u001f\u007f-\u009f]/u.test(value))
export const routingModel = z.strictObject({ providerID: safeText, id: safeText })
const models = z.array(routingModel).max(256)
// OpenCode 2.4 Credential.ID.create(): cred_ followed by a 26-character ascending ID.
export const decisionsCredentialID = z.string().regex(/^cred_[0-9a-f]{12}[A-Za-z0-9]{14}$/)
export function isAccountSource(source?: string): source is "native" | "saved-openai" {
  return source === "native" || source === "saved-openai"
}
export const decisionsPolicy = z.strictObject({
  kind: z.literal("openai-decisions"),
  source: z.enum(["legacy", "native", "saved-openai"]).optional(),
  credentialID: decisionsCredentialID.optional(),
}).refine(value => value.credentialID === undefined || isAccountSource(value.source))
export type DecisionsPolicy = z.infer<typeof decisionsPolicy>
export const routingProfile = z.strictObject({
  decision: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("jev"), fallback: routingModel.optional() }),
    z.strictObject({ kind: z.literal("chat"), model: routingModel, fallback: routingModel.optional() }),
    decisionsPolicy,
    z.strictObject({ kind: z.literal("manual") }),
  ]),
  pool: z.strictObject({ mode: z.enum(["all", "allowlist", "paused"]), models }),
  advisors: models,
  research: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("inherit") }),
    z.strictObject({ kind: z.literal("cheapest") }),
    z.strictObject({ kind: z.literal("off") }),
    z.strictObject({ kind: z.literal("chat"), model: routingModel }),
  ]),
})
export type RoutingProfile = z.infer<typeof routingProfile>
const stateSchema = z.strictObject({
  version: z.literal(1),
  revision: z.string().max(128),
  active: routingProfileID,
  autoSelected: z.boolean().default(false),
  profiles: z.partialRecord(routingProfileID, routingProfile),
  labels: z.record(routingProfileID, routingProfileLabel).default({}),
  showOnStartup: z.boolean().default(true),
})
type RoutingProfileState = z.infer<typeof stateSchema>

export function effectiveRoutingPool(profile: RoutingProfile): ModelPool {
  return {
    version: 1, updatedAt: "",
    mode: profile.pool.mode,
    allowed: profile.pool.models.map(model => ({
      providerID: model.providerID, modelID: model.id,
    })),
  }
}

export function createRoutingProfileStore(path: string, legacy: () => RoutingProfile, freeJev = false) {
  // Project only for use or explicit copies. Metadata writes retain the original bindings.
  function effective(profile: RoutingProfile): RoutingProfile {
    if (profile.decision.kind !== "openai-decisions") return profile
    return { ...profile, decision: { kind: freeJev ? "jev" : "manual" } }
  }
  let cached: { source: string; state: RoutingProfileState } | undefined
  function read(): RoutingProfileState {
    try {
      const source = readFileSync(path, "utf8")
      if (cached?.source === source) return cached.state
      const raw = JSON.parse(source) as Record<string, unknown>
      if (!("autoSelected" in raw)) raw.autoSelected = raw.active === "auto" && typeof raw.revision === "string" && raw.revision.length > 0
      const state = stateSchema.parse(raw)
      cached = { source, state }
      return state
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { version: 1, revision: "", active: "auto", autoSelected: false, profiles: {}, labels: {}, showOnStartup: true }
      }
      throw new Error("Cannot read project routing profiles", { cause: error })
    }
  }
  function current(): RoutingProfile | undefined {
    const state = read()
    if (!state.revision || (state.active === "auto" && !state.autoSelected)) return
    const profile = state.profiles[state.active]
    if (!profile && state.active === "auto") return effective(legacy())
    if (!profile) throw new Error("Active routing profile is missing")
    return effective(profile)
  }
  function commit(expected: string, update: (state: RoutingProfileState) => RoutingProfileState): RoutingProfileState {
    const state = read()
    if (state.revision !== expected) throw new Error("Routing settings changed. Reopen the panel to get the latest settings.")
    const next = stateSchema.parse({ ...update(state), revision: randomUUID() })
    mkdirSync(dirname(path), { mode: 0o700, recursive: true })
    const temporary = `${path}.${next.revision}.tmp`
    try {
      const source = JSON.stringify(next, null, 2) + "\n"
      writeFileSync(temporary, source, { mode: 0o600, flag: "wx" })
      renameSync(temporary, path)
      cached = { source, state: next }
    } finally {
      rmSync(temporary, { force: true })
    }
    return next
  }
  function save(expected: string, active: RoutingProfileID, profile: RoutingProfile, activate = true): RoutingProfileState {
    return commit(expected, state => ({
      ...state, active: activate ? active : state.active, autoSelected: activate ? active === "auto" : state.autoSelected,
      profiles: { ...state.profiles, [active]: profile },
    }))
  }
  function create(expected: string, id: RoutingProfileID, label: string, profile: RoutingProfile): RoutingProfileState {
    return commit(expected, state => {
      if (id in state.profiles || id in state.labels) throw new Error("Routing profile already exists")
      return { ...state, profiles: { ...state.profiles, [id]: effective(profile) }, labels: { ...state.labels, [id]: label } }
    })
  }
  function rename(expected: string, id: RoutingProfileID, label: string): RoutingProfileState {
    return commit(expected, state => {
      if (!(id in state.profiles)) throw new Error("Routing profile is not configured")
      return { ...state, labels: { ...state.labels, [id]: label } }
    })
  }
  function activate(expected: string, id: RoutingProfileID): RoutingProfileState {
    const state = read()
    if (state.revision !== expected) throw new Error("Routing settings changed. Reopen the panel to get the latest settings.")
    if (id !== "auto" && !state.profiles[id]) throw new Error("Routing profile is not configured")
    if (state.active === id && (id !== "auto" || state.autoSelected)) return state
    return commit(expected, state => {
      if (id !== "auto" && !state.profiles[id]) throw new Error("Routing profile is not configured")
      return { ...state, active: id, autoSelected: id === "auto" }
    })
  }
  function startup(expected: string, showOnStartup: boolean): RoutingProfileState {
    return commit(expected, state => ({ ...state, showOnStartup }))
  }
  return { read, current, save, create, rename, activate, startup, legacy: () => effective(legacy()), effective }
}

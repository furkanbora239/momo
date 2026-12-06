import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { ManagerConfigSchema } from "../config/schema/decision-engine"
import { isOfficialFreeJev } from "./free-jev"
import { registerRoutingProfileRpc, type RoutingStatus } from "./routing-profile-rpc"
import { createRoutingProfileStore, type RoutingProfile } from "./routing-profile"

const model = { providerID: "openai", id: "worker" }
const bound: RoutingProfile = {
  decision: { kind: "openai-decisions", source: "saved-openai", credentialID: "cred_123456789abcABCDEFGHIJKLMN" },
  advisors: [model], pool: { mode: "allowlist", models: [model] }, research: { kind: "chat", model },
}
const defaults = ManagerConfigSchema.parse({}).jev
for (const [name, override] of Object.entries({ official: {}, authenticated: { authentication: "provider" as const },
  provider: { provider_id: "proxy" }, endpoint: { base_url: "https://proxy.invalid/v1" }, model: { model: "jev-1.13" } })) {
  test(`retired Decisions projection and Jev preset: ${name}`, async () => {
    const manager = { ...defaults, ...override }
    const free = name === "official"
    const root = mkdtempSync(join(tmpdir(), "momo-retired-decisions-"))
    const path = join(root, "profiles.json")
    const source = JSON.stringify({ version: 1, revision: "original", active: "one", profiles: { one: bound } })
    writeFileSync(path, source)
    const profiles = createRoutingProfileStore(path, () => bound, isOfficialFreeJev(manager))
    const expected = { ...bound, decision: { kind: free ? "jev" : "manual" } }
    type Inputs = { profileID: string; revision: string }
    let methods!: {
      snapshot(): Promise<RoutingStatus>
      save(input: Inputs & { profile: RoutingProfile }): Promise<unknown>
      profileCreate(input: Inputs & { label: string; preset?: "jev"; copyFrom?: string }): Promise<{ revision: string }>
    }
    let catalogReads = 0
    const ctx = { rpc: { register(def: { methods: object }, handlers: typeof methods) {
      expect(def.methods).not.toHaveProperty("decisionsAccounts")
      methods = handlers
    } } } as unknown as Plugin.Context
    try {
      await registerRoutingProfileRpc(ctx, { profiles, manager,
        admission: { assertManagerProvider: async () => new Set() }, router: { status: async () => ({}) },
        controls: { readProviderToggles: () => ({ disabled: [] }) },
        catalog: { refresh: async () => { catalogReads++; return { models: [] } }, listProviderIDs: async () => [] },
      } as Parameters<typeof registerRoutingProfileRpc>[1])
      expect(profiles.current()).toEqual(expected)
      const snapshot = await methods.snapshot()
      expect(snapshot).toMatchObject({ revision: "original", active: "one", profiles: { one: expected }, jev: { free } })
      expect(snapshot.openAIDecisions).toBeUndefined()
      const input = { revision: "original", profileID: "two", label: "Two" }
      await expect(methods.save({ ...input, profile: bound })).rejects.toThrow("retired")
      await expect(methods.profileCreate({ ...input, preset: "jev", copyFrom: "one" })).rejects.toThrow()
      expect(readFileSync(path, "utf8")).toBe(source)
      const preset = methods.profileCreate({ ...input, preset: "jev" })
      if (free) {
        await preset
        expect(profiles.read().profiles.two).toEqual({ decision: { kind: "jev" }, pool: { mode: "paused", models: [] }, research: { kind: "off" }, advisors: [] })
      } else await expect(preset).rejects.toThrow("official free")
      await methods.profileCreate({ ...input, profileID: "copy", revision: profiles.read().revision, copyFrom: "one" })
      expect(profiles.read()).toMatchObject({ active: "one", profiles: { one: bound, copy: expected } })
      expect(catalogReads).toBe(1)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
}

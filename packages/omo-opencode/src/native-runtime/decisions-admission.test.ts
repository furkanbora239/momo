import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { NativeJevRequest } from "../native-routing/types"
import { createProfileDecisionsBackend } from "./decisions-admission"
import { createRoutingProfileStore, type RoutingProfile } from "./routing-profile"

for (const source of ["native", "saved-openai"] as const)
for (const change of ["switch", "disconnect"]) test(`${source} admission rejects a ${change} after key lookup without reaching HTTP admission`, async () => {
  const root = mkdtempSync(join(tmpdir(), "momo-decisions-race-"))
  const id = "cred_123456789abcABCDEFGHIJKLMN"
  let connected = true, lookups = 0, advances = 0
  const profile: RoutingProfile = { decision: { kind: "openai-decisions", source, credentialID: id },
    pool: { mode: "all", models: [] }, advisors: [], research: { kind: "off" } }
  const store = createRoutingProfileStore(join(root, "profiles.json"), () => profile)
  const ctx = {
    provider: { list: async () => ({ data: [{ id: "openai", integrationID: "openai" }] }) },
    integration: {
      get: async () => ({ data: { id: source === "native" ? "momo-openai-decisions" : "openai",
        connections: connected ? [{ type: "credential", method: "key", id, label: "fixture" }] : [] } }),
      connection: { resolve: async () => { lookups++; return { type: "key", key: "fixture" } } },
    },
  } as unknown as Plugin.Context
  try {
    const { revision } = store.save("", "selected", profile)
    const backend = createProfileDecisionsBackend(ctx, { read: store.read, current: () => store.read().profiles[store.read().active] }, { beforeRoutingRequest: async () => {
      if (lookups && change === "switch") store.save(revision, "other", { ...profile, decision: { kind: "openai-decisions" } })
      else if (lookups) connected = false
    } })
    const request = { input: { prompt: "" }, candidates: [
      { model: { providerID: "worker", id: "test" }, role: "worker", facts: {}, knowledge: {} },
    ] } as NativeJevRequest
    await expect(backend.choose(request, {
      beforeRequest() { advances++; throw new Error("test forbids transport") }, recordAttempt() {},
    })).rejects.toThrow(change === "switch" ? "changed" : "unavailable")
    expect(lookups).toBe(1)
    expect(advances).toBe(0)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

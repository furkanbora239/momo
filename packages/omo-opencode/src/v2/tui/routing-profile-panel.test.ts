import { describe, expect, test } from "bun:test"
import { routingProfileCommands } from "./routing-profile-panel"
import type { V2TuiContext } from "./types"
import type { createRoutingStatusPanel } from "./routing-status-panel"

const profile = { decision: { kind: "manual" }, pool: { mode: "paused", models: [] }, advisors: [], research: { kind: "off" } }
function harness(choices: (string | undefined)[], prompts: (string | undefined)[] = []) {
  const calls: { method: string; input: Record<string, unknown> }[] = []
  let status = { revision: "r1", active: "auto", profiles: { saved: profile }, labels: { saved: "Research" }, showOnStartup: true, legacy: profile, jev: { label: "Jev", free: true, available: false }, models: [], providers: [] }
  const ctx = {
    location: { directory: "/project" },
    client: { rpc: { call: async ({ method, input }: { method: string; input: Record<string, unknown> }) => {
      calls.push({ method, input })
      if (method === "profileStartup") status = { ...status, revision: "r2", showOnStartup: false }
      if (method === "profileCreate") status = { ...status, revision: "r3" }
      return { output: method === "snapshot" ? status : { revision: status.revision } }
    } } },
    ui: { dialog: { select: async () => choices.shift(), prompt: async () => prompts.shift(), set: () => {} }, toast: { show: () => {} } },
  } as unknown as V2TuiContext
  const command = routingProfileCommands(ctx, {} as ReturnType<typeof createRoutingStatusPanel>)[0]
  return { run: (input?: string) => command.run?.(input), calls }
}
describe("profile command", () => {
  test("activates saved profiles by pointer and cancellation makes no mutation", async () => {
    const selected = harness(["profile:saved"])
    await selected.run()
    expect(selected.calls).toEqual([{ method: "snapshot", input: {} }, { method: "profileActivate", input: { revision: "r1", profileID: "saved" } }])
    const cancelled = harness([undefined])
    await cancelled.run()
    expect(cancelled.calls.map(call => call.method)).toEqual(["snapshot"])
    const direct = harness([])
    await direct.run("Research")
    expect(direct.calls[1].method).toBe("profileActivate")
  })
  test("startup opt-out refreshes revision before creating Unicode named blank profile", async () => {
    const h = harness(["action:manage", "action:startup", "action:create", undefined], ["研究"])
    await h.run()
    expect(h.calls.find(call => call.method === "profileStartup")?.input).toEqual({ revision: "r1", showOnStartup: false })
    expect(h.calls.find(call => call.method === "profileCreate")?.input).toEqual({ revision: "r2", profileID: "profile", label: "研究" })
  })
  test("copies a saved profile with a collision-safe slug and can rename it", async () => {
    const h = harness(["action:manage", "action:copy", "saved", "action:rename", "saved", undefined], ["Saved", "New name"])
    await h.run()
    expect(h.calls.find(call => call.method === "profileCreate")?.input).toEqual({
      revision: "r1", profileID: "saved-2", label: "Saved", copyFrom: "saved",
    })
    expect(h.calls.find(call => call.method === "profileRename")?.input).toEqual({
      revision: "r3", profileID: "saved", label: "New name",
    })
  })
  test("editing a saved profile does not activate it when cancelled", async () => {
    const h = harness(["action:manage", "action:edit", "saved", undefined])
    await h.run()
    expect(h.calls.map(call => call.method)).toEqual(["snapshot", "snapshot"])
  })
  test("the add tile uses the current revision and copies only after confirmation", async () => {
    const h = harness(["action:create", "copy", undefined], ["Araştırma"])
    await h.run()
    expect(h.calls.find(call => call.method === "profileCreate")?.input).toEqual({
      revision: "r1", profileID: "arastirma", label: "Araştırma", copyFrom: "auto",
    })
    expect(h.calls.map(call => call.method)).toEqual(["snapshot", "profileCreate", "snapshot"])
    const cancelled = harness(["action:create", undefined, undefined], ["Cancelled"])
    await cancelled.run()
    expect(cancelled.calls.map(call => call.method)).toEqual(["snapshot", "snapshot"])
  })
})

test("gallery and management create a free Jev preset without copying or activating", async () => {
  for (const prefix of [[], ["action:manage"]]) {
    const h = harness([...prefix, "action:create-jev", undefined], ["Decision"])
    await h.run()
    expect(h.calls).toEqual([{ method: "snapshot", input: {} }, {
      method: "profileCreate", input: { revision: "r1", profileID: "decision", label: "Decision", preset: "jev" },
    }, { method: "snapshot", input: {} }])
    const cancelled = harness([...prefix, "action:create-jev", undefined], [undefined])
    await cancelled.run()
    expect(cancelled.calls.every(call => call.method === "snapshot")).toBe(true)
  }
})

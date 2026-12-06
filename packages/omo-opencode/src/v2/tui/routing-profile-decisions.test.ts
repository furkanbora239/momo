import { expect, test } from "bun:test"
import { routingProfileCommands } from "./routing-profile-panel"
import type { V2TuiContext } from "./types"
import type { createRoutingStatusPanel } from "./routing-status-panel"

const profile = {
  decision: { kind: "openai-decisions", source: "native" },
  pool: { mode: "paused", models: [] }, advisors: [], research: { kind: "off" },
}

function harness(choices: (string | undefined)[], free?: boolean) {
  const calls: { method: string; input: Record<string, unknown> }[] = []
  const options: { title: string; options: { value: unknown; disabled?: boolean }[] }[] = []
  const status = {
    revision: "r1", active: "auto", profiles: {}, labels: {}, legacy: profile,
    jev: { label: "opencode/jev-free", free, available: false, reason: "Temporarily unavailable" },
    models: [], providers: [],
  }
  const ctx = {
    location: { directory: "/project" },
    client: {
      rpc: { call: async ({ method, input }: { method: string; input: Record<string, unknown> }) => {
        calls.push({ method, input })
        return { output: method === "snapshot" ? status : { revision: "r2" } }
      } },
    },
    ui: { dialog: {
      select: async (arg: typeof options[number]) => { options.push(arg); return choices.shift() },
      confirm: async () => true, set: () => {},
    }, toast: { show: () => {} } },
  } as unknown as V2TuiContext
  const command = routingProfileCommands(ctx, {} as ReturnType<typeof createRoutingStatusPanel>).find(row => row.id === "omo.native.routing")
  return { run: () => command?.run?.(), calls, options }
}

test("retired settings have a switch path but no account picker or unbind action", async () => {
  for (const free of [true, false, undefined]) {
    const h = harness(["decision", undefined, undefined], free)
    await h.run()
    const rows = h.options.find(row => row.title === "Decision model")?.options
    expect(rows?.map(row => row.value)).toEqual(["jev", "chat", "manual", "fallback", "clear"])
    expect(rows?.[0]).toMatchObject({ title: free ? "Free Jev" : "Configured Jev", description: "Temporarily unavailable" })
    expect(h.calls.map(call => call.method)).toEqual(["snapshot"])
  }
})

test("switching retired settings to Jev writes only the new decision", async () => {
  const h = harness(["decision", "jev", "save"], true)
  await h.run()
  expect(h.calls[1]).toEqual({ method: "save", input: {
    revision: "r1", profileID: "auto", activate: false, profile: { ...profile, decision: { kind: "jev" } },
  } })
})

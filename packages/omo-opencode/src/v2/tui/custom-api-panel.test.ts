import { describe, expect, test } from "bun:test"
import { openCustomApi } from "./custom-api-panel"
import { routingProfileCommands } from "./routing-profile-panel"
import type { createRoutingStatusPanel } from "./routing-status-panel"
import type { V2TuiContext } from "./types"

const providerID = "momo-custom-" + "a".repeat(32)
const output = { providerID, name: "Custom", baseURL: "https://example.test/v1", models: [{ id: "one", tools: true, context: 32768, output: 4096 }, { id: "two", tools: true, context: 32768, output: 4096 }] }
function harness(prompts: (string | undefined)[], choices: (string | undefined)[], confirm = true, response: unknown = output) {
  const calls: unknown[] = []
  const notices: { title?: string; message: string; variant?: string }[] = []
  const ctx = {
    location: { directory: "/project" },
    client: { rpc: { call: async (input: unknown) => {
      calls.push(input)
      if (response instanceof Error) throw response
      return { output: response }
    } } },
    ui: { dialog: {
      prompt: async () => prompts.shift(), select: async () => choices.shift(), confirm: async () => confirm,
    }, toast: { show: (notice: { title?: string; message: string; variant?: string }) => notices.push(notice) } },
  } as unknown as V2TuiContext
  return { ctx, calls, notices }
}

describe("custom API dialog", () => {
  test("sends the server contract and identifies the registered provider", async () => {
    const h = harness(["Custom", "https://example.test/v1", "one, two,one", "32768", "4096"], ["yes"])
    await openCustomApi(h.ctx)
    expect(h.calls).toEqual([{ rpcID: "momo.customProviders", method: "create", location: { directory: "/project" }, input: {
      name: "Custom", baseURL: "https://example.test/v1", models: output.models,
    } }])
    expect(h.notices[0]).toMatchObject({ variant: "success" })
    expect(h.notices[0].message).toContain(providerID)
    expect(h.notices[0].message).toContain("Custom")
    expect(h.notices[0].message).toContain("/models")
  })
  test("allows loopback HTTP and explicitly sends false tool capability", async () => {
    const h = harness(["Local", "http://localhost:1234/v1", "one", "100", "20"], ["no"])
    await openCustomApi(h.ctx)
    expect((h.calls[0] as { input: unknown }).input).toEqual({ name: "Local", baseURL: "http://localhost:1234/v1", models: [{ id: "one", tools: false, context: 100, output: 20 }] })
  })
  test("cancellation and invalid inputs never call RPC", async () => {
    for (const h of [
      harness(["Custom", "https://example.test", "one", "100", "20"], ["no"], false),
      harness(["Custom", "https://example.test", "one", undefined], ["no"]),
      harness(["Custom", "http://example.test/v1"], []),
      harness(["Custom", "https://user:secret@example.test/v1"], []),
      harness(["Custom", "https://example.test", "one", "100", "101"], ["no"]),
      harness(["Custom", "https://example.test", "one", "bad", "1"], ["no"]),
    ]) {
      await openCustomApi(h.ctx)
      expect(h.calls).toEqual([])
      expect(JSON.stringify(h.notices)).not.toContain("secret")
    }
  })
  test("backend errors and malformed responses never report success or leak errors", async () => {
    for (const response of [null, {}, { id: "wrong" }, new Error("secret from backend")]) {
      const h = harness(["Custom", "https://example.test", "one", "100", "20"], ["no"], true, response)
      await openCustomApi(h.ctx)
      expect(h.notices[0].variant).toBe("error")
      expect(JSON.stringify(h.notices)).not.toContain("secret")
    }
  })
  test("registers a slash command without disturbing profile commands", () => {
    const h = harness([], [])
    const commands = routingProfileCommands(h.ctx, {} as ReturnType<typeof createRoutingStatusPanel>)
    expect(commands.some(command => command.slash?.name === "momo-custom-api")).toBe(true)
    expect(commands.some(command => command.slash?.name === "momo-profile")).toBe(true)
    expect(commands.some(command => command.slash?.name === "momo-routing-providers")).toBe(true)
  })
  test("provider panel offers custom setup and retains provider toggles", async () => {
    const profile = { decision: { kind: "manual" }, pool: { mode: "paused", models: [] }, advisors: [], research: { kind: "off" } }
    const row = { id: "existing", allowed: true, connected: true }
    const status = { revision: "r1", active: "auto", profiles: {}, labels: {}, showOnStartup: false, legacy: profile, jev: { label: "Jev", available: false }, models: [], providers: [row] }
    const calls: { method: string; input: unknown }[] = []
    const menus: { title: string; options: { title: string; value: unknown }[] }[] = []
    const selections: unknown[] = [{ kind: "provider", row }, undefined]
    const ctx = {
      location: { directory: "/project" },
      client: { rpc: { call: async ({ method, input }: { method: string; input: unknown }) => {
        calls.push({ method, input }); return { output: status }
      } } },
      ui: { dialog: { select: async (menu: typeof menus[number]) => { menus.push(menu); return selections.shift() }, confirm: async () => true, set: () => {} }, toast: { show: () => {} } },
    } as unknown as V2TuiContext
    const command = routingProfileCommands(ctx, {} as ReturnType<typeof createRoutingStatusPanel>).find(item => item.slash?.name === "momo-routing-providers")
    await command?.run?.()
    expect(menus[0].options.map(option => option.title)).toContain("Add OpenAI-compatible API")
    expect(calls.find(call => call.method === "provider")?.input).toEqual({ providerID: "existing", allowed: false })
  })
})

import { describe, expect, it } from "bun:test"
import { createFakeV2TuiContext } from "./fake-tui-context"
import { registerRoutingProfileStartup } from "./routing-profile-startup"
import type { V2TuiContext } from "./types"

const profile = { decision: { kind: "manual" }, pool: { mode: "paused", models: [] }, advisors: [], research: { kind: "off" } }
const snapshot = {
  revision: "rev-1", active: "auto", profiles: { work: profile }, labels: { work: "Work" }, showOnStartup: true,
  legacy: profile, jev: { label: "Jev", free: true, available: true }, models: [], providers: [],
}

function fixture(options: { route?: "home" | "session"; sessionID?: string; freshChatID?: string; enabled?: boolean; selection?: string; name?: string; snapshotGate?: Promise<void>; fail?: boolean; unavailableReads?: number; wait?: (ms: number) => Promise<void> } = {}) {
  const fake = createFakeV2TuiContext({ directory: "/project" })
  let route = options.route ?? "home"
  let attempted = false
  let unavailableReads = options.unavailableReads ?? 0
  const retries: number[] = []
  const calls: { method: string; input: unknown }[] = []
  let selection = options.selection
  const dialogs: { current?: string; options: readonly { value: string; title: string }[] }[] = []
  const ctx = {
    ...fake.ctx,
    storage: { memory: (_key: string, _options: unknown) => [
      { get attempted() { return attempted } },
      (fn: (draft: { attempted: boolean }) => void) => { const draft = { attempted }; fn(draft); attempted = draft.attempted },
    ] },
    client: { rpc: { call: async (args: { method: string; input: unknown }) => {
      calls.push(args)
      if (args.method === "snapshot") await options.snapshotGate
      if (args.method === "snapshot" && unavailableReads-- > 0) {
        throw Object.assign(new Error("RPC is unavailable: momo.routing"), { type: "rpc.unavailable" })
      }
      if (options.fail) throw new Error("offline")
      return { output: args.method === "snapshot" ? { ...snapshot, showOnStartup: options.enabled ?? true } : {} }
    } } },
    ui: { ...fake.ctx.ui, router: { current: () => ({ type: route, sessionID: options.sessionID }) }, dialog: {
      ...fake.ctx.ui.dialog, prompt: async () => options.name, select: async (input: typeof dialogs[number]) => { dialogs.push(input); const choice = selection; selection = undefined; return choice },
    } },
  } as unknown as V2TuiContext
  const stop = registerRoutingProfileStartup(ctx, async ms => { retries.push(ms); await options.wait?.(ms) }, options.freshChatID)
  const render = () => { const claim = fake.slotClaims[0]!.claim; claim.render({}) }
  const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve() }
  return { fake, calls, dialogs, render, flush, retries, stop, setRoute: (value: "home" | "session") => { route = value } }
}

describe("routing profile startup", () => {
  it("shows saved profiles on initial home, marking current, and does not repeat after dismissal", async () => {
    const f = fixture()
    f.render(); await f.flush()
    expect(f.dialogs).toHaveLength(1)
    expect(f.dialogs[0]?.current).toBe("profile:auto")
    expect(f.dialogs[0]?.options.map(option => option.value)).toEqual(["profile:auto", "profile:work", "action:create-jev", "action:create", "action:manage"])
    f.setRoute("session"); f.render(); f.setRoute("home"); f.render(); await f.flush()
    expect(f.dialogs).toHaveLength(1)
    expect(f.calls.map(call => call.method)).toEqual(["snapshot"])
    f.stop()
    expect(f.fake.slotClaims[0]?.unregistered).toBe(true)
  })

  it("skips resumed sessions and server opt-out", async () => {
    const resumed = fixture({ route: "session" })
    resumed.render(); await resumed.flush(); resumed.setRoute("home"); resumed.render(); await resumed.flush()
    expect(resumed.calls).toHaveLength(0)
    const disabled = fixture({ enabled: false })
    disabled.render(); await disabled.flush()
    expect(disabled.dialogs).toHaveLength(0)
    resumed.stop(); disabled.stop()
  })

  it("shows the profile gallery once for the fresh chat created by the launcher", async () => {
    const fresh = fixture({ route: "session", sessionID: "ses_fresh", freshChatID: "ses_fresh" })
    fresh.render(); fresh.render(); await fresh.flush()
    expect(fresh.dialogs).toHaveLength(1)
    expect(fresh.calls.map(call => call.method)).toEqual(["snapshot"])
    fresh.stop()
  })

  it("skips a session that differs from the launcher marker and honors opt-out", async () => {
    const resumed = fixture({ route: "session", sessionID: "ses_saved", freshChatID: "ses_fresh" })
    const disabled = fixture({ route: "session", sessionID: "ses_fresh", freshChatID: "ses_fresh", enabled: false })
    resumed.render(); disabled.render(); await resumed.flush()
    expect(resumed.calls).toHaveLength(0)
    expect(disabled.calls.map(call => call.method)).toEqual(["snapshot"])
    expect(disabled.dialogs).toHaveLength(0)
    resumed.stop(); disabled.stop()
  })

  it("activates a different selection with the snapshot revision, but not the current profile", async () => {
    const selected = fixture({ selection: "profile:work" })
    selected.render(); await selected.flush()
    expect(selected.calls.map(call => [call.method, call.input])).toEqual([
      ["snapshot", {}], ["profileActivate", { revision: "rev-1", profileID: "work" }],
    ])
    const current = fixture({ selection: "profile:auto" })
    current.render(); await current.flush()
    expect(current.calls.map(call => call.method)).toEqual(["snapshot"])
    selected.stop(); current.stop()
  })

  it("does not open or report an error after navigating away or disposal", async () => {
    let release = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const f = fixture({ snapshotGate: gate, fail: true })
    f.render(); await f.flush()
    f.setRoute("session"); release(); await f.flush()
    expect(f.dialogs).toHaveLength(0)
    expect(f.fake.toasts).toHaveLength(0)
    f.stop()
    const error = fixture({ fail: true })
    error.render(); await error.flush()
    expect(error.fake.toasts[0]?.message).toBe("offline")
    expect(error.retries).toHaveLength(0)
    error.stop()
  })

  it("recovers a missing RPC during reload and shows the picker once", async () => {
    const f = fixture({ unavailableReads: 2 })
    f.render(); f.render(); await f.flush()
    expect(f.retries).toEqual([250, 500])
    expect(f.calls.map(call => call.method)).toEqual(["snapshot", "snapshot", "snapshot"])
    expect(f.dialogs).toHaveLength(1)
    expect(f.fake.toasts).toHaveLength(0)
    f.stop()
  })

  it("bounds unavailable RPC retries and does not continue after disposal", async () => {
    const unavailable = fixture({ unavailableReads: 100 })
    unavailable.render(); await unavailable.flush()
    expect(unavailable.retries).toHaveLength(5)
    expect(unavailable.calls).toHaveLength(6)
    expect(unavailable.fake.toasts).toHaveLength(1)
    unavailable.stop()

    let release = () => {}
    const wait = new Promise<void>(resolve => { release = resolve })
    const disposed = fixture({ unavailableReads: 1, wait: () => wait })
    disposed.render(); await disposed.flush()
    disposed.stop(); release(); await disposed.flush()
    expect(disposed.calls).toHaveLength(1)
    expect(disposed.dialogs).toHaveLength(0)
    expect(disposed.fake.toasts).toHaveLength(0)
  })
})

it("creates the Jev preset from startup and waits for explicit activation", async () => {
  const f = fixture({ selection: "action:create-jev", name: "Team" })
  f.render(); await f.flush()
  expect(f.calls.map(call => [call.method, call.input])).toEqual([
    ["snapshot", {}], ["profileCreate", { revision: "rev-1", profileID: "team", label: "Team", preset: "jev" }], ["snapshot", {}],
  ])
  f.stop()
})

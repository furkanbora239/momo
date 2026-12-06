import { routingStatus } from "../../native-runtime/routing-profile-rpc"
import { createFromGallery } from "./routing-profile-create"
import { addJevProfile, addProfile, manageProfiles, pickProfileGallery, usableProfileIDs } from "./routing-profile-gallery"
import type { V2TuiContext } from "./types"

const retryDelays = [250, 500, 1000, 2000, 4000]
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/** The app slot mounts after the TUI has established its initial route. */
export function registerRoutingProfileStartup(
  ctx: V2TuiContext,
  wait = pause,
  freshChatID = process.env.MOMO_NATIVE_FRESH_CHAT_ID,
): () => void {
  const directory = ctx.location?.directory
  if (!directory) return () => undefined
  const [state, update] = ctx.storage.memory("routing-profile-startup", { initial: { attempted: false } })
  let disposed = false
  const onStartupRoute = () => {
    if (disposed) return false
    const route = ctx.ui.router.current()
    return freshChatID
      ? route.type === "session" && route.sessionID === freshChatID
      : route.type === "home"
  }
  const rpc = async (method: string, input: Record<string, string> = {}) =>
    (await ctx.client.rpc.call({ rpcID: "momo.routing", method, location: { directory }, input })).output

  async function readStartupStatus() {
    for (const ms of [...retryDelays, undefined]) {
      if (!onStartupRoute()) return
      try {
        return routingStatus.parse(await rpc("snapshot"))
      } catch (error) {
        // A fresh TUI can see the plugin before the shared server finishes
        // reloading its RPCs. Retry only the read, not profile activation.
        if (ms === undefined || !error || typeof error !== "object"
          || !("type" in error) || error.type !== "rpc.unavailable") throw error
        if (!onStartupRoute()) return
        await wait(ms)
      }
    }
  }

  async function start() {
    if (state.attempted || disposed) return
    update(draft => { draft.attempted = true })
    if (!onStartupRoute()) return
    try {
      let status = await readStartupStatus()
      if (!onStartupRoute() || !status?.showOnStartup) return
      let highlighted = status.active
      while (onStartupRoute()) {
        const selected = await pickProfileGallery(ctx, status, highlighted, onStartupRoute)
        if (!onStartupRoute() || !selected) return
        if (selected === manageProfiles) {
          ctx.keymap.dispatch("omo.native.profile-manage")
          return
        }
        if (selected === addProfile || selected === addJevProfile) {
          highlighted = await createFromGallery(ctx, status, input => rpc("profileCreate", input), selected, onStartupRoute) ?? highlighted
          const updated = await readStartupStatus()
          if (!updated) return
          status = updated
          continue
        }
        const id = selected.slice("profile:".length)
        if (id !== status.active && usableProfileIDs(status).includes(id)) {
          await rpc("profileActivate", { revision: status.revision, profileID: id })
        }
        return
      }
    } catch (error) {
      if (onStartupRoute()) ctx.ui.toast.show({
        title: "Routing profile unavailable",
        message: error instanceof Error ? error.message : String(error),
        variant: "error",
      })
    }
  }

  const unregister = ctx.ui.slot({
    append: "app",
    render: () => {
      // Defer until the host finishes mounting its route and dialog providers.
      queueMicrotask(() => { void start() })
      return null
    },
  })
  return () => { disposed = true; unregister() }
}

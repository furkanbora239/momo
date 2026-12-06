import type { RoutingStatus } from "../../native-runtime/routing-profile-rpc"
import { createBoxNode, createTextNode } from "../../features/tui-card"
import { loadSolidRuntime } from "./solid-loader"
import type { V2TuiContext } from "./types"

const titles: Readonly<Record<string, string>> = { auto: "Automatic", chatgpt: "ChatGPT", go: "OpenCode Go" }
const accents = ["#167B78", "#435ED4", "#9343A7", "#A45122", "#247743", "#A33E58"]
const faces = [["●   ●", "╰───╯"], ["▀   ▀", " ╰─╯ "], ["◕   ◕", "  ▄  "], ["─   ●", " ╰─╯ "], ["▪   ▪", "╰───╯"], ["╹   ╹", " ╰─╯ "]]
const tileWidth = 16
const maxTiles = 5
export const addJevProfile = "action:create-jev"
export const addProfile = "action:create"
export const manageProfiles = "action:manage"
const surface = "#14151B"
const foreground = "#F6F6FA"
const muted = "#A6A8B7"
const focus = "#FF4D62"

export function profileLabel(status: RoutingStatus, id: string): string {
  return status.labels[id] ?? titles[id] ?? id
}

export function savedProfileIDs(status: RoutingStatus): string[] {
  return ["auto", ...Object.keys(status.profiles).filter(id => id !== "auto")]
}

// Older servers may still return retired decisions. Keep these profiles editable,
// but never offer them as activation or copy targets.
export function usableProfileIDs(status: RoutingStatus): string[] {
  return savedProfileIDs(status).filter(id => (status.profiles[id] ?? status.legacy).decision.kind !== "openai-decisions")
}

export function profileTiles(status: RoutingStatus) {
  return [
    ...usableProfileIDs(status).map(id => {
      const index = Array.from(id).reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) >>> 0, 0) % accents.length
      return {
        value: `profile:${id}`, title: profileLabel(status, id), active: id === status.active,
        face: faces[index]!, accent: accents[index]!,
      }
    }),
    ...(status.jev.free === true ? [{ value: addJevProfile, title: "Add Free Jev", active: false, face: ["  J  "], accent: accents[0]! }] : []),
    { value: addProfile, title: "Add profile", active: false, face: ["  █  ", "█████", "  █  "], accent: "#262832" },
  ]
}

export function galleryPage(width: number, count: number, selected: number) {
  const size = Math.max(1, Math.min(maxTiles, count, Math.floor((width * 0.86 - 8) / (tileWidth + 1))))
  const start = Math.floor(selected / size) * size
  return { size, start, page: start / size + 1, pages: Math.ceil(count / size) }
}

export async function pickProfileGallery(
  ctx: V2TuiContext, status: RoutingStatus, highlighted = status.active, canShow = () => true,
): Promise<string | undefined> {
  const tiles = profileTiles(status)
  const current = `profile:${highlighted}`
  let selected = Math.max(0, tiles.findIndex(tile => tile.value === current))
  const fallback = () => ctx.ui.dialog.select({
    title: "Who's using Momo?", current,
    options: [...tiles.map(tile => ({
      value: tile.value, title: tile.value === addProfile ? "+ Add profile" : tile.title,
      description: tile.active ? "Active" : undefined,
    })), { value: manageProfiles, title: "Manage profiles" }],
  })

  const solid = typeof ctx.ui.dialog.show === "function" && ctx.renderer?.height >= 22
    && ctx.renderer.width >= 32 && typeof ctx.keymap?.layer === "function" ? await loadSolidRuntime() : null
  if (!canShow()) return
  if (!solid) return fallback()

  return new Promise<string | undefined>((resolve, reject) => {
    let closed = false
    let mountAbort = () => {}
    let result: string | undefined
    const onClose = () => {
      if (closed) return
      closed = true
      mountAbort()
      resolve(result)
    }
    const choose = (value: string) => {
      if (closed) return
      result = value
      ctx.ui.dialog.clear()
    }
    const tileChoice = (index: number) => {
      const tile = tiles[index]
      if (tile) choose(tile.value)
    }
    try {
      ctx.ui.dialog.show(() => {
        try {
          const text = (value: string, fg = foreground) => createTextNode(solid, value, { fg, truncate: true })
          const heading = text("Who's using Momo?")
          const progress = text("", muted)
          const cards = Array.from({ length: maxTiles }, (_, slot) => {
            const artLines = [text(""), text(""), text("")]
            const title = text("")
            const badge = text("", muted)
            const art = createBoxNode(solid, {
              width: "100%", height: 4, flexDirection: "column", alignItems: "center", justifyContent: "center",
            }, artLines)
            const card = createBoxNode(solid, {
              width: tileWidth, height: 8, border: true, borderStyle: "rounded", flexShrink: 0,
              flexDirection: "column", alignItems: "center",
              onMouseUp: () => tileChoice(galleryPage(ctx.renderer.width, tiles.length, selected).start + slot),
            }, [art, title, badge])
            return { card, art, artLines, title, badge }
          })
          const buttons = createBoxNode(solid, {
            border: true, borderStyle: "rounded", borderColor: muted, paddingX: 2, onMouseUp: () => choose(manageProfiles),
          }, [text("Manage profiles")])
          const body = createBoxNode(solid, {
            flexDirection: "column", alignItems: "center", gap: 1, paddingX: 1, paddingY: 1, backgroundColor: surface,
          }, [
            text("M O M O  /  P R O F I L E S", focus), heading,
            createBoxNode(solid, { flexDirection: "row", gap: 1, justifyContent: "center" }, cards.map(({ card }) => card)),
            progress, buttons, text("Arrows Move   Enter Select   M Manage   Esc Close", muted),
          ])
          const draw = () => {
            const page = galleryPage(ctx.renderer.width, tiles.length, selected)
            for (const [slot, { card, art, artLines, title, badge }] of cards.entries()) {
              const index = page.start + slot
              const tile = slot < page.size ? tiles[index] : undefined
              solid.setProp(card, "visible", Boolean(tile))
              solid.setProp(card, "display", tile ? "flex" : "none")
              if (!tile) continue
              solid.setProp(card, "borderColor", index === selected ? focus : "#535562")
              solid.setProp(art, "backgroundColor", tile.accent)
              for (const [lineNumber, line] of artLines.entries()) {
                const content = tile.face[lineNumber]
                solid.setProp(line, "content", content ?? "")
                solid.setProp(line, "visible", content !== undefined)
                solid.setProp(line, "display", content !== undefined ? "flex" : "none")
              }
              solid.setProp(title, "content", tile.title)
              solid.setProp(badge, "content", tile.active ? "ACTIVE" : "")
            }
            solid.setProp(progress, "content", page.pages > 1 ? `${page.page} / ${page.pages}   ·   PgUp / PgDn` : "Choose a profile to continue")
            ctx.renderer.requestRender()
          }
          const move = (index: number) => { selected = Math.max(0, Math.min(index, tiles.length - 1)); draw() }
          const scroll = (direction: number) => {
            const { size } = galleryPage(ctx.renderer.width, tiles.length, selected)
            move(selected + size * direction)
          }
          ctx.keymap.layer(() => ({
            mode: "global", priority: 1000, commands: [
              { bind: "left", run: () => move(selected - 1) }, { bind: "right", run: () => move(selected + 1) },
              { bind: "home", run: () => move(0) }, { bind: "end", run: () => move(tiles.length - 1) },
              { bind: "pageup", run: () => scroll(-1) }, { bind: "pagedown", run: () => scroll(1) },
              { bind: "return", run: () => tileChoice(selected) }, { bind: "m", run: () => choose(manageProfiles) },
              { bind: "escape", run: () => ctx.ui.dialog.clear() },
            ],
          }))
          draw()
          ctx.renderer.on("resize", draw)
          mountAbort = () => ctx.renderer.off("resize", draw)
          return body
        } catch (error) {
          queueMicrotask(() => { reject(error); if (!closed) ctx.ui.dialog.clear() })
          return null
        }
      }, onClose)
      ctx.ui.dialog.set({ size: "xlarge", centered: true })
    } catch (error) {
      reject(error)
    }
  }).catch(() => canShow() ? fallback() : undefined)
}

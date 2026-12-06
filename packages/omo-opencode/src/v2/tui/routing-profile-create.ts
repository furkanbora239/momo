import type { RoutingStatus } from "../../native-runtime/routing-profile-rpc"
import { addJevProfile, addProfile, profileLabel, usableProfileIDs } from "./routing-profile-gallery"
import type { V2TuiContext } from "./types"

type CreateInput = { revision: string; profileID: string; label: string; copyFrom?: string; preset?: "jev" }

export function profileSlug(label: string, status: RoutingStatus): string {
  const base = label.normalize("NFKD").replace(/\p{Mark}/gu, "").replace(/ı/g, "i")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 55).replace(/-$/, "") || "profile"
  let id = base
  let suffix = 2
  while (["auto", "chatgpt", "go", "constructor", "prototype"].includes(id) || id in status.profiles || id in status.labels) {
    id = `${base}-${suffix++}`
  }
  return id
}

export async function createFromGallery(
  ctx: V2TuiContext, status: RoutingStatus, create: (input: CreateInput) => Promise<unknown>, action = addProfile, canShow = () => true,
): Promise<string | undefined> {
  const jev = action === addJevProfile
  if (jev && status.jev.free !== true) return
  const name = await ctx.ui.dialog.prompt({ title: jev ? "Create Free Jev profile" : "Add profile", description: jev ? "No API key needed. Configure a worker pool to enable delegation. Advisors and research start off." : "Give your project profile a name.", placeholder: "e.g. Research" })
  if (!canShow() || !name?.trim()) return
  const label = name.trim()
  const canCopy = usableProfileIDs(status).includes(status.active)
  const source = jev ? "jev" : await ctx.ui.dialog.select({
    title: "Start this profile with…", current: canCopy ? "copy" : "blank",
    options: [
      ...(canCopy ? [{ value: "copy", title: `Copy ${profileLabel(status, status.active)}`, description: "Keep the active profile’s routing settings" }] : []),
      { value: "blank", title: "Start blank", description: "Delegation stays paused until configured" },
    ],
  })
  if (!canShow() || !source) return
  const profileID = profileSlug(label, status)
  await create({ revision: status.revision, profileID, label, ...(source === "jev" ? { preset: "jev" as const } : source === "copy" ? { copyFrom: status.active } : {}) })
  return profileID
}

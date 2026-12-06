// MODIFIED: momo dedicates this key-only integration to official OpenAI Decisions.
import type { Plugin } from "@opencode/plugin"
import type { ConnectionCredentialInfo } from "@opencode/client"
import { NativeJevAdmissionError } from "@oh-my-opencode/decision-core"
import { decisionsCredentialID } from "./routing-profile"

export const decisionsIntegrationID = "momo-openai-decisions"
type Context = Pick<Plugin.Context, "integration">

export function registerDecisionsIntegration(ctx: Context) {
  return ctx.integration.transform(editor => {
    editor.method.update({ integrationID: decisionsIntegrationID, method: { type: "key", label: "Official OpenAI API key" } })
    editor.update(decisionsIntegrationID, value => { value.name = "OpenAI Decisions (momo)" })
  })
}

type AccountSource = "native" | "saved-openai"
async function connections(ctx: Context, source: AccountSource) {
  const integrationID = source === "saved-openai" ? "openai" : decisionsIntegrationID
  try {
    const { data } = await ctx.integration.get({ integrationID })
    if (data.id === integrationID) return data.connections.filter((c): c is ConnectionCredentialInfo =>
      c.type === "credential" && c.method === "key" && c.status === undefined && decisionsCredentialID.safeParse(c.id).success)
  } catch {
    // Native error details do not belong in the routing ledger or UI.
  }
  throw new NativeJevAdmissionError("OpenAI Decisions integration unavailable")
}

function accountLabel(value: string) {
  const clean = value.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/gu, " ").trim()
  return clean && !/sk-[\w-]+|bearer\s/i.test(clean) ? clean.slice(0, 48) : "OpenAI Decisions account"
}

export async function decisionsAccounts(ctx: Context) {
  return (await connections(ctx, "native")).map(c => ({ id: c.id, label: accountLabel(c.label) }))
}

export async function boundDecisionsConnection(ctx: Context, id: string | undefined, source: AccountSource) {
  if (!decisionsCredentialID.safeParse(id).success) throw new NativeJevAdmissionError("Select an OpenAI Decisions key account")
  const account = (await connections(ctx, source)).find(c => c.id === id)
  if (!account) throw new NativeJevAdmissionError("Selected OpenAI Decisions key account is unavailable")
  return account
}

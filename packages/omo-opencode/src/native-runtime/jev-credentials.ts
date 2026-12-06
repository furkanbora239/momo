import type { Plugin } from "@opencode/plugin"
import type { ManagerConfig } from "../config/schema/decision-engine"
import { NativeJevAdmissionError } from "@oh-my-opencode/decision-core"
import { boundDecisionsConnection } from "./decisions-integration"
import { isAccountSource, type DecisionsPolicy } from "./routing-profile"
import { isOfficialFreeJev } from "./free-jev"

export async function nativeJevApiKey(ctx: Pick<Plugin.Context, "provider" | "integration">, config: ManagerConfig["jev"]): Promise<string | undefined> {
  if (config.authentication === "none") {
    if (!isOfficialFreeJev(config)) throw new Error("Anonymous Jev access requires the official free binding")
    return undefined
  }
  const provider = (await ctx.provider.list()).data.find(item => item.id === config.provider_id)
  if (!provider) throw new Error(`OpenCode provider ${config.provider_id} is not registered`)
  if (!provider.integrationID) {
    const key = provider.settings?.apiKey
    if (typeof key === "string" && key.length > 0) return key
    throw new Error(`OpenCode provider ${config.provider_id} has no native integration connection or configured API key`)
  }
  const connection = await ctx.integration.connection.active(provider.integrationID)
  if (!connection) throw new Error(`OpenCode provider ${config.provider_id} is not connected`)
  const credential = await ctx.integration.connection.resolve(connection)
  if (!credential) throw new Error(`OpenCode provider ${config.provider_id} has no active credential`)
  return credential.type === "key" ? credential.key : credential.access
}

type Context = Pick<Plugin.Context, "provider" | "integration">
type Environment = Record<string, string | undefined>

async function officialProvider(ctx: Context, policy?: DecisionsPolicy) {
  const provider = (await ctx.provider.list()).data.find(item => item.id === "openai")
  const baseURL = provider?.settings?.baseURL
  if (!provider || (policy?.source === "saved-openai" && provider.integrationID !== "openai")
    || (baseURL !== undefined && baseURL.replace(/\/+$/, "") !== "https://api.openai.com/v1")) {
    throw new NativeJevAdmissionError("OpenAI Decisions requires the official OpenAI provider endpoint")
  }
  return provider
}

function legacyEnvironment(env: Environment) {
  const dedicated = env.MOMO_OPENAI_API_KEY
  if (dedicated !== undefined) {
    if (!dedicated.trim()) throw new NativeJevAdmissionError("MOMO_OPENAI_API_KEY is explicitly configured but blank; OpenAI Decisions is disabled")
    return dedicated.trim()
  }
}

export async function assertDecisionsAvailable(ctx: Context, policy?: DecisionsPolicy, env: Environment = process.env) {
  const provider = await officialProvider(ctx, policy)
  if (policy && isAccountSource(policy.source)) {
    await boundDecisionsConnection(ctx, policy.credentialID, policy.source)
    return
  }
  if (legacyEnvironment(env)) return
  const connection = provider.integrationID && await ctx.integration.connection.active(provider.integrationID)
  if (connection && !connection.status && (connection.type === "env" || connection.method === "key")) return
  throw new NativeJevAdmissionError("OpenAI Decisions requires an active OpenAI API-key account, not ChatGPT OAuth")
}

export async function nativeOpenAIDecisionsKey(ctx: Context, env: Environment = process.env, policy?: DecisionsPolicy): Promise<string> {
  const provider = await officialProvider(ctx, policy)
  if (policy && isAccountSource(policy.source)) {
    const connection = await boundDecisionsConnection(ctx, policy.credentialID, policy.source)
    const credential = await ctx.integration.connection.resolve(connection).catch(() => undefined)
    if (credential?.type === "key" && credential.key.trim()) return credential.key
    throw new NativeJevAdmissionError("Selected OpenAI Decisions key account is unavailable")
  }
  const dedicated = legacyEnvironment(env)
  if (dedicated) return dedicated
  const connection = provider.integrationID && await ctx.integration.connection.active(provider.integrationID)
  const credential = connection ? await ctx.integration.connection.resolve(connection) : undefined
  if (credential?.type === "key" && credential.key.trim()) return credential.key
  throw new NativeJevAdmissionError("OpenAI Decisions requires an active OpenAI API-key account, not ChatGPT OAuth")
}

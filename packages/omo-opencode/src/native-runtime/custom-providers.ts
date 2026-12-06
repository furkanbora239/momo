// MODIFIED: momo fork. Keyless text-chat registrations, never model tools.
import { createHash, randomUUID } from "node:crypto"
import { resolve } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { Model } from "@opencode/schema/model"
import type { Provider } from "@opencode/schema/provider"
import { customProvider, customProviderRpc, sanitizeCustomProvider, type CustomProvider } from "./custom-provider-contract"

export function customProviderDefinition(row: CustomProvider): { info: Provider.Info; models: (Model.Info & { type: "chat" })[] } {
  const id = row.providerID as Provider.ID
  return {
    info: { id, name: row.name, activation: "enabled", package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: row.baseURL } } as const,
    models: row.models.map(model => ({
      id: model.id as Model.ID, modelID: model.id as Model.ID, providerID: id, name: model.id, type: "chat",
      capabilities: { tools: model.tools, input: ["text"], output: ["text"] }, variants: [],
      cost: [], time: { released: 0 }, limit: { context: model.context, output: model.output }, enabled: true, status: "active" as const,
    })),
  }
}

export async function registerCustomProviders(ctx: Plugin.Context) {
  // Do not rely on host storage implicitly isolating locations. Non-repository
  // locations can share the native "global" project and even its root directory.
  const scope = createHash("sha256").update(resolve(ctx.location.directory)).digest("hex")
  const prefix = `custom-provider.v1.${scope}.`
  const rows = new Map<string, CustomProvider>()
  let after: string | undefined
  do {
    const page = await ctx.storage.scan({ prefix, after, limit: 64 })
    for (const { key, value } of page.entries) {
      const { providerID, ...input } = customProvider.parse(value)
      if (key !== prefix + providerID) throw new Error("Invalid stored provider identity")
      rows.set(providerID, { ...sanitizeCustomProvider(input), providerID })
    }
    after = page.next
  } while (after)

  const transform = await ctx.provider.transform(editor => {
    for (const row of rows.values()) {
      if (!editor.get(row.providerID)) editor.add(customProviderDefinition(row))
    }
  })
  try {
    if (rows.size) await ctx.provider.reload()
    const rpc = await ctx.rpc.register(customProviderRpc, {
      list: async () => ({ providers: [...rows.values()] }),
      create: async input => {
        const metadata = sanitizeCustomProvider(input)
        const providerID = `momo-custom-${randomUUID().replaceAll("-", "")}`
        if (rows.has(providerID) || (await ctx.provider.list()).data.some(row => row.id === providerID)
          || (await ctx.integration.list()).data.some(row => row.id === providerID)) throw new Error("Provider identity conflict")
        if (rows.size >= 64) throw new Error("Custom provider limit reached")
        const row = { providerID, ...metadata }
        rows.set(providerID, row)
        try {
          await ctx.storage.set(prefix + providerID, row)
          await ctx.provider.reload()
        } catch (error) {
          rows.delete(providerID)
          await ctx.storage.remove(prefix + providerID)
          await ctx.provider.reload()
          throw error
        }
        return row
      },
    })
    return async () => { await rpc.dispose(); await transform.dispose() }
  } catch (error) {
    await transform.dispose()
    throw error
  }
}

import { customProvider, customProviderRpc, sanitizeCustomProvider } from "../../native-runtime/custom-provider-contract"
import type { V2TuiContext } from "./types"

export async function openCustomApi(ctx: V2TuiContext) {
  const directory = ctx.location?.directory
  if (!directory) return
  try {
    const name = await ctx.ui.dialog.prompt({ title: "Add OpenAI-compatible API", description: "This chat endpoint must work without authentication. Do not enter credentials.", placeholder: "Integration name" })
    if (!name?.trim()) return
    const baseURL = await ctx.ui.dialog.prompt({ title: "API base URL", description: "HTTPS required except for loopback. No credentials, query, or fragment.", placeholder: "https://api.example.com/v1" })
    if (!baseURL?.trim()) return
    // Validate the URL before proceeding, using the same rules as the server.
    try {
      sanitizeCustomProvider({ name: "check", baseURL: baseURL.trim(), models: [{ id: "check", tools: false, context: 1, output: 1 }] })
    } catch {
      ctx.ui.toast.show({ title: "Invalid API URL", message: "Use HTTPS or loopback HTTP, without credentials, query, or fragment.", variant: "error" })
      return
    }
    const ids = await ctx.ui.dialog.prompt({ title: "Model IDs", description: "Enter explicit model IDs separated by commas.", placeholder: "model-one, model-two" })
    if (!ids?.trim()) return
    const models = [...new Set(ids.split(",").map(id => id.trim()).filter(Boolean))]
    if (!models.length) return
    const tools = await ctx.ui.dialog.select({
      title: "Tool capability", options: [
        { value: "no", title: "Not declared", description: "Models remain available for normal model selection, not worker routing." },
        { value: "yes", title: "Declare tool support", description: "Only choose this if every listed model supports tools." },
      ],
    })
    if (!tools) return
    const contextText = await ctx.ui.dialog.prompt({ title: "Context tokens", description: "Enter a common context limit for all listed models. Verify it with your provider; 32768 is only a suggestion.", placeholder: "32768" })
    if (contextText === undefined) return
    const outputText = await ctx.ui.dialog.prompt({ title: "Output tokens", description: "Enter a common output limit, no greater than context. Verify it with your provider; 4096 is only a suggestion.", placeholder: "4096" })
    if (outputText === undefined) return
    const context = /^\d+$/.test(contextText.trim()) ? Number(contextText.trim()) : NaN
    const output = /^\d+$/.test(outputText.trim()) ? Number(outputText.trim()) : NaN
    let input: ReturnType<typeof sanitizeCustomProvider>
    try {
      input = sanitizeCustomProvider({ name: name.trim(), baseURL: baseURL.trim(), models: models.map(id => ({ id, tools: tools === "yes", context, output })) })
    } catch {
      ctx.ui.toast.show({ title: "Invalid provider settings", message: "Check the name, model IDs and token limits; output must not exceed context.", variant: "error" })
      return
    }
    if (!await ctx.ui.dialog.confirm({ title: "Register custom API?", message: "This endpoint uses no authentication. The name, URL, model IDs, tool capability and token limits will be sent.", label: { confirm: "Register" } })) return
    const response = await ctx.client.rpc.call({ rpcID: customProviderRpc.id, method: "create", location: { directory }, input })
    const result = customProvider.safeParse(response?.output)
    if (!result.success) throw new Error("Invalid provider response")
    ctx.ui.toast.show({ title: "Custom API registered", message: `${result.data.name} (${result.data.providerID}). Select a model with /models.`, variant: "success" })
  } catch {
    ctx.ui.toast.show({ title: "Custom API unavailable", message: "Registration failed or returned an invalid response. Check the settings and try again.", variant: "error" })
  }
}

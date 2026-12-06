// MODIFIED: momo fork. Only public endpoint metadata crosses this contract.
import { z } from "zod"

const segment = "[A-Za-z0-9][A-Za-z0-9_.:-]*"
const model = z.strictObject({
  id: z.string().max(160).regex(new RegExp(`^${segment}(/${segment})*$`)),
  tools: z.boolean(), context: z.number().int().min(1).max(100_000_000),
  output: z.number().int().min(1).max(100_000_000),
})
export const customProviderInput = z.strictObject({
  name: z.string().min(1).max(80).regex(/^[A-Za-z0-9][A-Za-z0-9 ._()-]*$/),
  baseURL: z.string().min(1).max(1024),
  models: z.array(model).min(1).max(64),
})
export const customProvider = customProviderInput.extend({
  providerID: z.string().regex(/^momo-custom-[a-f0-9]{32}$/),
})
export type CustomProvider = z.infer<typeof customProvider>
export const customProviderRpc = {
  id: "momo.customProviders",
  methods: {
    create: { input: customProviderInput, output: customProvider },
    list: { input: z.strictObject({}), output: z.strictObject({ providers: z.array(customProvider) }) },
  }, events: {},
} as const

export function sanitizeCustomProvider(input: unknown) {
  const parsed = customProviderInput.safeParse(input)
  if (!parsed.success) throw new Error("Invalid custom provider metadata")
  const { name, baseURL, models } = parsed.data
  // Reject URL credentials (including empty userinfo), URL templates, escapes,
  // ambiguous authority syntax and control characters before URL normalization.
  if (!/^https?:\/\/[a-zA-Z0-9.:[\]-]+(?:\/[A-Za-z0-9/._~-]*)?$/.test(baseURL)
    || /[\s\x00-\x1f\x7f]/.test(baseURL)) throw new Error("Invalid custom provider URL")
  const url = URL.canParse(baseURL) ? new URL(baseURL) : undefined
  if (!url || (url.protocol !== "https:" && !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))) {
    throw new Error("HTTPS required except for loopback")
  }
  if (new Set(models.map(row => row.id)).size !== models.length || models.some(row => row.output > row.context)) {
    throw new Error("Duplicate model ID or invalid token limits")
  }
  return { name: name.trim(), baseURL: url.href.replace(/\/+$/, ""), models }
}

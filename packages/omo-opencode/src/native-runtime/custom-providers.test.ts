import { describe, expect, test } from "bun:test"
import { customProvider, sanitizeCustomProvider } from "./custom-provider-contract"
import { customProviderDefinition } from "./custom-providers"

const model = { id: "org/chat:latest", tools: false, context: 4096, output: 256 }
const input = { name: "Local chat", baseURL: "http://127.0.0.1:8080/v1/", models: [model] }

describe("keyless custom text chat", () => {
  test("only accepts explicit public metadata", () => {
    for (const extra of [{ providerID: "openai" }, { integrationID: "openai" }, { apiKey: "fixture" },
      { headers: {} }, { settings: {} }, { auth: "key" }, { model: "openai/gpt" }]) {
      expect(() => sanitizeCustomProvider({ ...input, ...extra })).toThrow()
    }
    expect(customProvider.safeParse({ ...input, providerID: "openai" }).success).toBe(false)
    for (const models of [[], [model, model], [{ id: "guess" }], [{ ...model, output: 4097 }],
      [{ ...model, id: "chat#variant" }], [{ ...model, settings: { apiKey: "fixture" } }]]) {
      expect(() => sanitizeCustomProvider({ ...input, models })).toThrow()
    }
  })
  test("does not accept ambiguous or credential-bearing endpoint URLs", () => {
    for (const baseURL of ["https://x:y@host", "https://@host", "https://host?", "https://host#",
      "http://example.com", "ftp://localhost", "https://host\\@other", "https://host/%23",
      "https://host/{env:TOKEN}", "https://host\n/v1", "https://host/\t", "https://"]) {
      expect(() => sanitizeCustomProvider({ ...input, baseURL })).toThrow()
    }
    for (const baseURL of ["https://example.com/v1", "http://[::1]/v1"]) {
      expect(sanitizeCustomProvider({ ...input, baseURL }).baseURL).toBe(baseURL)
    }
  })
  test("keeps native routing facts explicit and prices unknown", () => {
    const providerID = "momo-custom-" + "1".repeat(32)
    for (const tools of [true, false]) {
      const row = sanitizeCustomProvider({ ...input, models: [{ ...model, tools }] })
      const definition = customProviderDefinition({ ...row, providerID })
      expect(definition.info).toEqual({ id: providerID, name: input.name, activation: "enabled",
        package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: input.baseURL.slice(0, -1) } })
      expect(definition.models[0]).toMatchObject({ providerID, type: "chat", id: model.id, modelID: model.id, cost: [],
        capabilities: { tools, input: ["text"], output: ["text"] }, limit: { context: 4096, output: 256 } })
    }
  })
})

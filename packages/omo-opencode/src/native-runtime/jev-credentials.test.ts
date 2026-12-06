import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import { ManagerConfigSchema } from "../config/schema/decision-engine"
import { nativeJevApiKey, nativeOpenAIDecisionsKey } from "./jev-credentials"

test("free Jev defaults skip expired credentials without any credential resolution", async () => {
  let reads = 0
  const context = { provider: { list: async () => { reads++; throw new Error("expired auth must not be read") } } } as unknown as Plugin.Context
  const config = ManagerConfigSchema.parse({}).jev
  expect(config.model).toBe("jev-1.13-free")
  expect(config.provider_id).toBe("opencode")
  expect(await nativeJevApiKey(context, config)).toBeUndefined()
  expect(reads).toBe(0)
})

test("an explicitly configured paid model retains credential authentication defaults", () => {
  const config = ManagerConfigSchema.parse({ jev: { model: "jev-1.13" } }).jev
  expect(config.authentication).toBe("provider")
  expect(config.provider_id).toBe("opencode-go")
})

test("anonymous mode refuses paid models and custom endpoints", () => {
  expect(ManagerConfigSchema.safeParse({ jev: { model: "jev-1.13", authentication: "none" } }).success).toBe(false)
  expect(ManagerConfigSchema.safeParse({ jev: { model: "jev-1.13-free", base_url: "https://example.com/v1" } }).success).toBe(false)
})

test("partial existing paid bindings preserve provider authentication", () => {
  for (const partial of [{ base_url: "http://127.0.0.1:1234/v1" }, { provider_id: "opencode-go" }]) {
    const config = ManagerConfigSchema.parse({ jev: partial }).jev
    expect(config.model).toBe("jev-1.13")
    expect(config.provider_id).toBe("opencode-go")
    expect(config.authentication).toBe("provider")
  }
})

test("OpenAI Decisions resolves the active API key and rejects OAuth or a proxy", async () => {
  let calls = 0
  let baseURL = "https://api.openai.com/v1/"
  let credential: unknown = { type: "key", key: "fixture-key" }
  const context = {
    provider: { list: async () => ({ data: [{ id: "openai", integrationID: "openai", settings: { baseURL } }] }) },
    integration: { connection: {
      active: async () => ({ id: "current" }),
      resolve: async () => { calls++; return credential },
    } },
  } as unknown as Plugin.Context
  expect(await nativeOpenAIDecisionsKey(context, {})).toBe("fixture-key")
  credential = { type: "oauth", access: "fixture-oauth" }
  await expect(nativeOpenAIDecisionsKey(context, {})).rejects.toThrow("not ChatGPT OAuth")
  baseURL = "https://proxy.example/v1"
  await expect(nativeOpenAIDecisionsKey(context, {})).rejects.toThrow("official OpenAI provider endpoint")
  expect(calls).toBe(2)
})

test("dedicated Decisions key is preferred without mutating or resolving active OAuth", async () => {
  let activeCalls = 0
  let resolveCalls = 0
  const context = {
    provider: { list: async () => ({ data: [{ id: "openai", integrationID: "openai", settings: { baseURL: "https://api.openai.com/v1" } }] }) },
    integration: { connection: {
      active: async () => { activeCalls++; return { id: "oauth-account" } },
      resolve: async () => { resolveCalls++; return { type: "oauth", access: "must-not-leak" } },
    } },
  } as unknown as Plugin.Context
  expect(await nativeOpenAIDecisionsKey(context, { MOMO_OPENAI_API_KEY: "  dedicated-fixture  " })).toBe("dedicated-fixture")
  expect(activeCalls).toBe(0)
  expect(resolveCalls).toBe(0)
  await expect(nativeOpenAIDecisionsKey(context, {})).rejects.toThrow("not ChatGPT OAuth")
  expect(activeCalls).toBe(1)
  expect(resolveCalls).toBe(1)
  await expect(nativeOpenAIDecisionsKey(context, { MOMO_OPENAI_API_KEY: "  " }))
    .rejects.toThrow("explicitly configured but blank")
  expect(activeCalls).toBe(1)
})

test("dedicated Decisions key cannot enable custom provider egress", async () => {
  const context = {
    provider: { list: async () => ({ data: [{ id: "openai", settings: { baseURL: "https://proxy.example/v1" } }] }) },
  } as unknown as Plugin.Context
  await expect(nativeOpenAIDecisionsKey(context, { MOMO_OPENAI_API_KEY: "fixture-secret" }))
    .rejects.toThrow("official OpenAI provider endpoint")
})

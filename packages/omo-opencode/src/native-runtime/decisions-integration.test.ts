import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import type { ConnectionInfo } from "@opencode/client"
import { decisionsAccounts, decisionsIntegrationID, registerDecisionsIntegration } from "./decisions-integration"
import { assertDecisionsAvailable, nativeOpenAIDecisionsKey } from "./jev-credentials"
import { decisionsPolicy } from "./routing-profile"

const first = "cred_123456789abcABCDEFGHIJKLMN"
const second = "cred_123456789abc12345678901234"
const selected = { kind: "openai-decisions", source: "native", credentialID: first } as const
const env = { MOMO_OPENAI_API_KEY: "legacy-fixture" }

test("registration creates only the key method before setting the integration name", async () => {
  const calls: unknown[] = []
  const registration = { dispose: async () => {} }
  const transform: Plugin.Context["integration"]["transform"] = async callback => {
    callback({
      method: { update: input => calls.push(input) },
      update: (id: string, fn: (entry: { name: string }) => void) => {
        const entry = { name: "" }; fn(entry); calls.push({ id, ...entry })
      },
    } as Parameters<typeof callback>[0])
    return registration
  }
  expect(await registerDecisionsIntegration({ integration: { transform } } as Plugin.Context)).toBe(registration)
  expect(calls).toEqual([
    { integrationID: decisionsIntegrationID, method: { type: "key", label: "Official OpenAI API key" } },
    { id: decisionsIntegrationID, name: "OpenAI Decisions (momo)" },
  ])
})

test("only usable native key metadata leaves listing; resolution uses that exact object or fails closed", async () => {
  const account = { id: first, type: "credential", method: "key", label: "Work\n\u202eaccount" } as const
  const replacement = { ...account, id: second, label: "sk-fixture" }
  let id = decisionsIntegrationID, reads = 0
  let connections: ConnectionInfo[] = [
    account, replacement, { ...account, id: "invalid" }, { ...replacement, method: "oauth" },
    { type: "env", name: "IGNORED" }, { ...account, status: { status: "needs_auth", message: "Ignored" } },
  ]
  let value: unknown = { type: "key", key: "selected-fixture" }
  const ctx = {
    provider: { list: async () => ({ data: [{ id: "openai", integrationID: "openai" }] }) },
    integration: {
      get: async (input: { integrationID: string }) => {
        expect(input.integrationID).toBe(decisionsIntegrationID); return { data: { id, connections } }
      },
      connection: { resolve: async (info: ConnectionInfo) => { expect(info).toBe(connections[0]); reads++; return value } },
    },
  } as unknown as Plugin.Context
  expect(await decisionsAccounts(ctx)).toEqual([{ id: first, label: "Work account" }, { id: second, label: "OpenAI Decisions account" }])
  await assertDecisionsAvailable(ctx, selected, env)
  expect(reads).toBe(0)
  expect(await nativeOpenAIDecisionsKey(ctx, env, selected)).toBe("selected-fixture")
  value = { type: "oauth", access: "never-accepted" }
  await expect(nativeOpenAIDecisionsKey(ctx, env, selected)).rejects.toThrow("unavailable")
  connections = [replacement]
  await expect(assertDecisionsAvailable(ctx, selected, env)).rejects.toThrow("unavailable")
  await expect(nativeOpenAIDecisionsKey(ctx, env, selected)).rejects.toThrow("unavailable")
  await expect(nativeOpenAIDecisionsKey(ctx, env, { ...selected, credentialID: undefined })).rejects.toThrow("Select")
  expect(reads).toBe(2)
  value = { type: "key", key: "replacement-fixture" }
  expect(await nativeOpenAIDecisionsKey(ctx, env, { ...selected, credentialID: second })).toBe("replacement-fixture")
  id = "unrelated-integration"
  await expect(nativeOpenAIDecisionsKey(ctx, env, { ...selected, credentialID: second })).rejects.toThrow("unavailable")
  expect(reads).toBe(3)
})

test("profile references accept only generated IDs and never smuggle credentials into legacy mode", () => {
  for (const credentialID of ["../invalid", "cred_" + "a".repeat(100), first + "\n", "sk-secret", ""]) {
    expect(decisionsPolicy.safeParse({ ...selected, credentialID }).success).toBe(false)
  }
  for (const source of ["legacy", undefined, "unknown"]) {
    expect(decisionsPolicy.safeParse({ ...selected, source }).success).toBe(false)
  }
})

test("saved-openai resolves only the selected official key, independent of the active OAuth account", async () => {
  const policy = { ...selected, source: "saved-openai" } as const
  const key = { id: first, type: "credential", method: "key", label: "Work" } as const
  const oauth = { ...key, id: second, method: "oauth" } as const
  let connections: ConnectionInfo[] = [oauth, key]
  let integrationID = "openai", owner = "openai", baseURL = "https://api.openai.com/v1"
  const calls: string[] = []
  const ctx = {
    provider: { list: async () => ({ data: [{ id: "openai", integrationID, settings: { baseURL } }] }) },
    integration: {
      get: async (input: { integrationID: string }) => {
        calls.push(input.integrationID)
        return { data: { id: owner, connections } }
      },
      connection: {
        active: async () => { calls.push("active"); return oauth },
        resolve: async (info: ConnectionInfo) => { calls.push("resolve"); expect(info).toBe(key); return { type: "key", key: "fixture" } },
      },
    },
  } as unknown as Plugin.Context
  await assertDecisionsAvailable(ctx, policy, env)
  expect(await nativeOpenAIDecisionsKey(ctx, env, policy)).toBe("fixture")
  expect(calls).toEqual(["openai", "openai", "resolve"])
  for (connections of [[oauth], [{ ...key, method: "oauth" }], [{ ...key, status: { status: "needs_auth", message: "private" } }],
    [{ type: "env", name: "OPENAI_API_KEY" }], [{ ...key, id: second }]]) {
    await expect(nativeOpenAIDecisionsKey(ctx, env, policy)).rejects.toThrow("unavailable")
  }
  connections = [key]
  owner = decisionsIntegrationID
  await expect(nativeOpenAIDecisionsKey(ctx, env, policy)).rejects.toThrow("unavailable")
  owner = "openai"
  integrationID = "custom"
  await expect(nativeOpenAIDecisionsKey(ctx, env, policy)).rejects.toThrow("official")
  integrationID = "openai"
  baseURL = "https://proxy.invalid/v1"
  await expect(assertDecisionsAvailable(ctx, policy, env)).rejects.toThrow("official")
  baseURL = "https://api.openai.com/v1"
  await expect(nativeOpenAIDecisionsKey(ctx, env, { ...policy, credentialID: undefined })).rejects.toThrow("Select")
  expect(calls.filter(call => call !== "openai")).toEqual(["resolve"])
})

import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isModelAllowed } from "../shared/model-pool"
import { createRoutingAssistant } from "./routing-assistant"
import { createRoutingProfileStore, effectiveRoutingPool, type RoutingProfile } from "./routing-profile"

const legacy: RoutingProfile = {
  decision: { kind: "jev" },
  pool: { mode: "all", models: [] },
  advisors: [],
  research: { kind: "inherit" },
}
const worker = { id: "worker", providerID: "openai", type: "chat", available: true, toolCall: true }
const chat = { id: "chat", providerID: "openai", type: "chat", available: true, toolCall: false }
const other = { ...worker, providerID: "opencode-go" }

test("explicit empty pools stay closed while switching projects' saved profiles", () => {
  const root = mkdtempSync(join(tmpdir(), "momo-routing-profile-test-"))
  try {
    const path = join(root, "routing-profiles.json")
    const store = createRoutingProfileStore(path, () => legacy)
    expect(store.current()).toBeUndefined()
    const chatgpt = store.save("", "chatgpt", { ...legacy, pool: { mode: "allowlist", models: [] } })
    const go = store.save(chatgpt.revision, "go", { ...legacy, pool: { mode: "paused", models: [] }, research: { kind: "cheapest" } })
    expect(() => store.save(chatgpt.revision, "auto", legacy)).toThrow("Routing settings changed")
    const reopened = createRoutingProfileStore(path, () => legacy)
    const saved = reopened.read()
    expect(saved).toMatchObject({ active: "go", revision: go.revision })
    expect(reopened.current()?.research.kind).toBe("cheapest")
    expect(saved.profiles.chatgpt?.research.kind).toBe("inherit")
    expect(isModelAllowed(effectiveRoutingPool(saved.profiles.chatgpt!), "openai", "worker")).toBe(false)
    expect(isModelAllowed(effectiveRoutingPool(saved.profiles.go!), "openai", "worker")).toBe(false)
    expect(isModelAllowed(effectiveRoutingPool(legacy), "openai", "worker")).toBe(true)
    writeFileSync(path, "invalid json")
    expect(() => reopened.current()).toThrow("Cannot read project routing profiles")
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
})

test("named profile state supports atomic CRUD, selection, startup preference, and legacy automatic", () => {
  const root = mkdtempSync(join(tmpdir(), "momo-routing-profile-named-"))
  try {
    const path = join(root, "routing-profiles.json")
    const store = createRoutingProfileStore(path, () => legacy)
    const create = store.create("", "my-profile", "Unicode – label", {
      decision: { kind: "manual" }, pool: { mode: "paused", models: [] }, advisors: [], research: { kind: "off" },
    })
    expect(create).toMatchObject({ active: "auto", labels: { "my-profile": "Unicode – label" }, showOnStartup: true })
    expect(store.current()).toBeUndefined()
    const renamed = store.rename(create.revision, "my-profile", "Renamed")
    expect(store.current()).toBeUndefined()
    const selected = store.activate(renamed.revision, "my-profile")
    expect(store.activate(selected.revision, "my-profile").revision).toBe(selected.revision)
    expect(store.current()).toEqual(create.profiles["my-profile"])
    const preference = store.startup(selected.revision, false)
    expect(preference.showOnStartup).toBe(false)
    const automatic = store.activate(preference.revision, "auto")
    expect(store.current()).toEqual(legacy)
    expect(() => store.activate(automatic.revision, "missing-profile")).toThrow("not configured")
    expect(() => store.create(automatic.revision, "constructor", "unsafe", legacy)).toThrow()
    expect(() => store.create(automatic.revision, "x".repeat(65), "unsafe", legacy)).toThrow()
    expect(() => store.create(automatic.revision, "control", "bad\nlabel", legacy)).toThrow()
    expect(() => store.rename(selected.revision, "my-profile", "stale")).toThrow("changed")
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
})

test("startup metadata preserves implicit legacy and persisted profiles reject unsafe payloads", () => {
  const root = mkdtempSync(join(tmpdir(), "momo-routing-profile-validation-"))
  try {
    const path = join(root, "routing-profiles.json")
    const store = createRoutingProfileStore(path, () => legacy)
    const changed = store.startup("", false)
    expect(store.current()).toBeUndefined()
    expect(createRoutingProfileStore(path, () => legacy).current()).toBeUndefined()
    writeFileSync(path, JSON.stringify({
      version: 1, revision: changed.revision, active: "auto", profiles: {},
      labels: { broken: "bad\u0001label" },
    }))
    expect(() => store.read()).toThrow("Cannot read project routing profiles")
    writeFileSync(path, JSON.stringify({
      version: 1, revision: changed.revision, active: "__proto__", profiles: {},
    }))
    expect(() => store.read()).toThrow("Cannot read project routing profiles")
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
})

test("version-one legacy state migrates omitted labels and startup preference", () => {
  const root = mkdtempSync(join(tmpdir(), "momo-routing-profile-v1-"))
  try {
    const path = join(root, "routing-profiles.json")
    writeFileSync(path, JSON.stringify({ version: 1, revision: "old", active: "auto", profiles: {} }))
    const store = createRoutingProfileStore(path, () => legacy)
    expect(store.read()).toMatchObject({ active: "auto", labels: {}, showOnStartup: true })
    expect(store.current()).toEqual(legacy)
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
})

test("AI fill enforces the selected provider and worker tool eligibility", async () => {
  const list = async () => [worker, chat, other]
  const suggest = (workers: number[]) => createRoutingAssistant(list, async () =>
    JSON.stringify({ decision: 1, workers, reasons: { decision: "Connected model", workers: "Tools available" } }), () => true)

  expect(await suggest([0]).suggest(chat, "chatgpt")).toMatchObject({
    decision: { id: "chat", providerID: "openai" },
    workers: [{ id: "worker", providerID: "openai" }],
  })
  await expect(suggest([1]).suggest(chat, "chatgpt")).rejects.toThrow("outside the eligible options")
  await expect(suggest([2]).suggest(chat, "chatgpt")).rejects.toThrow("outside the eligible options")
})

test("configuration can retain saved unavailable choices while validating new bindings", async () => {
  const assistant = createRoutingAssistant(async () => [worker, chat], async () => "", () => false)
  const profile: RoutingProfile = { ...legacy, pool: { mode: "allowlist", models: [{ id: "worker", providerID: "opencode-go" }] } }
  await expect(assistant.validate(profile, legacy)).rejects.toThrow("opencode-go/worker is unavailable")
  expect(await assistant.validate(profile, profile)).toEqual(profile)
})

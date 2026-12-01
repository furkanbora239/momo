import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ModelInfo, ProviderInfo } from "@opencode/client"
import { createNativePriceRegistryReader, priceRegistryNetworkEnabled } from "./price-registry-reader"
import { parseRegistryRates, registryPrice, priceRegistryURL, priceRegistryFile, priceRegistryMaxAgeMs, priceRegistryFreshMs } from "./reference-prices"
import { nativePriceLines, presentReferencePrice } from "./price-presentation"

const sample = (input = 0, output = 0.0000025) => ({
  sample_spec: {},
  "exact-model": { litellm_provider: "openai", mode: "chat", input_cost_per_token: input, output_cost_per_token: output },
})

test("converts exact public USD/token to USD/million and rejects rebound and ambiguous transports", () => {
  const rates = parseRegistryRates({
    ...sample(),
    "openai/looks-similar": { ...sample()["exact-model"] },
    "without-output": { ...sample()["exact-model"], output_cost_per_token: undefined },
    "wrong-currency": { ...sample()["exact-model"], currency: "EUR" },
    "mixed-unit": { ...sample()["exact-model"], output_cost_per_second: 5 },
    "per-image": { ...sample()["exact-model"], output_cost_per_token: undefined, output_cost_per_image: 5 },
    "tiered": { ...sample()["exact-model"], input_cost_per_token_above_100k_tokens: 3 },
    "openrouter/openai/exact-model:free": { ...sample()["exact-model"], litellm_provider: "openrouter" },
  })
  expect(Object.keys(rates)).toEqual(["openai/exact-model", "openai/tiered", "openrouter/openai/exact-model:free"])
  const model = { id: "local-alias", modelID: "exact-model", providerID: "openai" } as ModelInfo
  const provider = { id: "openai", package: "@opencode/ai/providers/openai/responses" } as ProviderInfo
  const registry = { rates, revision: "a".repeat(40), asOf: "2026-01-01", checkedAt: 0 }
  expect(registryPrice(registry, model, provider)).toMatchObject({
    inputPerMillion: 0, outputPerMillion: 2.5, kind: "public-api-reference", currency: "USD",
    source: `https://github.com/BerriAI/litellm/blob/${registry.revision}/${priceRegistryFile}`,
  })
  const tiered = registryPrice(registry, { ...model, modelID: "tiered" }, provider)
  expect(presentReferencePrice(tiered, 0)).toMatchObject({ inputPerMillion: 0, outputPerMillion: 2.5, stale: false })
  expect(presentReferencePrice(tiered, priceRegistryFreshMs)?.stale).toBe(true)
  expect(presentReferencePrice(tiered, priceRegistryMaxAgeMs)).toBeUndefined()
  const lines = nativePriceLines({ referencePrice: { ...tiered, checkedAt: Date.now() }, priceSource: "models.dev", inputPricePerMillion: 0, outputPricePerMillion: 0 })
  expect(lines[0]).toContain("$0/$2.5")
  expect(lines[0]).toContain("base ref")
  expect(lines[1]).toContain("models.dev")
  expect(registryPrice(registry, { ...model, modelID: "looks-similar" }, provider)).toBeUndefined()
  expect(registryPrice(registry, { ...model, providerID: "other" }, provider)).toBeUndefined()
  expect(registryPrice(registry, { ...model, modelID: "exact-model:free" }, provider)).toBeUndefined()
  expect(registryPrice(registry, { ...model, settings: { baseURL: "https://private.test/v1" } }, provider)).toBeUndefined()
  expect(registryPrice(registry, { ...model, settings: { baseURL: "https://api.openai.com/v1" } }, { ...provider, settings: { baseURL: "https://private.test/v1" } })).toBeUndefined()
  expect(registryPrice(registry, model, { ...provider, package: "aisdk:openai" })).toBeUndefined()
  expect(parseRegistryRates.bind(null, {})).toThrow()
  expect(priceRegistryNetworkEnabled({ OPENCODE_DISABLE_MODELS_FETCH: "TRUE" })).toBe(false)
  expect(priceRegistryNetworkEnabled({ MOMO_DISABLE_PRICE_CATALOG_FETCH: "1" })).toBe(false)
})

test.skipIf(process.platform === "win32" || !Bun.which("git"))("real git stages one concurrent fetch, recovers a long gap, rejects bad updates, and retains offline data", async () => {
  const fixtureEnv = ["PATH", "OPENCODE_DISABLE_MODELS_FETCH", "MOMO_DISABLE_PRICE_CATALOG_FETCH"] as const
  const previousEnv = fixtureEnv.map(key => [key, process.env[key]] as const)
  const previousPath = process.env.PATH
  const gitBinary = Bun.which("git")!
  const root = await mkdtemp(join(tmpdir(), "momo-prices-test-"))
  const repo = join(root, "fixture"), bin = join(root, "bin"), log = join(root, "calls")
  const directory = join(root, "cache")
  let now = 3_600_000 + 60_000
  const reported: unknown[] = []
  const options = { directory, now: () => now, onError: (error: unknown) => reported.push(error) }
  const reader = () => createNativePriceRegistryReader(options)
  const git = (...args: string[]) => execFileSync(gitBinary, args, { cwd: repo, encoding: "utf8", env: {
    PATH: previousPath, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  } }).trim()
  async function commit(payload: unknown) {
    await writeFile(join(repo, priceRegistryFile), JSON.stringify(payload))
    git("add", priceRegistryFile)
    git("-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture")
    return git("rev-parse", "HEAD")
  }
  try {
    await mkdir(repo); await mkdir(bin)
    git("init", "-qb", "main"); git("config", "uploadpack.allowFilter", "true")
    git("config", "uploadpack.allowAnySHA1InWant", "true")
    const first = await commit(sample())
    await writeFile(join(bin, "git"), `#!/bin/sh
for arg; do
  if [ "$arg" = fetch ]; then printf 'fetch\\n' >> '${log}'; break; fi
done
GIT_ALLOW_PROTOCOL=file exec '${gitBinary}' -c 'url.file://${repo}.insteadOf=${priceRegistryURL}' "$@"
`, { mode: 0o700 })
    process.env.PATH = `${bin}:${previousPath}`
    // Override CI's fetch guard only while Git is restricted to the local fixture.
    delete process.env.OPENCODE_DISABLE_MODELS_FETCH
    delete process.env.MOMO_DISABLE_PRICE_CATALOG_FETCH
    const a = reader(), b = reader()
    const observer = createNativePriceRegistryReader({ ...options, network: false })
    expect(await a.read()).toBeUndefined()
    await Promise.all([a.refresh(), b.refresh()])
    await Promise.all([a.dispose(), b.dispose()])
    expect((await observer.read())?.revision).toBe(first)
    await reader().refresh()
    expect(await readFile(log, "utf8")).toBe("fetch\nfetch\n")

    now += 86_400_000
    const tree = git("rev-parse", "HEAD^{tree}")
    let parent = first
    for (let i = 0; i < 130; i++) {
      parent = git("-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "commit-tree", tree, "-p", parent, "-m", `gap ${i}`)
    }
    git("reset", "-q", "--hard", parent)
    const second = await commit(sample(0.000001))
    await reader().refresh()
    expect((await observer.read())?.revision).toBe(second)

    now += 86_400_000
    await commit({ broken: true })
    await reader().refresh()
    expect((await observer.read())?.revision).toBe(second)
    expect(reported).toHaveLength(1)
    git("reset", "-q", "--hard", first)
    const replacement = await commit(sample(0.000003))
    now += 3_600_000
    await reader().refresh()
    expect((await observer.read())?.revision).toBe(second)
    expect(reported).toHaveLength(2)

    now += priceRegistryMaxAgeMs
    const expired = createNativePriceRegistryReader({ ...options, network: false })
    expect(await expired.read()).toBeUndefined()
    await reader().refresh()
    expect((await observer.read())?.revision).toBe(replacement)

    now += 3_600_000
    now += priceRegistryFreshMs
    await rm(repo, { recursive: true })
    await reader().refresh()
    expect((await observer.read())?.revision).toBe(replacement)
    expect(reported).toHaveLength(3)

    now += 3_600_000
    process.env.PATH = bin
    await rm(join(bin, "git"))
    const offline = createNativePriceRegistryReader({ ...options, network: false })
    await offline.refresh()
    expect(reported).toHaveLength(3)
    expect((await offline.read())?.revision).toBe(replacement)
    await reader().refresh()
    expect(reported).toHaveLength(4)
    expect((await observer.read())?.revision).toBe(replacement)
    expect((await readFile(log, "utf8")).match(/fetch/g)).toHaveLength(11)
  } finally {
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)

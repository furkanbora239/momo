// MODIFIED: startup refresh with a last-known-good, offline price snapshot.
import { mkdir, mkdtemp, open, readdir, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { acquireGitPriceRegistry, registryDeadlineMs, registryMaxBytes } from "./price-registry-git"
import { parseRegistryRates, parseRegistrySnapshot, priceRegistryFreshMs as ttl, priceRegistryMaxAgeMs, type PriceRegistrySnapshot } from "./reference-prices"

const slotMs = 60 * 60 * 1000

export function priceRegistryNetworkEnabled(env = process.env): boolean {
  return ![env.OPENCODE_DISABLE_MODELS_FETCH, env.MOMO_DISABLE_PRICE_CATALOG_FETCH].some(value => value === "1" || value?.toLowerCase() === "true")
}

export function createNativePriceRegistryReader(options: {
  readonly directory: string
  readonly network?: boolean
  readonly now?: () => number
  readonly onError?: (error: unknown) => void
}) {
  const path = join(options.directory, "snapshot.json")
  const now = options.now ?? Date.now
  const lifetime = new AbortController()
  let cached: { stamp: string; value: PriceRegistrySnapshot } | undefined
  let pending: Promise<void> | undefined
  let retryAt = -Infinity

  async function readCached(): Promise<PriceRegistrySnapshot | undefined> {
    try {
      const file = await open(path, "r")
      try {
        const info = await file.stat()
        const stamp = `${info.ino}:${info.size}:${info.mtimeMs}`
        if (cached?.stamp === stamp) return cached.value
        if (!info.isFile() || info.size > registryMaxBytes) throw new Error("Invalid price registry cache size")
        const value = parseRegistrySnapshot(await file.readFile("utf8"))
        cached = { stamp, value }
      } finally { await file.close() }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") options.onError?.(error)
    }
    return cached?.value
  }

  async function read(): Promise<PriceRegistrySnapshot | undefined> {
    const snapshot = await readCached()
    const age = snapshot ? now() - snapshot.checkedAt : -1
    return age >= 0 && age < priceRegistryMaxAgeMs ? snapshot : undefined
  }

  async function update() {
    if (lifetime.signal.aborted || options.network === false || !priceRegistryNetworkEnabled() || now() < retryAt) return
    const before = await read()
    if (before && now() >= before.checkedAt && now() - before.checkedAt < ttl) {
      retryAt = before.checkedAt + ttl
      return
    }
    const started = now()
    const slot = Math.floor(started / slotMs)
    retryAt = (slot + 1) * slotMs
    await mkdir(options.directory, { recursive: true, mode: 0o700 })
    // A bounded attempt owns its hour via exclusive creation, without manual
    // lock recovery after crashes. Do not start near a slot boundary.
    if (retryAt - started < registryDeadlineMs + 10_000) return
    try {
      const owner = await open(join(options.directory, `attempt-${slot}`), "wx", 0o600)
      await owner.close()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return
      throw error
    }
    if (now() >= retryAt - registryDeadlineMs - 5000) return
    for (const name of await readdir(options.directory)) {
      const prior = /^(?:attempt|stage)-(\d+)(?:-[a-z0-9]+)?$/i.exec(name)
      if (prior && Number(prior[1]) < slot - 1) await rm(join(options.directory, name), { recursive: true, force: true })
    }
    const base = await read()
    if (base && now() >= base.checkedAt && now() - base.checkedAt < ttl) return
    if (now() >= retryAt - registryDeadlineMs - 5000) return
    const stage = await mkdtemp(join(options.directory, `stage-${slot}-`))
    try {
      const result = await acquireGitPriceRegistry(stage, base?.revision, lifetime.signal)
      const rates = result.raw === undefined ? base?.rates : parseRegistryRates(JSON.parse(result.raw))
      if (!rates || now() >= retryAt) return
      const candidate = join(stage, "candidate.json")
      await writeFile(candidate, JSON.stringify({ revision: result.revision, asOf: result.asOf, checkedAt: now(), rates }), { mode: 0o600 })
      // A failed/invalid refresh never touches the previously validated snapshot.
      if (now() < retryAt && !lifetime.signal.aborted) {
        await rename(candidate, path)
        retryAt = now() + ttl
      }
    } finally { await rm(stage, { recursive: true, force: true }) }
  }

  function refresh(): Promise<void> {
    pending ??= update().catch(error => { if (!lifetime.signal.aborted) options.onError?.(error) }).finally(() => { pending = undefined })
    return pending
  }
  // Do not await Git when registering the plugin or reading the catalog.
  void refresh()
  return {
    async read() {
      // Also refresh in long-lived processes; refresh() never delays a reader.
      void refresh()
      return read()
    },
    refresh,
    async dispose() { lifetime.abort(); await pending },
  }
}

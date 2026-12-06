// MODIFIED: acquire only the allowlisted public registry file from Git.
import { spawn } from "node:child_process"
import { readdirSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { priceRegistryFile, priceRegistryURL } from "./reference-prices"

export const registryDeadlineMs = 20_000
export const registryMaxBytes = 16 * 1024 * 1024
const packMaxBytes = 24 * 1024 * 1024
const tip = "refs/momo/price-registry"

function packBytes(directory: string): number {
  try {
    const path = join(directory, "objects", "pack")
    return readdirSync(path).reduce((bytes, name) => bytes + (statSync(join(path, name), { throwIfNoEntry: false })?.size ?? 0), 0)
  } catch {
    // Pack files may be renamed concurrently or not yet present during init.
    return 0
  }
}

function runGit(directory: string, env: NodeJS.ProcessEnv, args: string[], deadline: number, outputLimit: number, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error("Price registry Git stopped")); return }
    const remaining = deadline - Date.now()
    if (remaining <= 0) { reject(new Error("Price registry Git deadline")); return }
    const group = process.platform !== "win32"
    const child = spawn("git", args, { cwd: directory, env, stdio: ["ignore", "pipe", "pipe"], detached: group, windowsHide: true })
    const output: Buffer[] = []
    let length = 0, errorLength = 0, stderr = "", failure: Error | undefined
    function stop(message: string) {
      if (failure) return
      failure = new Error(message)
      if (child.pid && group) {
        try { process.kill(-child.pid, "SIGKILL") } catch { child.kill("SIGKILL") }
      } else child.kill("SIGKILL")
    }
    const abort = () => stop("Price registry Git stopped")
    signal?.addEventListener("abort", abort, { once: true })
    child.stdout.on("data", (chunk: Buffer) => {
      length += chunk.byteLength
      if (length > outputLimit) stop("Price registry Git output limit")
      else output.push(chunk)
    })
    child.stderr.on("data", (chunk: Buffer) => {
      errorLength += chunk.byteLength
      if (errorLength > 64 * 1024) stop("Price registry Git diagnostic limit")
      else stderr += chunk.toString()
    })
    const timeout = setTimeout(() => {
      stop("Price registry Git deadline")
      // Do not wait on inherited pipe handles if a helper outlives Git.
      child.stdout.destroy()
      child.stderr.destroy()
    }, remaining)
    const monitor = setInterval(() => {
      if (packBytes(directory) > packMaxBytes) stop("Price registry Git pack limit")
    }, 100)
    child.once("error", () => { failure ??= new Error("Price registry Git unavailable") })
    child.once("close", code => {
      clearTimeout(timeout)
      clearInterval(monitor)
      signal?.removeEventListener("abort", abort)
      if (failure || code !== 0 || /filtering not recognized/i.test(stderr) || packBytes(directory) > packMaxBytes) {
        reject(failure ?? new Error("Price registry Git command failed"))
      } else resolve(Buffer.concat(output).toString("utf8"))
    })
  })
}

/** No local checkout, git hooks, user config, credentials, prompts or inherited proxy settings. */
export async function acquireGitPriceRegistry(directory: string, previous?: string, signal?: AbortSignal) {
  const deadline = Date.now() + registryDeadlineMs
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: directory,
    USERPROFILE: directory,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    LC_ALL: "C",
  }
  const git = (args: string[], outputLimit = 4096) => runGit(directory, env, [
    "-c", `core.hooksPath=${env.GIT_CONFIG_GLOBAL}`,
    "-c", "core.commitGraph=false",
    "-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
    "-c", "http.followRedirects=false", "-c", "http.sslVerify=true",
    "-c", "http.lowSpeedLimit=1024", "-c", "http.lowSpeedTime=10",
    "-c", "credential.helper=", "-c", "credential.interactive=false", "-c", "protocol.version=2",
    "-c", "transfer.unpackLimit=1", "-c", "fetch.fsckObjects=true",
    "-c", "gc.auto=0", "-c", "maintenance.auto=false",
    "-c", `remote.origin.url=${priceRegistryURL}`, "-c", "remote.origin.promisor=true",
    ...args,
  ], deadline, outputLimit, signal)
  await git(["init", "--bare", "--quiet", "--template="])
  const fetchTip = (depth: number, filter: string) => git(["fetch", `--depth=${depth}`, `--filter=${filter}`, "--no-tags", "--no-auto-gc", "--no-write-fetch-head", "origin", `refs/heads/main:${tip}`])
  await fetchTip(previous ? 128 : 1, "blob:none")
  const [revision, asOf] = (await git(["show", "-s", "--format=%H%n%cI", tip])).trim().split("\n")
  if (!/^[a-f0-9]{40}$/.test(revision) || !Number.isFinite(Date.parse(asOf))) throw new Error("Invalid registry commit")
  if (previous === revision) return { revision, asOf }
  if (previous) {
    const checkAncestry = () => git(["merge-base", "--is-ancestor", previous, revision])
    try { await checkAncestry() }
    catch (error) {
      if ((await git(["rev-parse", "--is-shallow-repository"])).trim() !== "true") throw error
      // Recover longer offline gaps without increasing every routine refresh.
      await fetchTip(1024, "tree:0")
      if ((await git(["rev-parse", tip])).trim() !== revision) throw new Error("Price registry tip changed during ancestry check")
      await checkAncestry()
    }
  }
  const tree = await git(["ls-tree", revision, "--", priceRegistryFile])
  const blob = /^100644 blob ([a-f0-9]{40})\t/.exec(tree)?.[1]
  if (!blob) throw new Error("Invalid registry blob")
  // Fetch just this blob by OID. Let Git negotiate it outside shallow mode:
  // blob wants have no commit ancestry, and do not need the staging shallow file.
  // The staging repository is disposable and no history reads follow this.
  writeFileSync(join(directory, "shallow"), "")
  // The OID is a blob, not a commit: do not negotiate commit haves for it.
  await git(["-c", "fetch.negotiationAlgorithm=noop", "fetch", `--filter=blob:limit=${registryMaxBytes + 1}`, "--no-tags", "--no-auto-gc", "--no-write-fetch-head", "origin", blob])
  const size = Number((await git(["cat-file", "-s", blob])).trim())
  if (!Number.isSafeInteger(size) || size <= 0 || size > registryMaxBytes) throw new Error("Invalid registry file size")
  return { revision, asOf, raw: await git(["cat-file", "blob", blob], registryMaxBytes) }
}

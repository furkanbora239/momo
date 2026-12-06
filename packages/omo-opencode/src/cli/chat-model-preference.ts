import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"

function preferencePath(directory: string, server?: string): string {
  const stateHome = process.env.XDG_STATE_HOME
  const state = stateHome && isAbsolute(stateHome) ? stateHome : join(homedir(), ".local", "state")
  const scope = createHash("sha256").update(JSON.stringify([directory, server ?? null])).digest("hex")
  return join(state, "momo", "chat-models", scope)
}

export async function readChatModel(directory: string, server?: string): Promise<string | undefined> {
  try {
    return (await readFile(preferencePath(directory, server), "utf8")).trim() || undefined
  } catch {
    return undefined
  }
}

export async function saveChatModel(directory: string, server: string | undefined, model: string): Promise<void> {
  const path = preferencePath(directory, server)
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, `${model}\n`, { flag: "wx", mode: 0o600 })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

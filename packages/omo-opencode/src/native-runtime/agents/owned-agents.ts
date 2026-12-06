import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { homedir } from "node:os"
import { getOpenCodeConfigDir } from "../../shared/opencode-config-dir"
import { parseFrontmatter } from "../../shared/frontmatter"
import orchestrator from "../../../assets/native-agents/momo-orchestrator.md" with { type: "text" }
import planner from "../../../assets/native-agents/momo-planner.md" with { type: "text" }
import executor from "../../../assets/native-agents/momo-executor.md" with { type: "text" }
import reviewer from "../../../assets/native-agents/momo-reviewer.md" with { type: "text" }
import worker from "../../../assets/native-agents/momo-worker.md" with { type: "text" }
import explore from "../../../assets/native-agents/momo-explore.md" with { type: "text" }
import librarian from "../../../assets/native-agents/momo-librarian.md" with { type: "text" }
import research from "../../../assets/native-agents/momo-research.md" with { type: "text" }
import catalogResearcher from "../../../assets/native-agents/momo-catalog-researcher.md" with { type: "text" }
import advisor from "../../../assets/native-agents/momo-advisor.md" with { type: "text" }

const marker = "<!-- momo-native-agent-owned:v1 -->"
const definitions = new Map([
  ["momo-orchestrator", orchestrator], ["momo-planner", planner], ["momo-executor", executor],
  ["momo-reviewer", reviewer], ["momo-worker", worker], ["momo-explore", explore],
  ["momo-librarian", librarian], ["momo-research", research],
  ["momo-advisor", advisor],
])

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT"
}

const retiredBytes = Buffer.from(catalogResearcher)
function isRetiredFile(path: string): boolean {
  const stat = lstatSync(path)
  return stat.isFile() && stat.size === retiredBytes.length && readFileSync(path).equals(retiredBytes)
}

function retireCatalogResearcher(directory: string): void {
  const name = "momo-catalog-researcher.md"
  const file = join(directory, name)
  try {
    if (!isRetiredFile(file)) return
  } catch (error) {
    if (isMissing(error)) return
    throw error
  }
  // OpenCode loads user Markdown outside the agent transform. Archive only the
  // unchanged generated file, outside the agents directory. Never delete a
  // replacement that may have raced with the original ownership check.
  const archive = mkdtempSync(join(dirname(directory), ".momo-retired-"))
  const moved = join(archive, name)
  try {
    renameSync(file, moved)
  } catch (error) {
    rmdirSync(archive)
    if (isMissing(error)) return
    throw error
  }
  if (isRetiredFile(moved)) return
  try {
    linkSync(moved, file) // Restore without overwriting a newer replacement.
    unlinkSync(moved)
    rmdirSync(archive)
  } catch (error) {
    console.warn("momo preserved an agent changed during retirement in", archive, error)
  }
}

export type OwnedAgentInstall = { directory: string; installed: string[]; updated: string[]; conflicts: string[]; owned: string[] }

function agentDirectory(): string {
  try {
    return join(getOpenCodeConfigDir({ binary: "opencode" }), "agents")
  } catch {
    const testHome = process.env.OPENCODE_TEST_HOME
    return join(testHome ?? homedir(), ".config", "opencode", "agents")
  }
}

export function installOwnedAgents(directory = agentDirectory()): OwnedAgentInstall {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  retireCatalogResearcher(directory)
  const result: OwnedAgentInstall = { directory, installed: [], updated: [], conflicts: [], owned: [] }
  for (const [id, content] of definitions) {
    const filePath = join(directory, `${id}.md`)
    if (!existsSync(filePath)) {
      writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600 })
      result.installed.push(id)
      result.owned.push(id)
      continue
    }
    const existing = readFileSync(filePath, "utf8")
    if (!existing.includes(marker)) {
      result.conflicts.push(id)
      continue
    }
    result.owned.push(id)
    if (existing !== content) {
      writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600 })
      result.updated.push(id)
    }
  }
  return result
}

export function ownedAgentIds(): string[] {
  return [...definitions.keys()]
}

const ownedBodies = new Map([...definitions].map(([id, content]) => {
  const parsed = parseFrontmatter<{ mode: string }>(content)
  return [id, { system: parsed.body.trim(), mode: parsed.data.mode }] as const
}))

export function matchesOwnedAgent(agent: { id: string; system?: string; mode: string }): boolean {
  const expected = ownedBodies.get(agent.id)
  return expected !== undefined && agent.mode === expected.mode && agent.system?.trim() === expected.system
}

export function registeredOwnedAgentIDs(active: ReadonlySet<string>, agents: readonly Parameters<typeof matchesOwnedAgent>[0][]): ReadonlySet<string> {
  const counts = new Map<string, number>()
  for (const agent of agents) counts.set(agent.id, (counts.get(agent.id) ?? 0) + 1)
  return new Set(agents.filter(agent => active.has(agent.id) && counts.get(agent.id) === 1 && matchesOwnedAgent(agent)).map(agent => agent.id))
}

export function agentRoleFromId(id: string): string | undefined {
  if (!id.startsWith("momo-")) return undefined
  return id.slice("momo-".length)
}

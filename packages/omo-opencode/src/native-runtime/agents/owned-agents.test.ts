import * as fs from "node:fs"
import { mkdtemp, mkdir, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, spyOn, test } from "bun:test"
import { installOwnedAgents, ownedAgentIds, registeredOwnedAgentIDs } from "./owned-agents"
import { parseFrontmatter } from "../../shared/frontmatter"
import retiredMarkdown from "../../../assets/native-agents/momo-catalog-researcher.md" with { type: "text" }

describe("owned native agent files", () => {
  test("requires both installation ownership and a unique current department definition", async () => {
    const directory = await mkdtemp(join(tmpdir(), "momo-owned-registry-"))
    try {
      const id = "momo-reviewer"
      const installed = installOwnedAgents(directory)
      const parsed = parseFrontmatter<{ mode: string }>(await readFile(join(directory, `${id}.md`), "utf8"))
      const agent = { id, mode: parsed.data.mode, system: parsed.body.trim() }
      const active = new Set(installed.owned)
      expect([...registeredOwnedAgentIDs(active, [agent])]).toEqual([id])
      expect(registeredOwnedAgentIDs(active, []).has(id)).toBe(false)
      expect(registeredOwnedAgentIDs(active, [{ ...agent, system: "Project-level override" }]).has(id)).toBe(false)
      expect(registeredOwnedAgentIDs(active, [agent, agent]).has(id)).toBe(false)
      expect(registeredOwnedAgentIDs(new Set(), [agent]).has(id)).toBe(false)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("emits real frontmatter and preserves same-name unowned user files", async () => {
    const directory = await mkdtemp(join(tmpdir(), "momo-owned-agents-"))
    try {
      const userFile = join(directory, "momo-worker.md")
      await writeFile(userFile, "---\ndescription: user's worker\nmode: all\n---\nkeep me\n")
      const result = installOwnedAgents(directory)
      const orchestrator = await readFile(join(directory, "momo-orchestrator.md"), "utf8")
      const parsed = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(orchestrator)
      expect(parsed).not.toBeNull()
      expect(parsed?.[1]).toContain("mode: primary")
      expect(parsed?.[1]).toContain("description:")
      expect(parsed?.[2]).toContain("momo-native-agent-owned:v1")
      expect(result.conflicts).toContain("momo-worker")
      expect(result.owned).not.toContain("momo-worker")
      expect(await readFile(userFile, "utf8")).toContain("keep me")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("archives only the exact retired definition, never an edit or symlink, and does not reinstall it", async () => {
    const root = await mkdtemp(join(tmpdir(), "momo-retired-agent-"))
    const directory = join(root, "agents")
    const retired = "momo-catalog-researcher"
    const path = join(directory, `${retired}.md`)
    try {
      await mkdir(directory)
      await writeFile(path, retiredMarkdown)
      expect(installOwnedAgents(directory).owned).not.toContain(retired)
      expect(ownedAgentIds()).not.toContain(retired)
      expect(await readdir(directory)).not.toContain(`${retired}.md`)
      const archive = (await readdir(root)).find(name => name.startsWith(".momo-retired-"))!
      expect(await readFile(join(root, archive, `${retired}.md`), "utf8")).toBe(retiredMarkdown)
      installOwnedAgents(directory)
      expect((await readdir(root)).filter(name => name.startsWith(".momo-retired-"))).toEqual([archive])
      const edit = `${retiredMarkdown}\nLocal customization.`
      await writeFile(path, edit)
      installOwnedAgents(directory)
      expect(await readFile(path, "utf8")).toBe(edit)
      await rm(path)
      const target = join(root, archive, `${retired}.md`)
      await symlink(target, path)
      installOwnedAgents(directory)
      expect(await readlink(path)).toBe(target)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("restores a user replacement that raced with the retirement move", async () => {
    const root = await mkdtemp(join(tmpdir(), "momo-retirement-race-"))
    const directory = join(root, "agents")
    const file = join(directory, "momo-catalog-researcher.md")
    const temp = join(root, "replacement")
    const replacement = "---\ndescription: User agent\nmode: all\n---\nUser body\n"
    const rename = fs.renameSync
    try {
      await mkdir(directory)
      await writeFile(file, retiredMarkdown)
      await writeFile(temp, replacement)
      let raced = false
      const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (from === file) {
          rename(temp, file)
          raced = true
        }
        rename(from, to)
      })
      try {
        expect(installOwnedAgents(directory).owned).not.toContain("momo-catalog-researcher")
      } finally {
        spy.mockRestore()
      }
      expect(raced).toBe(true)
      expect(await readFile(file, "utf8")).toBe(replacement)
      expect((await readdir(root)).filter(name => name.startsWith(".momo-retired-"))).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

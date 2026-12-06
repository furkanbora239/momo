// MODIFIED: actual TUI gate for the Decisions account picker. No synthetic secret
// is typed into an unsupported UI, even to obtain a negative test.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { harness, until } from "./momo-native-job-classification-harness"
import type { leakCheck } from "./momo-native-decisions-fixture"

export async function ownedPort(qa: Awaited<ReturnType<typeof harness>>) {
  const rows = execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" }).split("\n")
  for (const row of rows) {
    const match = row.match(/^\s*(\d+)\s+.*\bserve(?:\s+--service)?\s+--hostname\s+127\.0\.0\.1\s+--port\s+(\d+)/)
    if (!match) continue
    const env = await readFile(`/proc/${match[1]}/environ`, "utf8").catch(() => "")
    if (env.includes(`XDG_DATA_HOME=${qa.env.XDG_DATA_HOME}\0`)) return Number(match[2])
  }
  throw new Error("Owned native loopback service not found")
}

export async function assertSafeRefusal(
  binary: string, qa: Awaited<ReturnType<typeof harness>>,
  inspect: ReturnType<typeof leakCheck>,
  survivor: string,
  checkpoint: (step: string) => Promise<void>,
) {
  const port = await ownedPort(qa)
  const socket = join(qa.root, "tmux.sock")
  const tmux = (...args: string[]) => execFileSync("tmux", ["-S", socket, ...args], { encoding: "utf8", timeout: 8000 })
  const send = (...args: string[]) => tmux("send-keys", "-t", "decisions:0", ...args)
  const frame = () => {
    const value = tmux("capture-pane", "-t", "decisions:0", "-p", "-S", "-")
    inspect("real TUI frame and history", value)
    return value
  }
  const see = (re: RegExp, step: string) => until(async () => frame(), value => re.test(value), step, 10000)
  const select = async (query: string, label: RegExp) => { send("-l", query); await see(label, query); await Bun.sleep(250); send("Enter") }
  try {
    tmux("new-session", "-d", "-s", "decisions", "-c", qa.project, "-x", "135", "-y", "42",
      "env", "-i", ...Object.entries(qa.env).filter(([key]) => key !== "NO_COLOR").map(([k, v]) => `${k}=${v}`),
      "TERM=xterm-256color", "OPENCODE_SERVER_PASSWORD=local-qa", binary, "--server", `http://127.0.0.1:${port}`, qa.project)
    qa.trackOwnedProcessGroup(Number(tmux("display-message", "-t", "decisions", "-p", "#{pane_pid}").trim()))
    await see(/Ask anything|ctrl\+p|Who's using Momo/, "TUI launch")
    if (frame().includes("Who's using Momo?")) send("Escape")
    send("-l", "/momo-routing")
    await see(/\/momo-routing/, "routing slash command")
    send("Enter"); await Bun.sleep(500)
    if (!/Search routing settings/.test(frame())) send("Enter")
    await see(/Momo routing.*qa-second/, "active Decisions profile in routing panel")
    await select("Decision model", /Decision model/)
    await see(/Configured Jev/, "Decision model picker")
    await select("OpenAI Decisions", /GPT-6 Luna/)
    await see(/OpenAI Decisions accounts/, "dedicated native Decisions account picker")
    assert(frame().includes(survivor), "Surviving native account ID was not displayed")
    await select("About connecting", /About connecting a new account/)
    await see(/Secure key entry unavailable/, "fail-closed secure-entry notice")
    assert.match(frame(), /Do not type or paste/)
    await checkpoint("real TUI showed the surviving native account and refused unsafe key entry")
    send("Escape")
    await see(/Momo routing.*qa-second/, "notice closed without a profile edit")
    await checkpoint("Escape from secure-entry notice left native accounts and profile unchanged")
  } finally {
    try { tmux("kill-server") } catch (error) {
      if (!String(error).includes("no server running")) throw error
    }
  }
}

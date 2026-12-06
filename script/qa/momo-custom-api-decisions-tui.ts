// MODIFIED: drive the real custom API command with no credential input.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import type { leakCheck } from "./momo-native-decisions-fixture"
import { ownedPort } from "./momo-native-decisions-tui"
import { harness, until } from "./momo-native-job-classification-harness"

export async function customApiTui(
  binary: string,
  qa: Awaited<ReturnType<typeof harness>>,
  inspect: ReturnType<typeof leakCheck>,
  checkpoint: (stage: "choice" | "chat" | "unconfirmed" | "cancelled" | "confirmed") => Promise<void>,
) {
  const port = await ownedPort(qa)
  // Forward the real TUI's requests to the owned service, counting only method
  // and route categories. Never capture headers, bodies, credentials or IDs.
  const traffic = { routingSaves: 0, accountMutations: 0, customProviderCreates: 0 }
  const relay = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(request) {
    const url = new URL(request.url)
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
      if (url.pathname === "/api/rpc/momo.routing/save") traffic.routingSaves++
      if (/^\/api\/(?:credential|integration)(?:\/|$)/.test(url.pathname)) traffic.accountMutations++
      if (/^\/api\/rpc\/[^/]+\/create$/.test(url.pathname)) traffic.customProviderCreates++
    }
    const incoming = new Request(`http://127.0.0.1:${port}${url.pathname}${url.search}`, request)
    incoming.headers.set("accept-encoding", "identity")
    const upstream = await fetch(incoming)
    const headers = new Headers(upstream.headers)
    // Bun fetch exposes decoded response bytes and original HTTP headers.
    headers.delete("content-encoding")
    headers.delete("content-length")
    headers.delete("transfer-encoding")
    return new Response(upstream.body, { headers, status: upstream.status })
  } })
  const socket = join(qa.root, "custom-api.sock")
  const transcript = join(qa.root, "custom-api.pty")
  const tmux = (...args: string[]) => execFileSync("tmux", ["-S", socket, ...args], { encoding: "utf8", timeout: 8000 })
  const send = (...args: string[]) => tmux("send-keys", "-t", "custom:0", ...args)
  const frame = () => {
    inspect("real TUI history", tmux("capture-pane", "-t", "custom:0", "-p", "-S", "-"))
    const visible = tmux("capture-pane", "-t", "custom:0", "-p")
    inspect("real TUI frame", visible)
    return visible
  }
  const see = (re: RegExp, stage: string) => until(async () => frame(), value => re.test(value), stage, 8000).catch(error => {
    // Keep only dialog/composer diagnostics, never a whole terminal frame.
    const lines = frame().split("\n").map(line => line.trim()).filter(line =>
      /momo-custom-api|OpenAI|Add API|Ask anything|Error|Cancel|saved key|Search|Momo routing/.test(line))
    throw new Error(`${String(error)}; visible text: ${lines.slice(0, 8).join(" | ").slice(0, 550)}`)
  })
  const confirmation = /Use saved OpenAI key.*separate API billing/i
  const open = async () => {
    send("-l", "/momo-custom-api")
    await see(/Add OpenAI-compatible API/, "registered custom API slash suggestion")
    send("Enter")
    await Bun.sleep(500)
    if (!frame().includes("Add API") && frame().includes("/momo-custom-api")) send("Enter")
    const choices = await see(/OpenAI Decisions · GPT-6 Luna/, "actual custom API decision entry")
    assert(/OpenAI-compatible chat API.*keyless chat/.test(choices), "Menu must keep keyless chat separate from Decisions")
  }
  const select = async (query: string, option: RegExp) => {
    send("-l", query)
    await see(option, `custom API filtered option: ${query}`)
    await Bun.sleep(250)
    send("Enter")
  }
  const decisions = async () => {
    await select("OpenAI Decisions", /GPT-6 Luna/)
    const prompt = await see(confirmation, "single saved key goes directly to explicit confirmation")
    assert(/Use Saved Key/i.test(prompt), "Explicit confirmation button must be visible")
  }
  const verifyTraffic = (saves: number) => assert.deepEqual(traffic, { routingSaves: saves, accountMutations: 0, customProviderCreates: 0 }, "TUI must send only the expected profile save and no account or custom provider mutation")
  try {
    // Start the pane suspended at a read so pipe-pane sees all TUI output.
    tmux("new-session", "-d", "-s", "custom", "-c", qa.project, "-x", "145", "-y", "45",
      "sh", "-c", 'read -r ready || exit; exec "$@"', "sh",
      "env", "-i", ...Object.entries(qa.env).filter(([key]) => key !== "NO_COLOR").map(([k, v]) => `${k}=${v}`),
      "TERM=xterm-256color", "OPENCODE_SERVER_PASSWORD=local-qa", binary, "--server", `http://127.0.0.1:${relay.port}`, qa.project)
    qa.trackOwnedProcessGroup(Number(tmux("display-message", "-t", "custom", "-p", "#{pane_pid}").trim()))
    tmux("pipe-pane", "-t", "custom:0", `cat > '${transcript}'`)
    send("Enter")
    await see(/Ask anything|ctrl\+p|Who's using Momo/, "real TUI launch")
    if (frame().includes("Who's using Momo?")) send("Escape")
    await open()
    await checkpoint("choice")
    await select("OpenAI-compatible", /OpenAI-compatible chat API/)
    const chat = await see(/This first slice supports no authentication|This endpoint uses no authentication/, "separate keyless chat path")
    assert(!confirmation.test(chat))
    send("Escape")
    await until(async () => frame(), value => !value.includes("Integration name"), "keyless chat prompt closed", 8000)
    await checkpoint("chat")
    await open()
    await decisions()
    await checkpoint("unconfirmed")
    send("Escape")
    await until(async () => frame(), value => !confirmation.test(value), "confirmation closed by Escape", 8000)
    await checkpoint("cancelled")
    verifyTraffic(0)
    await open()
    await decisions()
    // OpenCode 2.4.2 initially focuses the explicit confirm button.
    send("Enter")
    await see(/Decisions binding saved/, "save toast after one confirmation")
    await checkpoint("confirmed")
    verifyTraffic(1)
    return traffic
  } finally {
    relay.stop(true)
    try { tmux("kill-server") } catch (error) {
      if (!String(error).includes("no server running")) throw error
    }
    const raw = await readFile(transcript)
    assert(raw.length > 0, "OpenCode PTY capture was empty")
    inspect("continuous real TUI PTY output", raw)
  }
}

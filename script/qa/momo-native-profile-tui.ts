#!/usr/bin/env bun
// MODIFIED: isolated real OpenCode named-profile TUI smoke, no model prompts.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { harness, until } from './momo-native-job-classification-harness'
import { contractFixture } from './momo-native-tool-contract-fixture'
import { routingStatus } from '../../packages/omo-opencode/src/native-runtime/routing-profile-rpc'
const binary = process.env.MOMO_NATIVE_OPENCODE_BIN!
const bundle = process.env.MOMO_NATIVE_BUNDLE_DIR!
const evidence = resolve(process.env.MOMO_NATIVE_EVIDENCE_DIR!)
assert(binary && bundle && evidence)
const simulateStartupRace = process.env.MOMO_NATIVE_QA_RPC_RACE === '1'
const captureVisual = process.env.MOMO_NATIVE_QA_PROFILE_VISUAL === '1'
const qa = await harness(binary, evidence, { allowConcurrentMessageWrites: true })
const report: Record<string, unknown> = { status: 'failed', liveProviderCalls: false, checks: [] }
const checks = report.checks as string[]
const socket = join(qa.root, 'tmux.sock')
const serviceLogPath = join(qa.env.XDG_DATA_HOME!, 'opencode/log/opencode.log')
const tmux = (...args: string[]) => execFileSync('tmux', ['-S', socket, ...args], { encoding: 'utf8', timeout: 8000 })
let terminal = false
const frame = () => tmux('capture-pane', '-t', 'profile:0', '-p')
const save = async (name: string) => writeFile(join(evidence, name + '.txt'), frame())
const expectFrame = (re: RegExp, stage: string, timeout = 12000) => until(async () => frame(), value => re.test(value), stage, timeout)
const send = (...args: string[]) => tmux('send-keys', '-t', 'profile:0', ...args)
try {
  await writeFile(join(qa.plugin, 'package.json'), JSON.stringify({ name:'momo-profile-qa', type:'module', exports:{'.':'./index.js','./tui':'./tui.js'} }))
  await writeFile(join(qa.plugin, 'index.js'), contractFixture(join(bundle, 'index.js'), 'http://127.0.0.1:1'))
  const tui = JSON.stringify(join(bundle, 'tui.js'))
  await writeFile(join(qa.plugin, 'tui.js'), simulateStartupRace ? `
    import momo from ${tui}
    export default { ...momo, setup(ctx) {
      let unavailable = 2
      const wrapped = new Proxy(ctx, { get(target, key) {
        if (key !== 'client') return Reflect.get(target, key)
        const rpc = target.client.rpc
        return { rpc: { call(args) {
          if (args.rpcID === 'momo.routing' && args.method === 'snapshot' && unavailable-- > 0)
            return rpc.call({ ...args, rpcID: 'momo.routing.qa-not-registered' })
          return rpc.call(args)
        } } }
      } })
      return momo.setup(wrapped)
    } }
  ` : `export { default } from ${tui};`)
  await writeFile(join(qa.env.OPENCODE_CONFIG_DIR!, 'service.json'), JSON.stringify({password:'local-qa'}))
  await writeFile(join(qa.env.OPENCODE_CONFIG_DIR!, 'opencode.json'), JSON.stringify({plugins:[`file:${qa.plugin}`]}))
  await writeFile(join(qa.project,'.omo/omo.jsonc'), JSON.stringify({'[opencode]':{catalog:{auto_research:false}}}))
  const client = await qa.start()
  report.version = (await client.server.info()).version
  const rpc = async (method: string, input: Parameters<typeof client.rpc.call>[0]["input"] = {}) => (await client.rpc.call({rpcID:'momo.routing',method,input,location:{directory:qa.project}})).output
  const snapshot = async () => routingStatus.parse(await rpc('snapshot'))
  let status = await snapshot()
  await rpc('profileCreate',{revision:status.revision,profileID:'work',label:'Work Custom'})
  status = await snapshot()
  assert(status.profiles.work)
  const lines = execFileSync('ps',['-eo','pid=,args='],{encoding:'utf8'}).split('\n')
  let port = ''
  for (const line of lines) {
    const match = line.match(/^\s*(\d+)\s+.*\bserve\s+--service\s+--hostname\s+127\.0\.0\.1\s+--port\s+(\d+)/)
    if (!match) continue
    try { if ((await readFile(`/proc/${match[1]}/environ`, "utf8")).includes(`XDG_DATA_HOME=${qa.env.XDG_DATA_HOME}\0`)) { port = match[2]; break } } catch { continue }
  }
  assert(port, 'owned service port not found')
  report.server = 'owned loopback service verified by PID isolated environment and RPC'
  const tuiCommand = [
    'env', '-i', ...Object.entries(qa.env).filter(([key]) => key !== 'NO_COLOR').map(([key, value]) => `${key}=${value}`),
    'TERM=xterm-256color', 'OPENCODE_SERVER_PASSWORD=local-qa', binary, '--server', `http://127.0.0.1:${port}`, qa.project,
  ]
  const launch = () => {
    tmux('new-session','-d','-s','profile','-c',qa.project,'-x','135','-y','42', ...tuiCommand)
    terminal = true
    qa.trackOwnedProcessGroup(Number(tmux('display-message','-t','profile','-p','#{pane_pid}').trim()))
  }
  launch()
  await expectFrame(/M O M O  \/  P R O F I L E S/, 'startup gallery', 15000)
  await save('01-startup-picker')
  assert.match(frame(), /Automatic.*Work Custom.*Add profile/)
  assert.match(frame(), /ACTIVE/)
  checks.push('startup gallery rendered cards with the active badge and a trailing add card')
  if (simulateStartupRace) {
    await until(() => readFile(serviceLogPath, 'utf8'),
      text => text.split('\n').filter(line => line.includes('/api/rpc/momo.routing.qa-not-registered/snapshot') && line.includes('http.status=400')).length >= 2,
      'two actual RPC unavailable responses before startup recovery')
    checks.push('startup picker recovered from two real RPC unavailable responses')
  }
  const beforeEscape = await snapshot()
  send('Escape'); await until(async()=>frame(), text=>!text.includes("Who's using Momo?"), 'gallery dismissed', 5000)
  assert.deepEqual(await snapshot(),beforeEscape)
  checks.push('Escape leaves RPC snapshot unchanged')
  send('-l','/momo-profile'); await expectFrame(/\/momo-profile/, 'slash suggestion'); send('Enter'); await Bun.sleep(500); send('Enter')
  await expectFrame(/M O M O  \/  P R O F I L E S/, 'slash gallery'); await save('02-profile-menu')
  send('Right'); send('Enter')
  await until(snapshot,s=>s.active==='work','work profile activated',10000)
  checks.push('slash gallery activated Work Custom by keyboard')
  await save('03-profile-activated')
  send('-l','/momo-profile'); await expectFrame(/\/momo-profile/, 'slash suggestion again'); send('Enter'); await Bun.sleep(500); send('Enter')
  await expectFrame(/M O M O  \/  P R O F I L E S/, 'slash gallery again')
  send('End'); send('Enter')
  await expectFrame(/Give your project profile a name/, 'add prompt')
  send('-l', 'Studio'); send('Enter')
  await expectFrame(/Start this profile with/, 'new profile source')
  send('-l', 'Start blank'); await Bun.sleep(300); send('Enter')
  await until(snapshot, s => s.labels.studio === 'Studio' && s.active === 'work', 'new profile saved without switching', 10000)
  await expectFrame(/Studio.*Add profile/, 'gallery refreshed after creation'); await save('04-profile-created')
  checks.push('trailing add card created a named inactive profile and returned to the gallery')
  tmux('resize-window', '-t', 'profile:0', '-x', '54', '-y', '30')
  await expectFrame(/PgUp \/ PgDn/, 'gallery pagination on narrow terminal')
  send('End')
  await expectFrame(/Add profile/, 'narrow terminal reaches final add card')
  tmux('resize-window', '-t', 'profile:0', '-x', '135', '-y', '42')
  await expectFrame(/Studio.*Add profile/, 'wide gallery restored after resizing')
  checks.push('narrow terminal paginated and kept the last card reachable')
  if (captureVisual) {
    const visual = join(evidence, 'visual')
    const raw = join(evidence, 'gallery.ansi')
    const cols = '112', rows = '31'
    // Capture actual terminal bytes without relying on a local node-pty build.
    await promisify(execFile)('python3', ['-c', `
import fcntl, os, pty, select, signal, struct, sys, termios, time
path, cols, rows, *command = sys.argv[1:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(command[0], command)
try:
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", int(rows), int(cols), 0, 0))
    deadline = time.monotonic() + 5
    with open(path, "wb") as output:
        while time.monotonic() < deadline:
            if select.select([fd], [], [], max(0, deadline - time.monotonic()))[0]:
                output.write(os.read(fd, 65536))
finally:
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    os.waitpid(pid, 0)
    os.close(fd)
`, raw, cols, rows, ...tuiCommand], { timeout: 10000 })
    await promisify(execFile)('node', [
      'script/qa/web-terminal-visual-qa.mjs', '--title', 'Momo profile gallery', '--cols', cols, '--rows', rows,
      '--from-file', raw, '--source-label', 'isolated OpenCode profile gallery',
      '--evidence-dir', visual,
    ], { timeout: 30000 })
    assert.match(await readFile(join(visual, 'terminal.txt'), 'utf8'), /Automatic.*Work Custom.*Studio.*Add profile/)
    checks.push('true-color xterm.js capture shows all cards in the isolated real TUI')
  }
  send('m')
  await expectFrame(/Routing profiles/, 'management from gallery')
  send('-l','Show on startup'); await Bun.sleep(300); send('Enter')
  await until(snapshot,s=>s.showOnStartup===false,'startup opted out',10000)
  await expectFrame(/Show on startup.*Off/, 'startup off shown'); await save('04-startup-off')
  checks.push('interactive startup toggle persisted false by RPC')
  send('Escape'); tmux('kill-session','-t','profile'); terminal=false
  launch(); await expectFrame(/Ask anything|ctrl\+p/, 'fresh home', 15000); await Bun.sleep(2500)
  assert.doesNotMatch(frame(),/Who's using Momo\?/); await save('05-fresh-home')
  status = await snapshot(); assert.equal(status.active,'work'); assert.equal(status.showOnStartup,false)
  checks.push('fresh TUI skipped startup picker with opt-out and retained active profile')
  await qa.capture()
  report.final = {active:status.active, showOnStartup:status.showOnStartup, labels:status.labels, revision:status.revision}
  report.status='passed'
} catch (error) {
  report.error = String(error)
  if (terminal) await save('failure').catch(()=>undefined)
  process.exitCode=1
} finally {
  if (terminal) try { tmux('kill-server') } catch (error) { report.tmuxCleanupError=String(error) }
  const lines = simulateStartupRace ? await readFile(serviceLogPath, 'utf8').catch(() => '') : undefined
  try { report.isolation = await qa.cleanup() } catch (error) { report.cleanupError=String(error); process.exitCode=1 }
  if (lines !== undefined) {
    const statuses = [...lines.matchAll(/http\.url=(\/api\/rpc\/momo\.routing(?:\.qa-not-registered)?\/snapshot) http\.status=(\d{3})/g)]
    await writeFile(join(evidence, 'startup-rpc-http.txt'), statuses.map(([, path, status]) => `${path} ${status}`).join('\n') + '\n')
  }
  await writeFile(join(evidence,'result.json'),JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify(report,null,2))
}

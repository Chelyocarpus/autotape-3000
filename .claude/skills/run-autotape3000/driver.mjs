// Driver for Autotape 3000 (Electron, Windows). One command per call; state lives in RUN_DIR.
//
//   node .claude/skills/run-autotape3000/driver.mjs <command> [args]
//
//   launch [W H] [--wizard]  start the built app (out/) in an isolated profile; optional saved
//                            window size W x H; --wizard keeps the first-run setup wizard
//   eval "<js>"              evaluate in the renderer (page), print the JSON result
//   main "<js>"              evaluate in the main process (require via process.mainModule.require)
//   click "<css>"            click the first element matching a CSS selector in the renderer
//   size W H                 ask for a window size; prints the size the window actually took
//   shot [name]              screenshot the page -> RUN_DIR/shots/<name>.png
//   status                   is it running, which profile, window bounds
//   stop                     kill the app's whole process tree, then list any leftovers
//
// RUN_DIR defaults to %TEMP%\autotape-run (override with AUTOTAPE_RUN_DIR). Recordings go to
// RUN_DIR\out. AUTOTAPE_LAUNCH_TIMEOUT_MS (default 30000) bounds each launch wait.
//
// Robustness / pitfalls guarded against:
// - Writing to the user's real profile (AppData\Roaming\autotape3000): the app starts through a
//   wrapper entry that calls app.setPath('userData') before the app's own code runs. launch then
//   reads app.getPath('userData') back and kills the app if it isn't the isolated profile
//   (compared after resolving 8.3 short names). APPDATA overrides and NODE_OPTIONS --require do
//   NOT work here; see SKILL.md Gotchas.
// - Killing the wrong process: a recorded PID only counts as "the app" while it is alive AND
//   its image is electron.exe, so a PID Windows has reused for something else is never killed.
// - Deleting something that isn't ours: the profile is only wiped when RUN_DIR carries the
//   marker file this driver writes.
// - A half-finished launch: any failure after the spawn kills the app and removes state.json,
//   so a retry starts clean. An app that exits during startup is reported as such, at once.
// - Two launches at the same time: a lock file (created exclusively) lets only one proceed;
//   launch also refuses while the recorded app is alive or the debug ports accept connections.
// - Hanging: fetch, WebSocket open, every CDP reply, every wait loop and every child command
//   (taskkill, tasklist, PowerShell) has a timeout.
// - Errors that look like success: a CDP protocol error or a thrown exception ends the command
//   with "ERROR: ..." and exit code 1, never `undefined` and exit 0.
// - Stale readiness: after skipping the wizard, launch waits for the reloaded document (a new
//   performance.timeOrigin) with no dialog, not just for any ready-looking page.
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, openSync, closeSync, statSync, realpathSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const REPO = resolve(import.meta.dirname, '../../..')
const RUN_DIR = resolve(process.env.AUTOTAPE_RUN_DIR || join(tmpdir(), 'autotape-run'))
const MARKER = join(RUN_DIR, '.autotape-run-dir')
const LOCK = join(RUN_DIR, 'launch.lock')
const PROFILE = join(RUN_DIR, 'profile')
const WRAPPER = join(RUN_DIR, 'wrapper')
const STATE = join(RUN_DIR, 'state.json')
const SHOTS = join(RUN_DIR, 'shots')
const OUT = join(RUN_DIR, 'out')
const LOG = join(RUN_DIR, 'app.log')
const PAGE_PORT = 9333
const MAIN_PORT = 9339
const ELECTRON = join(REPO, 'node_modules', 'electron', 'dist', 'electron.exe')
const BUILT_MAIN = join(REPO, 'out', 'main', 'index.js')
const LAUNCH_TIMEOUT_MS = Math.max(100, Number(process.env.AUTOTAPE_LAUNCH_TIMEOUT_MS) || 30000)
const fwd = (p) => p.replace(/\\/g, '/')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

class DriverError extends Error {}
const fail = (msg) => {
  throw new DriverError(msg)
}

/** Alive AND electron.exe: a reused PID belonging to anything else is not "the app". */
function isOurApp(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  try {
    const row = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 10000 })
    return /^"electron\.exe"/i.test(row.trim())
  } catch {
    return false
  }
}

const readState = () => {
  try {
    return JSON.parse(readFileSync(STATE, 'utf8'))
  } catch {
    return {}
  }
}

async function targets(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) })
    return await r.json()
  } catch {
    return null
  }
}

/** True if anything at all accepts a connection on the port (slow or non-HTTP listeners too). */
const portBusy = (port) =>
  new Promise((r) => {
    const s = connect({ port, host: '127.0.0.1' })
    const done = (busy) => {
      s.destroy()
      r(busy)
    }
    s.setTimeout(1000, () => done(true))
    s.once('connect', () => done(true))
    s.once('error', () => done(false))
  })

async function cdp(port, fn) {
  const list = await targets(port)
  if (!list) fail(`nothing listening on port ${port} - is the app running? (driver.mjs status)`)
  const t = port === MAIN_PORT ? list[0] : list.find((x) => x.type === 'page' && !x.url.startsWith('devtools'))
  if (!t) fail(`no ${port === MAIN_PORT ? 'main-process' : 'page'} target yet`)
  const ws = new WebSocket(t.webSocketDebuggerUrl)
  const pending = new Map()
  await Promise.race([
    new Promise((r, j) => {
      ws.onopen = r
      ws.onerror = () => j(new DriverError('debugger websocket failed to open'))
    }),
    sleep(5000).then(() => fail('debugger websocket did not open within 5s'))
  ])
  ws.onclose = () => {
    for (const reject of pending.values()) reject(new DriverError('debugger connection closed'))
    pending.clear()
  }
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data)
    const p = pending.get(d.id)
    if (!p) return
    pending.delete(d.id)
    p(d)
  }
  let id = 0
  const send = (method, params = {}) =>
    Promise.race([
      new Promise((r, j) => {
        const i = ++id
        pending.set(i, (d) => (d.error ? j(new DriverError(`${method}: ${d.error.message}`)) : r(d.result)))
        ws.send(JSON.stringify({ id: i, method, params }))
      }),
      sleep(20000).then(() => fail(`${method} timed out after 20s`))
    ])
  try {
    return await fn(send)
  } finally {
    ws.onclose = null
    ws.close()
  }
}

async function evaluate(port, expression) {
  return cdp(port, async (send) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) fail(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluation threw')
    return r.result?.value
  })
}

/** Polls until check() is truthy. Errors from check (app not up yet) count as "not yet". */
async function waitFor(what, check, ms, abort = () => null) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const why = abort()
    if (why) fail(why)
    if (await check().catch(() => false)) return
    await sleep(300)
  }
  fail(`timed out after ${ms / 1000}s waiting for ${what} (see ${LOG})`)
}

const samePath = (a, b) => {
  const norm = (p) => {
    try {
      return fwd(realpathSync.native(p)).replace(/\/+$/, '').toLowerCase()
    } catch {
      return fwd(p).replace(/\/+$/, '').toLowerCase()
    }
  }
  return norm(a) === norm(b)
}

function takeLock() {
  mkdirSync(RUN_DIR, { recursive: true })
  try {
    // A lock older than 2 minutes is from a launch that died; launch itself is bounded far below.
    if (existsSync(LOCK) && Date.now() - statSync(LOCK).mtimeMs > 120000) rmSync(LOCK)
    closeSync(openSync(LOCK, 'wx'))
  } catch {
    fail('another launch is in progress (launch.lock); wait for it or delete the lock if it is stale')
  }
}

async function launch(args) {
  if (existsSync(RUN_DIR) && !existsSync(MARKER)) fail(`${RUN_DIR} exists but was not made by this driver; refusing to use it`)
  takeLock()
  try {
    await launchLocked(args)
  } finally {
    rmSync(LOCK, { force: true })
  }
}

async function launchLocked(args) {
  const st = readState()
  if (isOurApp(st.pid)) fail(`already running (PID ${st.pid}); run "stop" first`)
  if (!existsSync(ELECTRON)) fail(`no Electron binary at ${ELECTRON} - run "pnpm install"`)
  if (!existsSync(BUILT_MAIN)) fail('no build at out/main/index.js - run "pnpm build" first')
  if ((await portBusy(PAGE_PORT)) || (await portBusy(MAIN_PORT))) fail(`ports ${PAGE_PORT}/${MAIN_PORT} already in use - another program is listening there`)

  const nums = args.filter((a) => /^\d+$/.test(a)).map(Number)
  const keepWizard = args.includes('--wizard')

  // Fresh profile each launch; RUN_DIR was checked for the marker before taking the lock.
  writeFileSync(MARKER, 'autotape run-skill scratch folder; safe to delete\n')
  rmSync(PROFILE, { recursive: true, force: true })
  for (const d of [PROFILE, WRAPPER, SHOTS, OUT]) mkdirSync(d, { recursive: true })
  writeFileSync(join(PROFILE, 'settings.json'), JSON.stringify({ outputDir: OUT }, null, 2))
  if (nums.length === 2) {
    writeFileSync(join(PROFILE, 'window-state.json'), JSON.stringify({ width: nums[0], height: nums[1], isMaximized: false }))
  }
  // Electron takes the app's name and version from the entry's package.json; without the real
  // version, app.getVersion() would report Electron's own version instead.
  const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'))
  writeFileSync(join(WRAPPER, 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version, main: 'main.cjs' }))
  writeFileSync(
    join(WRAPPER, 'main.cjs'),
    `// Generated by driver.mjs: isolate the profile, then run the built app unchanged.\n` +
      `const { app } = require('electron')\n` +
      `app.setPath('userData', ${JSON.stringify(fwd(PROFILE))})\n` +
      `require(${JSON.stringify(fwd(BUILT_MAIN))})\n`
  )

  const log = openSync(LOG, 'w')
  const child = spawn(ELECTRON, [WRAPPER, `--remote-debugging-port=${PAGE_PORT}`, `--inspect=${MAIN_PORT}`], {
    cwd: REPO,
    detached: true,
    stdio: ['ignore', log, log]
  })
  closeSync(log)
  let exited = null
  child.on('exit', (code, signal) => (exited = `the app exited during startup (code ${code ?? signal}); see ${LOG}`))
  child.on('error', (e) => (exited = `could not start Electron: ${e.message}`))
  child.unref()
  if (!child.pid) fail(exited || 'could not start Electron')
  writeFileSync(STATE, JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString() }))

  try {
    const gone = () => exited
    await waitFor('the main-process debugger', async () => !!(await targets(MAIN_PORT))?.length, LAUNCH_TIMEOUT_MS, gone)
    const userData = await evaluate(MAIN_PORT, "process.mainModule.require('electron').app.getPath('userData')")
    if (!samePath(userData, PROFILE)) fail(`app is NOT using the isolated profile (userData=${userData}); killed it`)
    const ready = (noDialog) =>
      evaluate(
        PAGE_PORT,
        `document.readyState === 'complete' && !!document.querySelector('.record-button-stack')${noDialog ? " && !document.querySelector('[role=dialog]')" : ''}`
      )
    await waitFor('the window to load', () => ready(false), LAUNCH_TIMEOUT_MS, gone)
    if (!keepWizard) {
      const before = await evaluate(PAGE_PORT, 'performance.timeOrigin')
      await evaluate(PAGE_PORT, "localStorage.setItem('autotape-onboarding-done','1'); setTimeout(() => location.reload(), 0); true")
      await waitFor(
        'the app after skipping setup',
        async () => (await evaluate(PAGE_PORT, 'performance.timeOrigin')) !== before && (await ready(true)),
        LAUNCH_TIMEOUT_MS,
        gone
      )
    }
  } catch (e) {
    killTree(child.pid)
    rmSync(STATE, { force: true })
    throw e
  }
  console.log(`launched PID ${child.pid}`)
  console.log(`profile ${PROFILE}`)
  await status()
}

function killTree(pid) {
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 15000 })
  } catch {
    /* already gone */
  }
}

async function stop() {
  const st = readState()
  if (isOurApp(st.pid)) {
    killTree(st.pid)
    console.log(`stopped PID ${st.pid} and its children`)
  } else if (st.pid) {
    console.log(`PID ${st.pid} is not running Electron any more (exited, or reused by another program); nothing killed`)
  } else console.log('not running')
  rmSync(STATE, { force: true })
  await sleep(1500)
  // The repo path goes in through an environment variable, never into the script text, so
  // quotes or wildcards in it can't change the command.
  const ps =
    "$repo = $env:AUTOTAPE_REPO.TrimEnd('\\') + '\\'; " +
    'Get-CimInstance Win32_Process | ForEach-Object { ' +
    "$fromRepo = $_.ExecutablePath -and $_.ExecutablePath.StartsWith($repo, 'OrdinalIgnoreCase'); " +
    "if ($fromRepo) { 'repo  ' + $_.ProcessId + ' ' + $_.Name + ' ' + $_.CommandLine } " +
    "elseif ($_.Name -match '^(GsmtcHelper|ffmpeg)\\.exe$') { 'other ' + $_.ProcessId + ' ' + $_.Name + ' ' + $_.ExecutablePath } }"
  let left
  try {
    left = execFileSync('powershell', ['-NoProfile', '-Command', ps], {
      encoding: 'utf8',
      timeout: 30000,
      env: { ...process.env, AUTOTAPE_REPO: REPO }
    }).trim()
  } catch (e) {
    return console.log(`leftover check failed (${e.message.split('\n')[0]}); check Task Manager for electron.exe`)
  }
  if (!left) return console.log('no leftover processes')
  console.log(
    "still running ('repo' = started from this checkout; 'other' = GsmtcHelper/ffmpeg from elsewhere, likely not ours):\n" + left
  )
}

async function status() {
  const st = readState()
  if (!isOurApp(st.pid)) return console.log('not running')
  const info = await evaluate(
    MAIN_PORT,
    "(() => { const { app, BrowserWindow } = process.mainModule.require('electron'); const w = BrowserWindow.getAllWindows()[0]; return { userData: app.getPath('userData'), content: w && w.getContentBounds(), min: w && w.getMinimumSize() } })()"
  )
  console.log(JSON.stringify({ pid: st.pid, ...info }, null, 1))
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2)
  switch (cmd) {
    case 'launch':
      return launch(rest)
    case 'eval':
      return console.log(JSON.stringify(await evaluate(PAGE_PORT, rest.join(' ')) ?? null, null, 1))
    case 'main':
      return console.log(JSON.stringify(await evaluate(MAIN_PORT, rest.join(' ')) ?? null, null, 1))
    case 'click': {
      const sel = JSON.stringify(rest.join(' '))
      const r = await evaluate(PAGE_PORT, `(() => { const el = document.querySelector(${sel}); if (!el) return null; el.click(); return true })()`)
      if (!r) fail(`no element matches ${sel}`)
      return console.log(`clicked ${sel}`)
    }
    case 'size': {
      const [w, h] = rest.map(Number)
      const ok = (n) => Number.isInteger(n) && n > 0 && n <= 20000
      if (!ok(w) || !ok(h)) fail('usage: size W H  (whole numbers, 1-20000)')
      const got = await evaluate(
        MAIN_PORT,
        `(async () => { const w = process.mainModule.require('electron').BrowserWindow.getAllWindows()[0]; w.setSize(${w}, ${h}); let last = ''; for (let i = 0; i < 20; i++) { await new Promise(r => setTimeout(r, 100)); const b = w.getContentBounds(); const now = b.width + 'x' + b.height; if (now === last) return [b.width, b.height]; last = now } const b = w.getContentBounds(); return [b.width, b.height] })()`
      )
      return console.log(`asked ${w}x${h}, got ${got[0]}x${got[1]}`)
    }
    case 'shot': {
      mkdirSync(SHOTS, { recursive: true })
      // Only a plain file name: no folders, so a name can't write outside SHOTS.
      const name = (rest[0] || `shot-${Date.now()}`).replace(/[^\w.-]/g, '_').replace(/^\.+/, '_')
      const file = join(SHOTS, `${name}.png`)
      const data = await cdp(PAGE_PORT, async (send) => (await send('Page.captureScreenshot', { format: 'png' })).data)
      writeFileSync(file, Buffer.from(data, 'base64'))
      return console.log(`screenshot: ${file}`)
    }
    case 'status':
      return status()
    case 'stop':
      return stop()
    default:
      console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(0, 16).join('\n'))
  }
}

try {
  await main()
  process.exit(0)
} catch (e) {
  console.error('ERROR:', e instanceof DriverError ? e.message : e.stack || e)
  process.exit(1)
}

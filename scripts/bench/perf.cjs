/**
 * CPU / rendering benchmark for the BUILT app (out/main/index.js — run `pnpm build` first).
 *
 * Every run uses a throwaway profile (--user-data-dir) and a throwaway output folder, so it
 * never touches real settings, recordings or music. It launches the app, optionally starts a
 * recording and fills the list, waits for things to settle, then samples for N seconds:
 *   - CPU % of one core, per process type (from Electron's app.getAppMetrics())
 *   - main-thread time per second (Chromium's Performance.getMetrics: task / script /
 *     layout / style) and how many layouts + style recalcs happen per second
 *
 *   node scripts/bench/perf.cjs [--repeats 3] [--seconds 12] [--only rec-cassette,rec-vinyl]
 *                               [--ablate]
 *
 * --ablate adds scenarios that switch individual animations off via injected CSS. The drop in
 * CPU against the matching normal scenario is what that animation costs — this is how the
 * "any running animation keeps the window redrawing every screen refresh" findings were made.
 *
 * Needs playwright-core, installed for the run-autotape-3000 skill:
 *   (cd .claude/skills/run-autotape-3000 && npm install)
 * Must run with ELECTRON_RUN_AS_NODE unset:  env -u ELECTRON_RUN_AS_NODE node scripts/bench/perf.cjs
 *
 * Notes: results depend on the display refresh rate (animations tick per frame, so a 144 Hz
 * screen costs more than 60 Hz) and on whether music is playing. Compare runs on the same
 * machine; medians of 3 repeats were stable to within ~0.3 points of CPU.
 */
'use strict'
const path = require('path')
const fs = require('fs')
const os = require('os')

const REPO = path.resolve(__dirname, '..', '..')
const { _electron } = require(path.join(REPO, '.claude/skills/run-autotape-3000/node_modules/playwright-core'))

function resolveElectronExe() {
  const flat = path.join(REPO, 'node_modules', 'electron', 'dist', 'electron.exe')
  if (fs.existsSync(flat)) return flat
  const pnpmDir = path.join(REPO, 'node_modules', '.pnpm')
  const match = fs.readdirSync(pnpmDir).find((e) => e.startsWith('electron@'))
  if (!match) throw new Error('electron.exe not found — run `pnpm install`')
  return path.join(pnpmDir, match, 'node_modules', 'electron', 'dist', 'electron.exe')
}
const exe = resolveElectronExe()
const MAIN = path.join(REPO, 'out', 'main', 'index.js')
if (!fs.existsSync(MAIN)) throw new Error(`${MAIN} missing — run \`pnpm build\` first`)

const argv = process.argv.slice(2)
const opt = (name, def) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : def }
// Clamp: a typo like --seconds 99999 must not turn into a multi-hour run.
const REPEATS = Math.min(20, Math.max(1, Number(opt('repeats', 3)) || 3))
const SECONDS = Math.min(120, Math.max(2, Number(opt('seconds', 12)) || 12))
const ONLY = (opt('only', '') || '').split(',').filter(Boolean)
const ABLATE = argv.includes('--ablate')

const NOANIM = '*,*::before,*::after{animation:none!important;transition:none!important}'
const base = [
  // The idle hint pulses ~8 s after launch and then stops, so "idle" settles for 10 s first.
  { name: 'idle-cassette', style: 'cassette', recording: false, entries: 0, settle: 10000 },
  { name: 'rec-cassette', style: 'cassette', recording: true, entries: 0 },
  { name: 'rec-cassette-500', style: 'cassette', recording: true, entries: 500 },
  { name: 'rec-vinyl', style: 'vinyl', recording: true, entries: 0 }
]
const ablations = [
  { name: 'idle-cassette-noanim', style: 'cassette', recording: false, entries: 0, settle: 10000, css: NOANIM },
  { name: 'rec-cassette-noanim', style: 'cassette', recording: true, entries: 0, css: NOANIM },
  { name: 'rec-cassette-noreels', style: 'cassette', recording: true, entries: 0, css: 'g[class*="vinyl-spin"]{animation:none!important}' },
  { name: 'rec-cassette-noring', style: 'cassette', recording: true, entries: 0, css: '[class*="record-halo"]{animation:none!important}' },
  { name: 'rec-vinyl-noanim', style: 'vinyl', recording: true, entries: 0, css: NOANIM }
]
const SCENARIOS = [...base, ...(ABLATE ? ablations : [])].filter((s) => !ONLY.length || ONLY.includes(s.name))
if (!SCENARIOS.length) throw new Error(`no scenario matches --only ${ONLY.join(',')}`)

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)] }

async function runOnce(sc) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'autotape-bench-ud-'))
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autotape-bench-out-'))
  // The app drops its in-progress capture files into the temp folder. Give this run its own, so
  // cleaning up afterwards can't touch capture files of a real Autotape running at the same time.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autotape-bench-tmp-'))
  let app
  try {
    app = await _electron.launch({
      executablePath: exe,
      args: [MAIN, `--user-data-dir=${userData}`],
      cwd: REPO,
      env: { ...process.env, TEMP: tmpDir, TMP: tmpDir }
    })
    const win = await app.firstWindow()
    await win.waitForLoadState('domcontentloaded')
    await win.evaluate(async ([style, dir]) => {
      localStorage.setItem('autotape-theme', 'dark')
      localStorage.setItem('autotape-record-style', style)
      localStorage.setItem('autotape-onboarding-done', '1')
      const s = await window.electronAPI.getSettings()
      await window.electronAPI.saveSettings({ ...s, outputDir: dir })
    }, [sc.style, outDir])
    await win.reload()
    await win.getByRole('button', { name: /start recording/i }).waitFor()

    if (sc.entries) {
      await app.evaluate(({ BrowserWindow }, n) => {
        const w = BrowserWindow.getAllWindows()[0]
        for (let i = 0; i < n; i++) {
          w.webContents.send('recorder:finished', {
            id: `bench-${i}`, artist: `Artist ${i}`, title: `Track number ${i}`, filePath: `C:\\bench\\t${i}.mp3`,
            durationSec: 120 + (i % 200), status: 'ok', startedAt: Date.now() - i * 1000
          })
        }
      }, sc.entries)
      await win.waitForTimeout(500)
    }
    if (sc.recording) await win.getByRole('button', { name: /start recording/i }).click()
    if (sc.css) await win.addStyleTag({ content: sc.css })
    await win.mouse.move(0, 0)
    await win.waitForTimeout(sc.settle || 3000)

    const cdp = await win.context().newCDPSession(win)
    await cdp.send('Performance.enable')
    const metric = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]))
    await app.evaluate(({ app: a }) => a.getAppMetrics()) // resets Electron's CPU counters
    const m0 = await metric()
    await win.waitForTimeout(SECONDS * 1000)
    const m1 = await metric()
    const procs = await app.evaluate(({ app: a }) => a.getAppMetrics().map((p) => ({ type: p.type, cpu: p.cpu.percentCPUUsage })))
    const cpu = (t) => procs.filter((p) => p.type === t).reduce((s, p) => s + p.cpu, 0)
    const d = (k) => (m1[k] - m0[k]) / SECONDS
    return {
      totalCpu: procs.reduce((s, p) => s + p.cpu, 0), rendererCpu: cpu('Tab'), gpuCpu: cpu('GPU'), mainCpu: cpu('Browser'),
      taskMs: d('TaskDuration') * 1000, scriptMs: d('ScriptDuration') * 1000, layoutMs: d('LayoutDuration') * 1000,
      styleMs: d('RecalcStyleDuration') * 1000, layoutsPerSec: d('LayoutCount'), styleRecalcsPerSec: d('RecalcStyleCount')
    }
  } finally {
    // `app` is unset if the launch itself threw; the temp folders are removed either way.
    if (app) await app.close().catch(() => {})
    fs.rmSync(userData, { recursive: true, force: true })
    fs.rmSync(outDir, { recursive: true, force: true })
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

;(async () => {
  const rows = []
  for (const sc of SCENARIOS) {
    const runs = []
    for (let i = 0; i < REPEATS; i++) runs.push(await runOnce(sc))
    const agg = {}
    for (const k of Object.keys(runs[0])) agg[k] = median(runs.map((r) => r[k]))
    rows.push({ scenario: sc.name, ...agg, spread: `${Math.min(...runs.map((r) => r.totalCpu)).toFixed(2)}–${Math.max(...runs.map((r) => r.totalCpu)).toFixed(2)}` })
  }
  const f = (n) => (typeof n === 'number' ? n.toFixed(2) : n)
  console.log(`medians of ${REPEATS} runs, ${SECONDS}s samples (CPU % of one core; ms = main-thread ms per second):`)
  console.log(['scenario', 'totalCPU%', '(min–max)', 'renderer%', 'gpu%', 'main%', 'scriptMs', 'layoutMs', 'styleMs', 'layouts/s'].join('\t'))
  for (const r of rows) console.log([r.scenario, f(r.totalCpu), r.spread, f(r.rendererCpu), f(r.gpuCpu), f(r.mainCpu), f(r.scriptMs), f(r.layoutMs), f(r.styleMs), f(r.layoutsPerSec)].join('\t'))
})().catch((e) => { console.error(e); process.exit(1) })

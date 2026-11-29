/**
 * A/B startup benchmark. Alternates launches between two BUILT copies of the app so machine
 * drift affects both equally, using a fresh throwaway profile for every launch.
 *
 * How to compare two builds:
 *   pnpm build && cp -r out out-a          # build A
 *   (change something) && pnpm build && cp -r out out-b   # build B
 *   env -u ELECTRON_RUN_AS_NODE node scripts/bench/ab-startup.cjs out-a out-b --pairs 15
 *   rm -rf out-a out-b
 *
 * Reports, per build, the median / p90 / min of:
 *   spawnToUi        process spawn -> first-run wizard (or main UI) visible, ms
 *   domContentLoaded renderer's DOMContentLoaded time, ms (bundle size shows up here)
 *
 * Needs playwright-core for the run-autotape-3000 skill (cd .claude/skills/run-autotape-3000 && npm install).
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

const [A, B] = [process.argv[2], process.argv[3]]
if (!A || !B) throw new Error('usage: ab-startup.cjs <buildDirA> <buildDirB> [--pairs 15]')
for (const d of [A, B]) {
  if (!fs.existsSync(path.join(REPO, d, 'main', 'index.js'))) throw new Error(`${d}/main/index.js not found`)
}
const pairsIdx = process.argv.indexOf('--pairs')
// Clamp so a typo can't make this run for hours.
const PAIRS = Math.min(60, Math.max(1, Number(pairsIdx >= 0 ? process.argv[pairsIdx + 1] : 15) || 15))

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)] }
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))] }

async function once(dir) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'autotape-ab-ud-'))
  const t0 = Date.now()
  const app = await _electron.launch({
    executablePath: exe,
    args: [path.join(REPO, dir, 'main/index.js'), `--user-data-dir=${userData}`],
    cwd: REPO
  })
  try {
    const win = await app.firstWindow()
    await win.waitForLoadState('domcontentloaded')
    const dcl = await win.evaluate(() => performance.getEntriesByType('navigation')[0].domContentLoadedEventEnd)
    await win.waitForSelector('[role="dialog"], button[aria-label="Start recording"]', { state: 'visible' })
    return { spawnToUi: Date.now() - t0, dcl }
  } finally {
    await app.close().catch(() => {})
    fs.rmSync(userData, { recursive: true, force: true })
  }
}

;(async () => {
  await once(A); await once(B) // warm both; not counted
  const r = { [A]: [], [B]: [] }
  for (let i = 0; i < PAIRS; i++) {
    for (const d of i % 2 === 0 ? [A, B] : [B, A]) r[d].push(await once(d)) // alternate who goes first
  }
  for (const d of [A, B]) {
    const ui = r[d].map((x) => x.spawnToUi), dcl = r[d].map((x) => x.dcl)
    console.log(JSON.stringify({
      build: d, pairs: PAIRS,
      spawnToUi: { median: median(ui), p90: pct(ui, 0.9), min: Math.min(...ui) },
      domContentLoaded: { median: +median(dcl).toFixed(1), p90: +pct(dcl, 0.9).toFixed(1), min: +Math.min(...dcl).toFixed(1) }
    }))
  }
})().catch((e) => { console.error(e); process.exit(1) })

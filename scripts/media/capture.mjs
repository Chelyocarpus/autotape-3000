/**
 * Takes the README's pictures from the real, built window and puts them in README.md.
 *
 *   pnpm media                       build the app, take every shot, rewrite README.md
 *   node scripts/media/capture.mjs   the same, without the build (it must be fresh: see checkBuildIsFresh)
 *   node scripts/media/capture.mjs --readme-only   rewrite README.md's blocks from the manifest, no capture
 *
 * How it works: fixtures.mjs makes a made-up library; host/main.cjs is a small Electron program that
 * opens out/renderer/index.html against a stand-in for the app's API, plays host/scenes.cjs and saves
 * raw PNGs; this file shrinks the PNGs, builds the GIFs with the ffmpeg that ships with the app, copies
 * the results into docs/media and rewrites the marked blocks in README.md.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { MEDIA_DIR, PLACEMENTS, SHOTS, WINDOW } from './manifest.mjs'
import { writeFixtures } from './fixtures.mjs'
import { applyMedia } from './readme.mjs'

const require = createRequire(import.meta.url)
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const README = join(ROOT, 'README.md')
const BUILT_WINDOW = join(ROOT, 'out', 'renderer', 'index.html')

/** Stills are taken at twice the pixel density so they stay sharp on high-DPI screens. */
const SCALE = 2
/** A picture or animation past this is a mistake (a runaway frame count, a wrong size), not a README asset. */
const MAX_PNG_BYTES = 1.5 * 1024 * 1024
const MAX_GIF_BYTES = 6 * 1024 * 1024
/** Overall cap for one attempt. A normal run takes about 15 seconds; the host also gives up after 45 seconds without progress. */
const HOST_TIMEOUT_MS = 180_000
/** A run that hangs is tried once more: Electron sometimes stalls at start-up, and a retry costs nothing (it only writes to a temp folder). */
const HOST_ATTEMPTS = 2

const shotsById = new Map(SHOTS.map((s) => [s.id, s]))

/** A failure with a message meant for the person running this. Thrown (not process.exit) so the temp folder is still cleaned up. */
class MediaError extends Error {}

function fail(message) {
  throw new MediaError(message)
}

/** Newest modification time under a folder, or 0 when it is missing. */
function newestMtime(dir) {
  if (!existsSync(dir)) return 0
  let newest = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    newest = Math.max(newest, entry.isDirectory() ? newestMtime(full) : statSync(full).mtimeMs)
  }
  return newest
}

/**
 * Stops a capture of an out-of-date build: pictures of yesterday's window in today's README are
 * worse than no update, and nothing else would notice.
 */
function checkBuildIsFresh() {
  if (!existsSync(BUILT_WINDOW)) fail('The window is not built yet. Run `pnpm build` first (or use `pnpm media`).')
  const built = statSync(BUILT_WINDOW).mtimeMs
  const sources = Math.max(
    newestMtime(join(ROOT, 'src', 'renderer')),
    newestMtime(join(ROOT, 'src', 'shared')),
    statSync(join(ROOT, 'electron.vite.config.mjs')).mtimeMs
  )
  if (sources > built) fail('out/renderer is older than the source. Run `pnpm build` first (or use `pnpm media`).')
}

function electronPath() {
  try {
    const path = require('electron')
    if (typeof path === 'string' && existsSync(path)) return path
  } catch {
    // fall through to the message below
  }
  fail('Electron is not installed. Run `node node_modules/electron/install.js`, then try again.')
}

/**
 * Runs the capture host and returns what it saved, or stops with its error.
 *
 * Robustness / pitfalls guarded against:
 * - A stalled window: the run is killed after HOST_TIMEOUT_MS (the host also has its own, shorter limit),
 *   and a run that stalled is tried once more in a clean folder.
 * - A real failure retried to no use: a scene that throws (exit code 1) is not retried; it would fail the
 *   same way, and the message is shown at once.
 */
function runHost(workDir, rawRoot) {
  // ELECTRON_RUN_AS_NODE would make electron.exe behave as plain Node and never open a window.
  const { ELECTRON_RUN_AS_NODE: _ignored, ...inherited } = process.env
  const electron = electronPath()

  for (let attempt = 1; attempt <= HOST_ATTEMPTS; attempt++) {
    // A fresh folder each time, so a stalled attempt can't leave half its pictures for the next one.
    const rawDir = join(rawRoot, `attempt-${attempt}`)
    mkdirSync(rawDir, { recursive: true })
    const result = spawnSync(electron, [join(ROOT, 'scripts', 'media', 'host', 'main.cjs')], {
      stdio: 'inherit',
      timeout: HOST_TIMEOUT_MS,
      env: {
        ...inherited,
        AUTOTAPE_MEDIA_WORK: workDir,
        AUTOTAPE_MEDIA_OUT: rawDir,
        AUTOTAPE_MEDIA_RENDERER: BUILT_WINDOW,
        AUTOTAPE_MEDIA_WIDTH: String(WINDOW.width),
        AUTOTAPE_MEDIA_HEIGHT: String(WINDOW.height),
        AUTOTAPE_MEDIA_SCALE: String(SCALE)
      }
    })
    if (result.status === 0) return { rawDir, ...JSON.parse(readFileSync(join(rawDir, 'result.json'), 'utf-8')) }

    // Exit code 2 is the host saying it stalled (its time limit, or a call that got no answer); a null status with an error is ours (killed after the timeout).
    const stalled = result.status === 2 || (result.status === null && result.error?.code === 'ETIMEDOUT')
    if (stalled && attempt < HOST_ATTEMPTS) {
      console.warn(`[media] The capture window stalled (attempt ${attempt} of ${HOST_ATTEMPTS}). Trying again.`)
      continue
    }
    if (stalled) fail(`The capture window stalled on every one of ${HOST_ATTEMPTS} attempts. Its output is above.`)
    if (result.error) fail(`The capture window could not run: ${result.error.message}`)
    fail(`The capture window stopped with exit code ${result.status}. Its output is above.`)
  }
  fail('The capture window did not finish')
}

/** A still, shrunk to a palette PNG. The result must be the size the host promised. */
async function encodePng(rawFile, finalFile) {
  const out = await sharp(rawFile)
    .png({ palette: true, quality: 90, effort: 10, compressionLevel: 9 })
    .toBuffer({ resolveWithObject: true })
  if (out.info.width !== WINDOW.width * SCALE || out.info.height !== WINDOW.height * SCALE) {
    throw new Error(`${finalFile}: encoded ${out.info.width}x${out.info.height}`)
  }
  if (out.data.length > MAX_PNG_BYTES) throw new Error(`${finalFile} is ${out.data.length} bytes, over the ${MAX_PNG_BYTES} limit`)
  writeFileSync(finalFile, out.data)
}

/** An animation: the frames the host took for it, each held as long as the scene said, one shared palette. */
function encodeGif(rawDir, frames, finalFile) {
  if (frames.length < 2) throw new Error(`${finalFile}: an animation needs at least two frames, got ${frames.length}`)
  const list = ['ffconcat version 1.0']
  for (const frame of frames) list.push(`file '${frame.file}'`, `duration ${(frame.ms / 1000).toFixed(3)}`)
  // ffmpeg ignores the last duration unless the file is named once more.
  list.push(`file '${frames[frames.length - 1].file}'`)
  writeFileSync(join(rawDir, 'frames.txt'), `${list.join('\n')}\n`)

  let ffmpeg
  try {
    ffmpeg = require('ffmpeg-static')
  } catch {
    ffmpeg = null
  }
  if (typeof ffmpeg !== 'string' || !existsSync(ffmpeg)) throw new MediaError('ffmpeg-static has no binary; run `pnpm install`')
  const run = spawnSync(
    ffmpeg,
    [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'concat', '-safe', '0', '-i', 'frames.txt',
      '-vf', `scale=${WINDOW.width}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=full[p];[b][p]paletteuse=dither=sierra2_4a`,
      '-fps_mode', 'vfr', '-loop', '0',
      finalFile
    ],
    { cwd: rawDir, encoding: 'utf-8', timeout: 120_000 }
  )
  if (run.error || run.status !== 0) throw new Error(`ffmpeg could not make the GIF: ${run.error?.message ?? run.stderr}`)
  const size = statSync(finalFile).size
  if (size === 0) throw new Error('ffmpeg wrote an empty GIF')
  if (size > MAX_GIF_BYTES) throw new Error(`The GIF is ${size} bytes, over the ${MAX_GIF_BYTES} limit`)
}

const sha = (file) => (existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null)

/**
 * Copies staged files into docs/media, touching only the ones whose bytes changed.
 *
 * Robustness / pitfalls guarded against (it overwrites files that are committed):
 * - A half-finished capture replacing good pictures: only called after every shot was captured and
 *   encoded in the staging folder, so the README never ends up with some old and some missing files.
 * - A crash while copying: each file is copied under a temporary name and renamed into place, so a
 *   picture is either the old file or the new one, never a torn one.
 * - Needless churn: a file with the same bytes is left alone, so an unchanged window makes no git diff.
 * - Files that are not ours: only names in the manifest are written; anything else in the folder stays.
 */
function publishMedia(stagedDir, files) {
  const target = join(ROOT, MEDIA_DIR)
  mkdirSync(target, { recursive: true })
  const changed = []
  for (const file of files) {
    const from = join(stagedDir, file)
    const to = join(target, file)
    if (sha(from) === sha(to)) continue
    const temp = `${to}.tmp`
    copyFileSync(from, temp)
    renameSync(temp, to)
    changed.push(file)
  }
  return changed
}

/**
 * Writes README.md only when the text changed.
 *
 * Robustness / pitfalls guarded against (it rewrites a committed file):
 * - Writing a README that does not match the manifest: the markers are checked before any capture
 *   starts (see main), so a bad marker stops the run before it changes anything.
 * - Overwriting someone's edit: the blocks are filled into the README as it is at this moment, not into
 *   the copy read minutes ago before the capture, so a prose edit made meanwhile survives.
 * - Needless churn: identical text is not written, so the file's timestamp and git status stay put.
 * - A crash while writing: written under a temporary name and renamed into place.
 */
function writeReadmeIfChanged() {
  const current = readFileSync(README, 'utf-8')
  const next = applyMedia(current, PLACEMENTS, shotsById, MEDIA_DIR)
  if (next === current) return false
  const temp = `${README}.tmp`
  writeFileSync(temp, next)
  renameSync(temp, README)
  return true
}

async function main() {
  const readmeOnly = process.argv.includes('--readme-only')
  // Checked now, so a broken marker stops the run before a capture is wasted. The text itself is built again at write time.
  applyMedia(readFileSync(README, 'utf-8'), PLACEMENTS, shotsById, MEDIA_DIR)

  if (readmeOnly) {
    console.log(writeReadmeIfChanged() ? '[media] README.md updated' : '[media] README.md already matches the manifest')
    return
  }

  checkBuildIsFresh()
  const workDir = mkdtempSync(join(tmpdir(), 'autotape-media-'))
  try {
    const rawDir = join(workDir, 'raw')
    const stagedDir = join(workDir, 'staged')
    mkdirSync(rawDir)
    mkdirSync(stagedDir)

    writeFileSync(join(workDir, 'fixtures.json'), JSON.stringify(writeFixtures(workDir, join(ROOT, 'changelog.md'))))
    console.log('[media] Taking the pictures...')
    const { rawDir: capturedDir, shots, frames } = runHost(workDir, rawDir)

    for (const shot of SHOTS) {
      const staged = join(stagedDir, shot.file)
      if (shot.kind === 'png') {
        const taken = shots.find((s) => s.id === shot.id)
        if (!taken) throw new Error(`The window took no picture for "${shot.id}"`)
        await encodePng(join(capturedDir, taken.file), staged)
      } else {
        encodeGif(capturedDir, frames.filter((f) => f.id === shot.id), staged)
      }
    }

    const changed = publishMedia(stagedDir, SHOTS.map((s) => s.file))
    const readmeChanged = writeReadmeIfChanged()
    console.log(changed.length ? `[media] Updated: ${changed.join(', ')}` : '[media] Pictures are unchanged')
    console.log(readmeChanged ? '[media] README.md updated' : '[media] README.md already matches the manifest')
  } finally {
    // AUTOTAPE_MEDIA_KEEP=1 keeps the raw captures, to see what the window actually showed.
    if (process.env.AUTOTAPE_MEDIA_KEEP) console.log(`[media] Kept ${workDir}`)
    else {
      // Best effort: a folder Windows still holds open must not hide the real error with its own.
      try {
        rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      } catch (err) {
        console.warn(`[media] Could not remove ${workDir}: ${err.message}`)
      }
    }
  }
}

main().catch((err) => {
  console.error(`\n[media] ${err instanceof MediaError ? err.message : err && err.stack ? err.stack : String(err)}`)
  process.exitCode = 1
})

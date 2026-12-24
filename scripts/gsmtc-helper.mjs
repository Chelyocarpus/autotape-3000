/**
 * Builds the player helper (native/gsmtc-helper → resources/gsmtc-helper) and tells whether the built
 * one is still current. The app starts with an old helper without complaint and only lacks what is new
 * in it, so electron.vite.config.ts prints the warning from here whenever the app is started or built.
 *
 * Usage:
 *   node scripts/gsmtc-helper.mjs build    build the helper (pnpm build:gsmtc-helper)
 *   node scripts/gsmtc-helper.mjs check    exit code 1 with a message when it has to be built
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SOURCE_DIR = join('native', 'gsmtc-helper')
const OUTPUT_DIR = join('resources', 'gsmtc-helper')
/** What the helper was built from. Not shipped: electron-builder.yml packs only the exe. */
const STAMP_FILE = 'built-from.json'
const PUBLISH_ARGS = ['publish', SOURCE_DIR, '-c', 'Release', '-r', 'win-x64', '--self-contained', 'true', '-p:PublishSingleFile=true', '-o', OUTPUT_DIR]

const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const exePath = (root) => join(root, OUTPUT_DIR, 'GsmtcHelper.exe')
const stampPath = (root) => join(root, OUTPUT_DIR, STAMP_FILE)

/** Everything the build can read, as paths inside `dir`. bin and obj are what it writes. */
function sourceFiles(dir, folder = '') {
  return readdirSync(join(dir, folder), { withFileTypes: true })
    .flatMap((e) => {
      const path = folder ? `${folder}/${e.name}` : e.name
      if (e.isDirectory()) return folder === '' && (e.name === 'bin' || e.name === 'obj') ? [] : sourceFiles(dir, path)
      return e.isFile() && !e.name.endsWith('.user') ? [path] : []
    })
    .sort()
}

/**
 * A fingerprint of the helper's source files. It uses their text, not their dates: switching branches
 * changes dates, and so can Git's line endings change the bytes, without changing the helper.
 */
export function sourceHash(root) {
  const dir = join(root, SOURCE_DIR)
  const files = sourceFiles(dir)
  if (files.length === 0) throw new Error(`no source files in ${dir}`)
  const parts = files.map((name) => [name, readFileSync(join(dir, name), 'utf8').replace(/\r\n/g, '\n')])
  return sha256(JSON.stringify([PUBLISH_ARGS, parts]))
}

/** 'current', 'outdated', 'missing', or 'unknown' when nothing says what the helper was built from. */
export function helperState(root) {
  if (!existsSync(exePath(root))) return 'missing'
  let stamp
  try {
    stamp = JSON.parse(readFileSync(stampPath(root), 'utf8'))
  } catch {
    return 'unknown'
  }
  // Another exe than the one the stamp was written for, for example from a plain `dotnet publish`.
  if (stamp?.exe !== sha256(readFileSync(exePath(root)))) return 'unknown'
  return stamp.source === sourceHash(root) ? 'current' : 'outdated'
}

const WARNINGS = {
  missing: 'The player helper is not built, so Autotape cannot see what is playing.',
  outdated: 'The player helper is older than its source code. Covers, song lengths or other things can be missing.',
  unknown: 'The player helper may be outdated: nothing says which source code it was built from.'
}

/** What to tell the developer, or null when the helper is current. Never throws: a check must not stop a build. */
export function helperWarning(root) {
  try {
    const state = helperState(root)
    return state === 'current' ? null : `${WARNINGS[state]}\nClose Autotape and run: pnpm build:gsmtc-helper`
  } catch (err) {
    return `Could not check the player helper: ${err.message}`
  }
}

/** Windows does not let a running program be overwritten. */
function inUse(path) {
  if (!existsSync(path)) return false
  try {
    closeSync(openSync(path, 'r+'))
    return false
  } catch (err) {
    return err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES'
  }
}

const publish = (root) => spawnSync('dotnet', PUBLISH_ARGS, { cwd: root, stdio: 'inherit' })

/**
 * Build the helper and note what it was built from. Returns an error message, or null when it worked.
 *
 * Robustness / pitfalls guarded against:
 * - A failed build that still counts as current: the old stamp is removed before the build and the new
 *   one written only after it succeeded and the exe is there, so an interrupted build reads "unknown".
 * - Source files edited while it builds: they are read before the build, so the helper then counts as
 *   outdated, never as current by mistake.
 * - A helper in use: Windows would fail the build after ten retries. That is found out first, and the
 *   helper and its stamp stay as they were. (An app started after this makes the build fail as usual.)
 * - A missing .NET SDK: reported by name. The helper that is there stays, but reads "unknown".
 */
export function buildHelper(root, run = publish) {
  if (inUse(exePath(root))) return 'The player helper is in use. Close Autotape and try again.'
  const source = sourceHash(root)
  rmSync(stampPath(root), { force: true })
  const result = run(root)
  if (result.error?.code === 'ENOENT') return 'dotnet was not found. Building the helper needs the .NET SDK 9 or newer.'
  if (result.error) return `dotnet could not be started: ${result.error.message}`
  if (result.status !== 0) return `dotnet publish failed (exit code ${result.status ?? result.signal}).`
  if (!existsSync(exePath(root))) return `dotnet publish made no ${exePath(root)}.`
  writeFileSync(stampPath(root), `${JSON.stringify({ source, exe: sha256(readFileSync(exePath(root))) }, null, 2)}\n`)
  return null
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const command = process.argv[2]
  if (command !== 'build' && command !== 'check') {
    console.error('Usage: node scripts/gsmtc-helper.mjs build|check')
    process.exit(2)
  }
  const problem = command === 'build' ? buildHelper(root) : helperWarning(root)
  if (problem) console.error(problem)
  process.exit(problem ? 1 : 0)
}

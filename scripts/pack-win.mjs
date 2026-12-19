/**
 * Turns the unpacked Windows app (dist/win-unpacked, made by `electron-builder --win`) into what
 * gets published: the installer, the portable zip and the update packages, with Velopack's `vpk`.
 *
 * Usage:
 *   node scripts/pack-win.mjs                    pack the version in package.json into dist/velopack
 *   node scripts/pack-win.mjs --fetch-previous   first download the last published release, so the
 *                                                new version also gets a delta package (a small update
 *                                                for people on that release). Needs network access.
 *
 * Robustness / pitfalls guarded against:
 * - Packing a stale or missing build: the unpacked folder, its exe and the player helper must exist,
 *   and the app must have been built after the last change to package.json (a version bump made after
 *   the build would put the new version on an app that still reports the old one). Otherwise the
 *   script stops with a message instead of packing a mismatch.
 * - Version drift: the version comes from package.json, the same value app.getVersion() reports, so
 *   the packaged version and the one the running app compares against can't differ.
 * - Silent failure: every step's exit code is checked, and the first failure stops the script with
 *   a non-zero exit, so a release is never uploaded from a half-finished pack.
 * - Wrong architecture: --runtime win-x64 is passed, because vpk otherwise packs for x86.
 * - Tool version drift: `dotnet tool restore` installs the vpk version pinned in dotnet-tools.json,
 *   which must match the velopack package in package.json.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

const PACK_ID = 'Autotape3000'
const MAIN_EXE = 'Autotape3000.exe'
const packDir = join(root, 'dist', 'win-unpacked')
const outputDir = join(root, 'dist', 'velopack')

function run(args) {
  console.log(`> dotnet ${args.join(' ')}`)
  const result = spawnSync('dotnet', args, { cwd: root, stdio: 'inherit' })
  if (result.error || result.status !== 0) {
    console.error(`\nFailed: dotnet ${args[0]} ${args[1] ?? ''} (${result.error?.message ?? `exit code ${result.status}`})`)
    process.exit(result.status || 1)
  }
}

if (!existsSync(join(packDir, MAIN_EXE))) {
  console.error(`Nothing to pack: ${join(packDir, MAIN_EXE)} does not exist. Run "pnpm build" and "electron-builder --win" first.`)
  process.exit(1)
}

const helperExe = join(packDir, 'resources', 'gsmtc-helper', 'GsmtcHelper.exe')
if (!existsSync(helperExe)) {
  console.error(`Nothing to pack: ${helperExe} does not exist. Run "pnpm build:gsmtc-helper", then "pnpm build" and "electron-builder --win".`)
  process.exit(1)
}
const builtAsar = join(packDir, 'resources', 'app.asar')
if (!existsSync(builtAsar) || statSync(join(root, 'package.json')).mtimeMs > statSync(builtAsar).mtimeMs) {
  console.error('The unpacked app is older than package.json (or has no app.asar). Rebuild it first: "pnpm build" and "electron-builder --win".')
  process.exit(1)
}

run(['tool', 'restore'])

if (process.argv.includes('--fetch-previous')) {
  run(['vpk', 'download', 'github', '--repoUrl', pkg.homepage, '--outputDir', outputDir])
}

run([
  'vpk', 'pack',
  '--packId', PACK_ID,
  '--packVersion', pkg.version,
  '--runtime', 'win-x64', // without it vpk assumes x86; Electron and the GSMTC helper are x64 only
  '--packDir', packDir,
  '--mainExe', MAIN_EXE,
  '--packTitle', 'Autotape 3000',
  '--packAuthors', pkg.author,
  '--icon', join(root, 'build', 'icon.ico'),
  '--outputDir', outputDir
])

console.log(`\nPackages for v${pkg.version} are in ${outputDir}`)

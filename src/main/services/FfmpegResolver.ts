import { execFile, spawnSync } from 'child_process'
import { existsSync, realpathSync } from 'fs'
import { dirname, join } from 'path'
import { app } from 'electron'
import ffmpegStatic from 'ffmpeg-static'
import { log, logError, logWarn } from './log'

// In a packaged Electron app the binary lives inside app.asar which cannot be
// executed. The binary is physically in app.asar.unpacked due to asarUnpack
// config, so we remap the path. In dev, no remapping needed.
// realpathSync resolves any symlinks/hardlinks in pnpm's store so the OS loader
// receives the real physical path.
function _resolveBundledPath(raw: string): string {
  const remapped = app.isPackaged ? raw.replace('app.asar', 'app.asar.unpacked') : raw
  try {
    return realpathSync(remapped)
  } catch {
    return remapped
  }
}

// ffmpeg-static exports null on a platform it ships no binary for (it covers Windows x64 and ia32
// only, so an arm64 build gets null). null is kept as null: it means "there is no bundled binary",
// and detection skips the bundled candidate instead of probing or running anything for it.
const _bundledFfmpegPath: string | null = ffmpegStatic ? _resolveBundledPath(ffmpegStatic) : null

/**
 * What to hand back when no working ffmpeg exists at all (callers need a string to spawn).
 * The bundled path when there is one, so a deleted or broken bundled binary fails exactly as before.
 *
 * Robustness / pitfalls guarded against:
 * - An empty string: spawn('') and execFile('') throw synchronously (ERR_INVALID_ARG_VALUE), which
 *   would bypass the async 'error' handling every caller has for a missing binary.
 * - A planted executable: with no bundled binary, the path returned here must never be one a
 *   user or another program can put a file at. It contains `<` and `>`, characters Windows does not
 *   allow in a file or folder name, so nothing can exist there (creating a folder with that name
 *   fails with EINVAL) and a spawn gives the same async ENOENT as a deleted binary. This holds
 *   wherever the app is installed, so it does not depend on who may write to that folder.
 *   Detection also never probes it (see _bundledFfmpegPath); it is only ever returned.
 */
const _fallbackFfmpegPath: string =
  _bundledFfmpegPath ?? join(process.resourcesPath ?? dirname(process.execPath), '<ffmpeg-not-bundled>', 'ffmpeg.exe')

/** Explicitly configured path from user settings. null means auto-detect. */
let _overridePath: string | null = null

/** Cached result of the last auto-detection run. null means not yet detected. */
let _detectedPath: string | null = null

/** The detection currently in flight, shared by every caller so it only runs once. */
let _detectPromise: Promise<string> | null = null

/** Bumped whenever the answer is invalidated (override changed, forced re-detect), so a
 *  detection that finishes late can tell it is stale and must not be cached. */
let _generation = 0

/**
 * Set or clear the user-supplied ffmpeg path from settings.
 * Passing null or empty string re-enables auto-detection.
 * Clears the auto-detect cache so the next call to getFfmpegPath()
 * will re-run detection when no override is provided.
 */
export function setFfmpegOverride(path: string | null): void {
  _overridePath = path?.trim() || null
  _detectedPath = null
  _detectPromise = null
  _generation++
}

/**
 * Return the ffmpeg binary path to use, without ever waiting on a process.
 * Priority: user override → cached auto-detect → the bundled binary, used optimistically
 * while a background check confirms it (the check replaces this guess for later calls if
 * the bundled binary turns out to be unusable and a system ffmpeg works instead).
 *
 * Robustness / pitfalls guarded against:
 * - Never spawns a process on the caller's thread when the bundled file exists. This is
 *   called from the Electron main thread; the old synchronous probe could block it for up
 *   to 5 s + 3 s + 5 s (a first launch of ffmpeg.exe can be very slow while Windows scans
 *   it), which froze the app while its window was still trying to appear.
 * - When the bundled file does not exist at all there is nothing to guess with, so it falls
 *   back to a synchronous search of the system PATH (bounded by its own timeouts) — the only
 *   case where blocking is unavoidable, and it is cached after the first call.
 * - The background check is deduplicated (see resolveFfmpegPath), so repeated calls before
 *   it finishes never start a second one.
 */
export function getFfmpegPath(): string {
  if (_overridePath) return _overridePath
  if (_detectedPath !== null) return _detectedPath
  if (_bundledFfmpegPath && existsSync(_bundledFfmpegPath)) {
    void resolveFfmpegPath()
    return _bundledFfmpegPath
  }
  return (_detectedPath = _runDetection())
}

/**
 * Resolve the ffmpeg path with a real check, off the main thread. Prefer this over
 * getFfmpegPath() anywhere that can await — it never returns an unverified guess.
 *
 * Robustness / pitfalls guarded against:
 * - Concurrent callers share one in-flight detection instead of each spawning their own.
 * - A result that arrives after the user changed the override, or after a forced
 *   re-detect, is stale: it is not cached, and a newer override wins over it.
 * - Every probe has an explicit timeout (PROBE_TIMEOUT_MS / WHERE_TIMEOUT_MS), and the
 *   candidate list is fixed (bundled, then the first `where` hit), so a bad machine cannot
 *   make detection run away.
 * - Never rejects: if nothing works it logs a warning and resolves to the bundled path,
 *   exactly like the old synchronous version, so callers keep a single failure mode.
 */
export function resolveFfmpegPath(): Promise<string> {
  if (_overridePath) return Promise.resolve(_overridePath)
  if (_detectedPath !== null) return Promise.resolve(_detectedPath)
  if (_detectPromise) return _detectPromise

  const generation = _generation
  const run: Promise<string> = _runDetectionAsync()
    .catch((err: unknown) => {
      logError('[FfmpegResolver] detection failed unexpectedly', err)
      return _fallbackFfmpegPath
    })
    .then((found) => {
      if (generation !== _generation) return _overridePath ?? found // stale: don't cache
      _detectedPath = found
      return found
    })
    .finally(() => {
      if (_detectPromise === run) _detectPromise = null
    })
  _detectPromise = run
  return run
}

/**
 * Force a fresh auto-detection run, bypassing the cache, and return the result.
 * Does NOT apply or clear the user override — call setFfmpegOverride(null) first
 * if you want to discard a previous override.
 */
export function redetectFfmpegPath(): Promise<string> {
  _detectedPath = null
  _detectPromise = null
  _generation++
  return resolveFfmpegPath()
}

function _probeExecutable(exePath: string): boolean {
  if (!existsSync(exePath)) return false
  // On Windows, Node's libuv can fail with EFTYPE (ERROR_BAD_EXE_FORMAT) when
  // spawning directly from pnpm's hardlinked store. Routing through cmd.exe via
  // shell:true lets the OS loader resolve the binary correctly.
  const probe = spawnSync(exePath, ['-version'], {
    windowsHide: true,
    timeout: 5_000,
    shell: process.platform === 'win32'
  })
  if (probe.error || probe.status !== 0) {
    const reason = probe.error?.message ?? `exit ${probe.status}`
    logWarn(`[FfmpegResolver] probe failed for "${exePath}": ${reason}`)
    return false
  }
  return true
}

/** Longest a single "is this ffmpeg usable?" check may take. */
const PROBE_TIMEOUT_MS = 5_000
/** Longest the system PATH lookup may take. */
const WHERE_TIMEOUT_MS = 3_000

/** Run a command without blocking; resolves (never rejects) with success + stdout. */
function _execAsync(
  command: string,
  args: string[],
  timeout: number,
  viaShell: boolean
): Promise<{ ok: boolean; stdout: string; reason: string }> {
  return new Promise((resolve) => {
    // With a shell the command is joined into one string, so quote it: a path with spaces
    // (C:\Users\Some One\...) would otherwise be split at the space and never run.
    const cmd = viaShell ? `"${command}"` : command
    execFile(cmd, args, { windowsHide: true, timeout, shell: viaShell, encoding: 'utf8' }, (err, stdout) => {
      resolve({ ok: !err, stdout: String(stdout ?? ''), reason: err?.message ?? '' })
    })
  })
}

async function _probeExecutableAsync(exePath: string): Promise<boolean> {
  if (!existsSync(exePath)) return false
  // Same EFTYPE workaround as the synchronous probe: route through cmd.exe on Windows.
  const result = await _execAsync(exePath, ['-version'], PROBE_TIMEOUT_MS, process.platform === 'win32')
  if (!result.ok) {
    logWarn(`[FfmpegResolver] probe failed for "${exePath}": ${result.reason}`)
    return false
  }
  return true
}

async function _runDetectionAsync(): Promise<string> {
  if (_bundledFfmpegPath && (await _probeExecutableAsync(_bundledFfmpegPath))) {
    log(`[FfmpegResolver] using bundled ffmpeg: ${_bundledFfmpegPath}`)
    return _bundledFfmpegPath
  }

  log(`[FfmpegResolver] bundled ffmpeg not usable, searching system PATH`)
  const whichCmd = process.platform === 'win32' ? 'where.exe' : 'which'
  const where = await _execAsync(whichCmd, ['ffmpeg'], WHERE_TIMEOUT_MS, false)
  if (where.ok) {
    const first = where.stdout.trim().split(/\r?\n/)[0]?.trim()
    if (first && (await _probeExecutableAsync(first))) {
      log(`[FfmpegResolver] using system ffmpeg: ${first}`)
      return first
    }
  }

  logError('[FfmpegResolver] no working ffmpeg found. Audio recording will fail. Install ffmpeg and add it to PATH, or set a custom path in Settings.')
  return _fallbackFfmpegPath
}

/** Synchronous detection — only used when the bundled file does not exist (see getFfmpegPath). */
function _runDetection(): string {
  if (_bundledFfmpegPath && _probeExecutable(_bundledFfmpegPath)) {
    log(`[FfmpegResolver] using bundled ffmpeg: ${_bundledFfmpegPath}`)
    return _bundledFfmpegPath
  }

  log(`[FfmpegResolver] bundled ffmpeg not usable, searching system PATH`)

  // On Windows, use where.exe. On other platforms, try 'which'.
  const whichCmd = process.platform === 'win32' ? 'where.exe' : 'which'
  const where = spawnSync(whichCmd, ['ffmpeg'], {
    encoding: 'utf8',
    timeout: 3_000,
    windowsHide: true
  })
  if (!where.error && typeof where.stdout === 'string') {
    const first = where.stdout.trim().split(/\r?\n/)[0]?.trim()
    if (first && _probeExecutable(first)) {
      log(`[FfmpegResolver] using system ffmpeg: ${first}`)
      return first
    }
  }

  logError('[FfmpegResolver] no working ffmpeg found. Audio recording will fail. Install ffmpeg and add it to PATH, or set a custom path in Settings.')
  return _fallbackFfmpegPath
}

import { lstatSync, readdirSync, unlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { log, logWarn } from './log'

/**
 * Cover art is written to the temp folder by scripts/gsmtc.ps1 as `autotape_art_<16 hex>.<ext>`
 * (older builds used 8 hex), plus `autotape_art_cache.json` and, for a moment while a file is being
 * written, `<name>.<8 hex>.part`. Nothing else removed them, so they piled up.
 */
const ART_FILE = /^autotape_art_[0-9a-f]{8,16}\.(jpg|png|gif|webp)(\.[0-9a-f]{8}\.part)?$/
const ART_CACHE_FILE = 'autotape_art_cache.json'

/** Defensive cap on how many temp entries one sweep will look at. */
export const MAX_ART_SWEEP_ENTRIES = 5000
/** How often the running app looks for stale art. */
export const ART_PRUNE_INTERVAL_MS = 60 * 60 * 1000
/**
 * How long an unused cover stays. The script refreshes a file's time whenever it reuses it, and a
 * recording tags itself with a cover within minutes. The window is long so a player paused for a day
 * or two still has its cover when it resumes; a cover pruned past it is skipped, not an error
 * (MetadataTagger checks that the file exists).
 */
export const ART_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000

export interface ArtSweepResult {
  deleted: number
  /** Matching files that could not be deleted (in use, or no permission). */
  failed: number
  /** False when the entry cap or an unreadable folder stopped the sweep early. */
  complete: boolean
}

export interface ArtSweepOptions {
  /** Delete only files not modified for this long; 0 deletes every one. Must be a finite number >= 0. */
  olderThanMs: number
  /** Also delete autotape_art_cache.json. Only for startup: the running script rewrites it on every run. */
  removeCache?: boolean
  /** The folder to sweep. Defaults to os.tmpdir(), where the script writes. */
  dir?: string
  /** The clock, for tests. */
  now?: number
  /** Most entries to look at. Defaults to MAX_ART_SWEEP_ENTRIES; lower values are for tests. */
  maxEntries?: number
}

/**
 * Delete cover art the app left in the temp folder.
 *
 * Robustness / pitfalls guarded against:
 * - Deleting a file that is not ours: only names that match ART_FILE (or the cache file name) are
 *   considered, and only regular files, checked with lstat so a symlink or folder of that name is left.
 * - Deleting a cover still in use: unless olderThanMs is 0, a file must have gone unmodified that long
 *   (the script refreshes the time on reuse). olderThanMs 0 is for startup, before any recording holds
 *   a path. A bad value (NaN, negative, Infinity) deletes nothing and reports incomplete, rather than
 *   being read as "everything is old".
 * - A file that changes or vanishes between the check and the delete: unlink errors are counted, not
 *   thrown, and ENOENT (already gone) counts as done, so one file never aborts the rest.
 * - A huge or hostile temp folder: at most MAX_ART_SWEEP_ENTRIES entries are looked at; when the cap
 *   cuts the sweep short the result says `complete: false` so the next sweep finishes the job.
 * - An unreadable folder: reported as incomplete and logged, never thrown into app startup.
 * - Whether the delete took effect: `deleted` counts only unlinks that returned without error; a
 *   failure goes to `failed`.
 */
export function sweepArtworkTempFiles(options: ArtSweepOptions): ArtSweepResult {
  const result: ArtSweepResult = { deleted: 0, failed: 0, complete: true }
  const { olderThanMs, removeCache = false, dir = tmpdir(), now = Date.now() } = options
  const maxEntries = Math.min(MAX_ART_SWEEP_ENTRIES, Math.max(1, Math.floor(options.maxEntries ?? MAX_ART_SWEEP_ENTRIES)))

  if (!Number.isFinite(olderThanMs) || olderThanMs < 0) {
    logWarn(`[ArtworkTempCleanup] refusing to sweep with an invalid age: ${String(olderThanMs)}`)
    return { ...result, complete: false }
  }

  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch (err) {
    logWarn('[ArtworkTempCleanup] could not read the temp folder', err)
    return { ...result, complete: false }
  }
  if (entries.length > maxEntries) result.complete = false

  for (const name of entries.slice(0, maxEntries)) {
    const isArt = ART_FILE.test(name)
    if (!isArt && !(removeCache && name === ART_CACHE_FILE)) continue

    const path = join(dir, name)
    try {
      const stat = lstatSync(path)
      if (!stat.isFile()) continue
      // The cache is not a picture the app is showing, and startup is the only time it is removed.
      if (isArt && olderThanMs > 0 && now - stat.mtimeMs < olderThanMs) continue
      unlinkSync(path)
      result.deleted++
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
      result.failed++
    }
  }
  return result
}

/**
 * Sweep once now with olderThanMs 0 (startup), then keep pruning covers nobody has used for
 * ART_MAX_AGE_MS. Returns a function that stops the timer. The timer does not keep the app alive.
 *
 * Call it once, at startup, before anything can hold a cover path: the first sweep deletes every
 * cover that is there.
 */
export function startArtworkTempCleanup(dir?: string): () => void {
  const run = (options: ArtSweepOptions): void => {
    const r = sweepArtworkTempFiles({ ...options, dir })
    if (r.deleted > 0 || r.failed > 0 || !r.complete) {
      log(`[ArtworkTempCleanup] removed ${r.deleted} cover file(s), ${r.failed} could not be removed${r.complete ? '' : ', sweep incomplete'}`)
    }
  }
  run({ olderThanMs: 0, removeCache: true })
  const timer = setInterval(() => run({ olderThanMs: ART_MAX_AGE_MS }), ART_PRUNE_INTERVAL_MS)
  timer.unref()
  return () => clearInterval(timer)
}

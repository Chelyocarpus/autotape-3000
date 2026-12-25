import { existsSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { log, logError, logWarn } from './log'

/**
 * Max number of finalized MP3 recordings' lossless WAV sources retained at once.
 * WAV runs roughly 10 MB/min stereo, so this bounds worst-case temp-disk usage
 * to a few hundred MB while covering a realistic "just recorded, might still
 * retrim" window. Not user-configurable — see task scope.
 */
export const MAX_RETAINED_SOURCES = 12

/** A retained recording and the part of it that is in the saved file now. */
export interface LosslessSource {
  readonly path: string
  /** Second of the recording at which the file starts. Often minutes: the recorder was already waiting during the song before. */
  readonly startSec: number
  /** Second of the recording at which the file ends. Undefined: the file goes on to the recording's end. */
  readonly endSec?: number
}

/**
 * Maps a finalized MP3's output path to the still-lossless temp WAV it was
 * encoded from, so a retrim shortly afterward can re-encode from the WAV
 * instead of the already-lossy MP3 (avoiding a second lossy generation).
 * Keyed by output path (not recording id, which is Date.now()-based and can
 * collide across rapid finalizes) — this is also what retrimFile already
 * receives, so it's the natural lookup key.
 *
 * Robustness / pitfalls guarded against:
 * - Re-registering the same output path (e.g. a rare finalize collision)
 *   deletes the previous entry's now-orphaned file before overwriting it,
 *   instead of leaking it untracked on disk. Re-registering with the SAME
 *   tmpWavPath is a no-op delete-wise — it would otherwise unlink the file
 *   out from under the very entry being (re-)registered.
 * - Eviction and re-registration deletes are both best-effort: the underlying
 *   file may already be gone (deleted externally, or a double-eviction race)
 *   — unlinkSync failures are swallowed so one missing file never blocks a
 *   new recording from finalizing.
 * - Eviction runs in a loop bounded by strictly decreasing map size (not an
 *   unbounded scan), so a pathological cap value can't cause runaway cost.
 * - get() verifies the file still exists before returning it, self-healing
 *   the map if it was deleted externally (outside register()/evict()'s own
 *   bookkeeping) — otherwise a caller could be told a lossless source is
 *   available when reading it would actually fail.
 * - A trim reading the wrong part of the recording (#73): every entry says which part is in the file,
 *   and trimmed() narrows it after each trim.
 * - The same path saved again while a trim ran (#72): the file then holds the older recording, but the
 *   entry the newer one. trimmed() notices (compared by identity) and drops the entry, so the next trim
 *   reads the file itself, which is always the right audio.
 */
export class LosslessSourceCache {
  private static _map = new Map<string, LosslessSource>()

  /** `startSec` and `durationSec` are what the file was encoded with: the part of the WAV that is in it. */
  static register(outputFilePath: string, tmpWavPath: string, startSec: number, durationSec?: number): void {
    const existing = LosslessSourceCache._map.get(outputFilePath)?.path
    if (existing !== undefined && existing !== tmpWavPath) {
      try { unlinkSync(existing) } catch { /* best-effort — may already be gone */ }
    }
    // Delete-then-set moves this key to the end (most recent) of Map iteration
    // order, which the eviction loop below relies on for "oldest first".
    LosslessSourceCache._map.delete(outputFilePath)
    LosslessSourceCache._map.set(outputFilePath, {
      path: tmpWavPath,
      startSec,
      endSec: durationSec === undefined ? undefined : startSec + durationSec
    })

    while (LosslessSourceCache._map.size > MAX_RETAINED_SOURCES) {
      const oldestKey = LosslessSourceCache._map.keys().next().value
      if (oldestKey === undefined) break
      const oldestPath = LosslessSourceCache._map.get(oldestKey)?.path
      LosslessSourceCache._map.delete(oldestKey)
      if (oldestPath) {
        try { unlinkSync(oldestPath) } catch { /* best-effort — may already be gone */ }
        log(`[LosslessSourceCache] evicted retained source past cap: ${oldestPath}`)
      }
    }
  }

  /**
   * Returns the retained temp WAV and the part of it that is in the file, or null if none is retained — or if
   * one was retained but its file no longer exists on disk (in which case
   * the stale mapping is dropped so future calls don't keep reporting it).
   */
  static get(outputFilePath: string): LosslessSource | null {
    const source = LosslessSourceCache._map.get(outputFilePath)
    if (source === undefined) return null
    if (!existsSync(source.path)) {
      LosslessSourceCache._map.delete(outputFilePath)
      return null
    }
    return source
  }

  /**
   * The file was trimmed to `startSec`-`endSec` (its own seconds): the next trim counts from there.
   * `source` is the entry the trim used. If the path has another one by now, neither fits the file for sure.
   */
  static trimmed(outputFilePath: string, source: LosslessSource, startSec: number, endSec: number): void {
    if (LosslessSourceCache._map.get(outputFilePath) !== source) {
      LosslessSourceCache.evict(outputFilePath)
      return
    }
    LosslessSourceCache._map.set(outputFilePath, { path: source.path, ...partOf(source, startSec, endSec) })
  }

  /**
   * Removes the cache entry WITHOUT deleting its file — for when a caller
   * (e.g. a failed lossless-source retrim) determines the entry is no longer
   * usable but the underlying file's actual state is unknown/irrelevant to
   * the caller, so forcibly deleting it here would be presumptuous.
   */
  static evict(outputFilePath: string): void {
    LosslessSourceCache._map.delete(outputFilePath)
  }
}

/** Seconds of the file, as seconds of the recording. Never past the file's end: the next song can follow there. */
export function partOf(source: LosslessSource, startSec: number, endSec: number): { startSec: number; endSec: number } {
  return {
    startSec: source.startSec + startSec,
    endSec: Math.min(source.startSec + endSec, source.endSec ?? Infinity)
  }
}

/** Prefix/suffix identifying a capture temp WAV, matching AudioRecorder.start()'s naming. */
const ORPHAN_PREFIX = 'autotape_'
const ORPHAN_SUFFIX = '.wav'
/** Defensive cap on how many tmpdir entries a single sweep will process. */
export const MAX_SWEEP_ENTRIES = 5000
/** A file written to this recently can belong to an Autotape that is still running. */
export const SWEEP_MIN_AGE_MS = 10 * 60_000
/** `<wav>.keep` says that the WAV is the only copy of a song that could not be saved (see UnsavedRecordings). */
export const KEEP_MARK = '.keep'
const KEEP_MARKED_MS = 30 * 24 * 60 * 60_000

/**
 * Marks a temp WAV so that later starts leave it alone.
 *
 * Robustness / pitfalls guarded against:
 * - A mark that can't be written (full disk, no permission): logged, and false, so the caller doesn't promise
 *   that the file stays.
 * - Marking twice: the empty mark is written over itself.
 */
export function markKept(wavPath: string): boolean {
  try {
    writeFileSync(wavPath + KEEP_MARK, '')
    log(`[LosslessSourceCache] stays in the temp folder for 30 days: ${wavPath}`)
    return true
  } catch (err) {
    logError(`[LosslessSourceCache] could not mark ${wavPath}; a later start will delete it`, err)
    return false
  }
}

/**
 * Delete leftover autotape_*.wav temp files in os.tmpdir() from a prior
 * crashed/killed session. LosslessSourceCache's in-memory map resets on every
 * restart, so without this, temp WAVs from ungraceful shutdowns (the process
 * dying before a later finalize's eviction could reclaim them) accumulate
 * indefinitely across restarts.
 *
 * Robustness / pitfalls guarded against:
 * - Must run once at startup before any recording can register a real entry
 *   (call it from app.whenReady() before registerIpcHandlers()) — otherwise
 *   this could race with and delete a WAV an in-flight recording still owns.
 * - Only matches the exact autotape_*.wav naming AudioRecorder.start() uses,
 *   so it never touches unrelated files that happen to share the temp dir.
 * - Per-file deletion is best-effort (a file may be in use or already gone);
 *   one failure doesn't abort the sweep of the rest.
 * - A song that another Autotape is still saving: after its window is closed it can go on for a while, and the
 *   app can be started again meanwhile. Files written to in the last SWEEP_MIN_AGE_MS stay for a later start.
 * - The only copy of a song that could not be saved: a marked file stays for 30 days, then it and its mark go.
 *   A mark whose file is gone (saved after all, or taken by the user) goes at the next start.
 * - Directory listing is clamped to MAX_SWEEP_ENTRIES so an unexpectedly huge
 *   or adversarial tmpdir can't turn this into an unbounded scan.
 */
export function sweepOrphanedLosslessSources(now = Date.now()): void {
  const dir = tmpdir()
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch (err) {
    logWarn('[LosslessSourceCache] orphan sweep failed to read tmpdir', err)
    return
  }

  const marks = new Set(entries.filter((name) => name.startsWith(ORPHAN_PREFIX) && name.endsWith(ORPHAN_SUFFIX + KEEP_MARK)))
  for (const name of entries.slice(0, MAX_SWEEP_ENTRIES)) {
    if (!name.startsWith(ORPHAN_PREFIX) || !name.endsWith(ORPHAN_SUFFIX)) continue
    const path = join(dir, name)
    const marked = marks.has(name + KEEP_MARK)
    try {
      const age = now - statSync(path).mtimeMs
      // An age below zero is a clock that was set back. A marked file is safe from that; an unmarked one must
      // not stay for ever because of it.
      if (marked ? age < KEEP_MARKED_MS : age > -60_000 && age < SWEEP_MIN_AGE_MS) continue
      unlinkSync(path)
      if (marked) unlinkSync(path + KEEP_MARK)
    } catch {
      // best-effort — file may be in use or already gone
    }
  }
  const files = new Set(entries)
  for (const mark of [...marks].slice(0, MAX_SWEEP_ENTRIES)) {
    if (files.has(mark.slice(0, -KEEP_MARK.length))) continue
    try { unlinkSync(join(dir, mark)) } catch { /* the next start tries again */ }
  }
}

import { unlink } from 'fs/promises'
import { tmpdir } from 'os'
import { basename, dirname, resolve } from 'path'

/**
 * What happened to a temp WAV we tried to remove:
 * - 'removed': deleted now.
 * - 'gone': it was not there (already deleted, never written).
 * - 'left': still on disk (held open by a process that has not finished closing it, or not allowed).
 * - 'refused': not one of our temp recordings, so nothing was touched.
 */
export type TempRemoval = 'removed' | 'gone' | 'left' | 'refused'

export interface TempRemovalOptions {
  /** Tries before giving up; clamped to 1..MAX_ATTEMPTS. */
  attempts?: number
  /** Wait between tries in ms; clamped to MIN_DELAY_MS..MAX_DELAY_MS. */
  delayMs?: number
  /** For tests. */
  unlinkFile?: (path: string) => Promise<void>
  /** For tests. */
  wait?: (ms: number) => Promise<void>
  /** The folder the file must be in. Defaults to the system temp folder, where AudioRecorder writes. */
  tempDir?: string
}

const DEFAULT_ATTEMPTS = 6
const DEFAULT_DELAY_MS = 200
const MAX_ATTEMPTS = 10
const MIN_DELAY_MS = 10
const MAX_DELAY_MS = 1_000

/** The name AudioRecorder.start() gives its temp files: autotape_<uuid>.wav. */
const OWN_TEMP_WAV = /^autotape_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.wav$/i

/** Windows holds a file while a process still has it open; these are the codes that means. */
const BUSY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES'])

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, Math.floor(n)))

/**
 * Delete one of our temp recordings, trying again briefly while the process that wrote it is still
 * closing it. Never throws, never blocks the event loop (it waits on timers, not in a loop), and
 * never waits longer than MAX_ATTEMPTS x MAX_DELAY_MS.
 *
 * Robustness / pitfalls guarded against:
 * - Deleting a file that is not ours: the path must be named like AudioRecorder's temp files
 *   (autotape_<uuid>.wav) and sit directly in the temp folder (compared normalised and ignoring case).
 *   Anything else is refused untouched, so a wrong or empty path, or a file of that name that a user
 *   keeps elsewhere, can't be removed.
 * - A file still held by a dying ffmpeg (Windows refuses the delete with EBUSY/EPERM/EACCES): tried
 *   again after a short wait, for at most `attempts` tries. Any other error stops at once.
 * - Waiting forever: attempts and delay are clamped to fixed ceilings, whatever the caller passes.
 * - The file is already gone (a second discard, or a sweep got there first): counts as done, not as
 *   a failure.
 * - A delete that never succeeds: reported as 'left' so the caller can log it; the start-up sweep
 *   (sweepOrphanedLosslessSources) is the backstop for the file.
 */
export async function removeTempWav(path: string, options: TempRemovalOptions = {}): Promise<TempRemoval> {
  if (typeof path !== 'string' || !OWN_TEMP_WAV.test(basename(path))) return 'refused'
  const inTempDir = resolve(dirname(path)).toLowerCase() === resolve(options.tempDir ?? tmpdir()).toLowerCase()
  if (!inTempDir) return 'refused'
  const attempts = clamp(options.attempts ?? DEFAULT_ATTEMPTS, 1, MAX_ATTEMPTS)
  const delayMs = clamp(options.delayMs ?? DEFAULT_DELAY_MS, MIN_DELAY_MS, MAX_DELAY_MS)
  const unlinkFile = options.unlinkFile ?? unlink
  const wait = options.wait ?? sleep

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await unlinkFile(path)
      return 'removed'
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT') return 'gone'
      if (code === undefined || !BUSY_CODES.has(code)) return 'left'
      if (attempt < attempts) await wait(delayMs)
    }
  }
  return 'left'
}

import { win32 } from 'path'

/**
 * The audio files this app has itself saved during this session. File operations that arrive over
 * IPC (trim, read for the waveform) only act on these, so a compromised renderer can't aim them at
 * some other file on disk.
 *
 * The recording list isn't persisted across restarts, so neither is this: after a restart the UI
 * has nothing to trim either.
 *
 * Robustness / pitfalls guarded against:
 * - Spelling differences: Windows paths are case-insensitive and may mix `/` and `\` or contain
 *   `..`, so paths are resolved and lower-cased before they are stored or compared.
 * - Unbounded growth over a very long session: capped at MAX_TRACKED_RECORDINGS; the oldest are
 *   forgotten first (Set keeps insertion order).
 * - Non-string input from IPC: isKnownRecording() answers false rather than throwing.
 */
export const MAX_TRACKED_RECORDINGS = 5000

const known = new Set<string>()

function keyFor(filePath: string): string {
  return win32.resolve(filePath).toLowerCase()
}

export function registerRecording(filePath: string): void {
  if (typeof filePath !== 'string' || filePath === '') return
  const key = keyFor(filePath)
  known.delete(key) // re-adding moves it to the newest position
  known.add(key)
  while (known.size > MAX_TRACKED_RECORDINGS) {
    const oldest = known.values().next().value
    if (oldest === undefined) break
    known.delete(oldest)
  }
}

export function isKnownRecording(filePath: unknown): boolean {
  return typeof filePath === 'string' && filePath !== '' && known.has(keyFor(filePath))
}

/** For tests. */
export function clearRecordings(): void {
  known.clear()
}

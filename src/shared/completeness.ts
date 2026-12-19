/**
 * Whether a recording holds the whole song, worked out from numbers the app already has. Pure and
 * shared, so the recorder that saves the numbers and the list that reads them agree.
 */

/** Why a recording ended: the player moved on to another song, or something else stopped it. */
export type EndedBy = 'next-song' | 'stopped'

/** A gap at the end this small is timing noise (encoder padding, a song's silent tail), not missing audio. */
export const END_GAP_MIN_TOLERANCE_MS = 3_000
/** For a long song the tolerance grows to this share of its length. */
export const END_GAP_TOLERANCE_SHARE = 0.02

export interface EndAssessment {
  /** False when the song's length is unknown or unusable, so nothing can be said about the end. */
  checked: boolean
  /** How much of the song's end is missing; 0 when it is within tolerance or the end was not checked. */
  endedEarlyMs: number
}

function isUsableMs(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0
}

/**
 * Compare what was recorded with how long the song is.
 *
 * Robustness / pitfalls guarded against (it decides what the user is told about their music):
 * - A length the player never gave (absent, 0, NaN, negative): reported as not checked, never as
 *   complete. "Complete" must be earned by a length that the recording matches.
 * - Unusable recorded or missing-start values (NaN, negative): also not checked, so a bad number
 *   cannot turn into a confident label.
 * - Timing noise: a gap up to max(3 s, 2% of the song) counts as complete; a recording that ran a
 *   little past the song's length (negative gap) is complete too.
 * - A missing start counts as covered, so a song that began late and then ran to its end is not
 *   also reported as ending early.
 */
export function assessEnd(input: {
  songMs: number | undefined
  missingStartMs: number
  recordedMs: number
}): EndAssessment {
  const { songMs, missingStartMs, recordedMs } = input
  if (
    !isUsableMs(songMs) ||
    songMs <= 0 ||
    !isUsableMs(missingStartMs) ||
    !isUsableMs(recordedMs)
  ) {
    return { checked: false, endedEarlyMs: 0 }
  }
  const gapMs = songMs - (missingStartMs + recordedMs)
  const toleranceMs = Math.max(END_GAP_MIN_TOLERANCE_MS, songMs * END_GAP_TOLERANCE_SHARE)
  return { checked: true, endedEarlyMs: gapMs > toleranceMs ? gapMs : 0 }
}

/** The recording fields this reads; a RecordingEntry has all of them. */
export interface CompletenessFields {
  status: 'ok' | 'skipped' | 'error'
  startedLateSec?: number
  endedEarlySec?: number
  endedBy?: EndedBy
  songDurationSec?: number
}

export type CompletenessState = 'complete' | 'partial' | 'not-checked' | 'none'

export interface Completeness {
  /**
   * - 'complete': the song's length is known and the recording covers it
   * - 'partial': something is missing (see the fields below)
   * - 'not-checked': saved, but the player gave no length, so the end could not be judged
   * - 'none': there is no saved file to judge (skipped or failed)
   */
  state: CompletenessState
  /** The first part of the song is missing. */
  startedLateSec?: number
  /** The player moved to another song before this one ended. */
  skippedEarlySec?: number
  /** Recording stopped (stop button, pause, a problem) before the song ended. */
  cutOffSec?: number
}

/**
 * True when the song's length is a usable number, so its end could be checked. One rule for the
 * splitter's output, the mark and the log: a missing, zero, negative, NaN or infinite length is "unknown".
 */
export function hasKnownLength(entry: { songDurationSec?: number }): boolean {
  const sec = entry.songDurationSec
  return typeof sec === 'number' && Number.isFinite(sec) && sec > 0
}

/** What to tell the user about a row. A missing start is known even when the song's length is not. */
export function completenessOf(entry: CompletenessFields): Completeness {
  if (entry.status !== 'ok') return { state: 'none' }
  const out: Completeness = { state: 'complete' }
  if (entry.startedLateSec && entry.startedLateSec > 0) out.startedLateSec = entry.startedLateSec
  if (entry.endedEarlySec && entry.endedEarlySec > 0) {
    if (entry.endedBy === 'next-song') out.skippedEarlySec = entry.endedEarlySec
    else out.cutOffSec = entry.endedEarlySec
  }
  if (out.startedLateSec || out.skippedEarlySec || out.cutOffSec) {
    out.state = 'partial'
  } else if (!hasKnownLength(entry)) {
    out.state = 'not-checked'
  }
  return out
}

/** "1:30" for 90 seconds. */
export function formatMissing(sec: number): string {
  return `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`
}

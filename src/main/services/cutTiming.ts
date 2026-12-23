import { statSync } from 'fs'
import { DEFAULT_CUT_AFTER_BY_HAND_SEC, DEFAULT_CUT_AFTER_RAN_OUT_SEC, parseCutSec } from '../../shared/cutCalibration'

/**
 * Where two songs are cut apart. The player says when the new song began, but the sound follows
 * later, and how much later depends on how the old song ended: a song that played to its end is
 * played out from the player's buffer, one changed by hand is dropped at once. The two cut times are
 * settings (see shared/cutCalibration.ts for the defaults); the other numbers here come from
 * docs/cut-timing-measurements.md (one player, one virtual cable).
 *
 * All times here are seconds after the moment the player says the new song began.
 */

/** The cut times the user can set. A missing or unusable one falls back to its default. */
export interface CutTimes {
  cutAfterRanOutSec?: number
  cutAfterByHandSec?: number
}

/**
 * A song with at most this much left when the next one began has run out. Measured: 0.05 to 1.3 s.
 * Kept close to that: "next" pressed with less than this left looks the same, and then the new song
 * is cut in about a second late.
 */
export const RAN_OUT_MAX_LEFT_MS = 2_000

/**
 * How long the old recorder keeps capturing past the cut, so the audio up to the cut has reached its
 * file. The capture buffer is 50 ms; the rest is margin.
 */
export const CUT_TAIL_MARGIN_MS = 300
/** Longest the old recorder is kept for the cut, whatever the clock or the player says. */
export const CUT_TAIL_MAX_MS = 3_000

/** ffmpeg creates its file this long after the first audio in it was captured. Measured: 38 to 59 ms. */
const FILE_CREATED_AFTER_AUDIO_MS = 50
/** The usual time from launching ffmpeg to its first audio, used when it can't be measured. */
export const TYPICAL_CAPTURE_LAG_MS = 340
/** A longer start delay than this is taken for a wrong reading, not a slow device. */
const MAX_CAPTURE_LAG_MS = 5_000

export function cutAfterSwitchSec(ranOut: boolean, times?: CutTimes | null): number {
  return ranOut
    ? (parseCutSec(times?.cutAfterRanOutSec) ?? DEFAULT_CUT_AFTER_RAN_OUT_SEC)
    : (parseCutSec(times?.cutAfterByHandSec) ?? DEFAULT_CUT_AFTER_BY_HAND_SEC)
}

/**
 * Seconds between launching the recorder and the first audio in its file. A moment on the clock is
 * found in the file at `moment - launchedAt - lag`; without the lag every cut lands that much late.
 *
 * It reads the file's creation time, so call it before the file is deleted or moved. A file that
 * can't be read, or a time that can't be right (before the launch, or seconds after it: a changed
 * system clock, a file system without creation times), gives the usual delay instead.
 */
export function captureLagSec(wavPath: string, launchedAt: number): number {
  try {
    const lagMs = statSync(wavPath).birthtimeMs - FILE_CREATED_AFTER_AUDIO_MS - launchedAt
    if (Number.isFinite(lagMs) && lagMs >= 0 && lagMs <= MAX_CAPTURE_LAG_MS) return lagMs / 1000
  } catch {
    // fall through to the usual delay
  }
  return TYPICAL_CAPTURE_LAG_MS / 1000
}

import { statSync } from 'fs'
import { DEFAULT_CUT_AFTER_BY_HAND_SEC, DEFAULT_CUT_AFTER_RAN_OUT_SEC, parseCutSec } from '../../shared/cutCalibration'

/**
 * Where two songs are cut apart. The player says when the new song began, but the sound follows
 * later, and how much later depends on how the old song ended: a song that played to its end is
 * played out from the player's buffer, one changed by hand is dropped at once. The two cut times are
 * settings (see shared/cutCalibration.ts for the defaults); the other numbers here come from
 * docs/cut-timing-measurements.md (one player, one virtual cable).
 *
 * The cut times are seconds after the moment the new song began (see songBeganAt).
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

/**
 * Players report a new song within this time. A song reported further in than this did not begin that
 * long ago in place of the old one: another app took over in the middle of its song, the player went
 * on where it had left off, or it sent the new title with the old song's position.
 */
export const MAX_REPORT_DELAY_MS = 5_000
/**
 * A player corrects its position this soon after the first jump to 0:00, at most. Measured: 180 to
 * 450 ms. An earlier jump was something else, like the first of two presses on "previous".
 */
export const MAX_JUMP_CORRECTION_MS = 500

/**
 * A piece shorter than this that ended by itself (a song change, a pause) is not saved: it is what a
 * player leaves behind while it loads a song, not music. One the user stopped is always kept.
 */
export const MIN_PIECE_SEC = 1

/**
 * A player can report a song as paused for a moment while it loads it (measured: 12 ms). A pause this
 * soon after a song change is not acted on until it has lasted as long.
 */
export const LOADING_PAUSE_MS = 1_000

/**
 * A song that follows a pause this soon is taken for the next one after the paused song. Firefox reports
 * a pause at the end of every video and the next title after it (measured with YouTube: 1.2 to 1.4 s).
 */
export const NEXT_AFTER_PAUSE_MS = 5_000

/** Whether the position of a song that replaced another one is the time that has passed since then. */
export function positionIsElapsed(positionMs: number | undefined): boolean {
  return (positionMs ?? 0) <= MAX_REPORT_DELAY_MS
}

/**
 * When a new song took over from the one before (epoch ms), reported at `reportedAt`.
 *
 * - A position of 200 ms means 200 ms ago. Not for a paused song, whose position is where it was
 *   left, and not when the position is no time passed (`elapsed`, see positionIsElapsed): counting
 *   back would cut the end off the song being saved.
 * - The sound changes a fixed time after the position first went back (`wentBackAt`), also when the old
 *   song ran out. The player corrects the position a moment later, sometimes before the title arrives
 *   and sometimes after, which would move the cut by as much. So it is counted from that first jump.
 */
export function songBeganAt(
  reportedAt: number,
  track: { isPlaying: boolean; positionMs?: number },
  elapsed: boolean,
  info?: { ranOut: boolean; wentBackAt: number | null }
): number {
  if (!track.isPlaying) return reportedAt
  const beganAt = elapsed ? reportedAt - (track.positionMs ?? 0) : reportedAt
  const jumpedAt = info?.wentBackAt ?? null
  if (jumpedAt === null) return beganAt
  const correctionMs = beganAt - jumpedAt
  return correctionMs > 0 && correctionMs <= MAX_JUMP_CORRECTION_MS ? jumpedAt : beganAt
}

export function cutAfterSwitchSec(ranOut: boolean, times?: CutTimes | null): number {
  return ranOut
    ? (parseCutSec(times?.cutAfterRanOutSec) ?? DEFAULT_CUT_AFTER_RAN_OUT_SEC)
    : (parseCutSec(times?.cutAfterByHandSec) ?? DEFAULT_CUT_AFTER_BY_HAND_SEC)
}

/** The recordings whose first moment was reported by the recorder itself, by file. Oldest first. */
const firstAudioTimes = new Map<string, number>()
/** More recordings than are ever open or being saved at once. */
const MAX_FIRST_AUDIO_TIMES = 100
/** The player's recorder may look for the player for 3 s before it starts. */
const MAX_REPORTED_LAG_MS = 10_000

/**
 * Sound taken straight from the player is heard this much earlier than through a virtual cable, for which
 * the cut times were measured. Counted here, so that one cut time is right for both ways to record.
 */
export const EARLIER_THAN_CABLE_MS = 60

/** The recorder says when the first sound in its file was heard (epoch ms). */
export function noteFirstAudio(wavPath: string, at: number): void {
  if (!Number.isFinite(at)) return
  firstAudioTimes.set(wavPath, at)
  if (firstAudioTimes.size > MAX_FIRST_AUDIO_TIMES) firstAudioTimes.delete(firstAudioTimes.keys().next().value!)
}

/**
 * Seconds between launching the recorder and the first audio in its file. A moment on the clock is
 * found in the file at `moment - launchedAt - lag`; without the lag every cut lands that much late.
 *
 * What the recorder reported (noteFirstAudio) counts, plus EARLIER_THAN_CABLE_MS. ffmpeg reports nothing, so for its files this
 * reads the file's creation time, so call it before the file is deleted or moved. A file that
 * can't be read, or a time that can't be right (before the launch, or seconds after it: a changed
 * system clock, a file system without creation times), gives the usual delay instead.
 */
export function captureLagSec(wavPath: string, launchedAt: number): number {
  const reportedMs = (firstAudioTimes.get(wavPath) ?? NaN) - launchedAt
  if (reportedMs >= 0 && reportedMs <= MAX_REPORTED_LAG_MS) return (reportedMs + EARLIER_THAN_CABLE_MS) / 1000
  try {
    const lagMs = statSync(wavPath).birthtimeMs - FILE_CREATED_AFTER_AUDIO_MS - launchedAt
    if (Number.isFinite(lagMs) && lagMs >= 0 && lagMs <= MAX_CAPTURE_LAG_MS) return lagMs / 1000
  } catch {
    // fall through to the usual delay
  }
  return TYPICAL_CAPTURE_LAG_MS / 1000
}

/**
 * The two cut times and the clips used to set them by eye. Shared, so the recorder, the settings
 * file and the calibration window agree on the same defaults and limits.
 *
 * Every time here is in seconds after the moment the player says the new song began.
 */

/** Measured with one player, through a virtual cable and straight from the player; see docs/cut-timing-measurements.md. */
export const DEFAULT_CUT_AFTER_RAN_OUT_SEC = 1.3
export const DEFAULT_CUT_AFTER_BY_HAND_SEC = 0.25

export const MIN_CUT_SEC = 0
/** Above this the old recorder would have to run on longer than TrackSplitter lets it. */
export const MAX_CUT_SEC = 2.5

/** What a clip covers around the moment of the switch. The end lies past MAX_CUT_SEC, so the sound after the latest possible cut is shown too. */
export const CLIP_BEFORE_SEC = 1
export const CLIP_AFTER_SEC = 3

/** Clips kept for each kind of song change. */
export const CLIPS_PER_KIND = 5
/** Clips needed before a cut is suggested: one song's own quiet start would mislead it. */
export const MIN_CLIPS_FOR_SUGGESTION = 3
/** A shorter silence than this is chance, not the break between two songs. The shortest measured break is 0.17 s. */
export const MIN_GAP_SEC = 0.05

/** The sound around one song change, taken from the recording. */
export interface CutClip {
  id: number
  /** The old song had played to its end; false when it was changed by hand. */
  ranOut: boolean
  /** When the change happened (epoch ms). */
  at: number
  fromTitle: string
  toTitle: string
  sampleRate: number
  channels: number
  /** 16-bit little-endian samples, channels interleaved, from CLIP_BEFORE_SEC before the switch. */
  pcm: Uint8Array
}

/** A cut time from an untrusted place (the settings file, the window): in range, or undefined when it is no number. */
export function parseCutSec(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.round(Math.min(MAX_CUT_SEC, Math.max(MIN_CUT_SEC, value)) * 1000) / 1000
}

/** How loud a clip is over time: one peak (0..1) for every LEVEL_STEP_SEC. */
export const LEVEL_STEP_SEC = 0.01

export function clipLevels(clip: Pick<CutClip, 'pcm' | 'sampleRate' | 'channels'>): Float32Array {
  const { pcm, sampleRate, channels } = clip
  const frameBytes = channels * 2
  const frames = Math.floor(pcm.byteLength / frameBytes)
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  const levels = new Float32Array(Math.floor(frames / sampleRate / LEVEL_STEP_SEC + 1e-6))
  for (let i = 0; i < levels.length; i++) {
    const from = Math.floor(i * LEVEL_STEP_SEC * sampleRate)
    const to = Math.min(frames, Math.floor((i + 1) * LEVEL_STEP_SEC * sampleRate))
    let peak = 0
    for (let at = from * frameBytes; at < to * frameBytes; at += 2) {
      const v = Math.abs(view.getInt16(at, true))
      if (v > peak) peak = v
    }
    levels[i] = peak / 32768
  }
  return levels
}

const SILENCE = 10 ** (-55 / 20)
/** However noisy the device, sound louder than this is never taken for silence. */
const LOUDEST_SILENCE = 10 ** (-40 / 20)

/** The level under which this clip counts as silent: a little above its own quietest moments, for devices that hiss. */
function silenceLevel(levels: Float32Array): number {
  let floor = 1
  for (const l of levels) if (l < floor) floor = l
  return Math.min(LOUDEST_SILENCE, Math.max(SILENCE, floor * 2))
}

/** Whether anything can be heard in this clip. A muted player or the wrong device records none, and says nothing about the cut. */
export function hasSound(levels: Float32Array): boolean {
  const limit = silenceLevel(levels)
  return levels.some((l) => l > limit)
}

/** Whether a cut at this moment falls in silence, so nothing audible is split. */
export function isSilentAt(levels: Float32Array, sec: number): boolean {
  const level = levels[Math.floor((sec + CLIP_BEFORE_SEC) / LEVEL_STEP_SEC + 1e-6)]
  return level !== undefined && level <= silenceLevel(levels)
}

export interface Gap {
  from: number
  to: number
}

/**
 * The longest stretch within the allowed cut times in which every clip is silent, or null when there
 * is none of at least MIN_GAP_SEC (songs that blend into each other, or changes that differ too much
 * for one cut).
 */
export function sharedGap(clipsLevels: readonly Float32Array[]): Gap | null {
  if (clipsLevels.length === 0) return null
  const limits = clipsLevels.map(silenceLevel)
  const first = Math.round((CLIP_BEFORE_SEC + MIN_CUT_SEC) / LEVEL_STEP_SEC)
  const last = Math.round((CLIP_BEFORE_SEC + MAX_CUT_SEC) / LEVEL_STEP_SEC)
  let best: { from: number; to: number } | null = null
  let start = -1
  for (let i = first; i <= last; i++) {
    const silent = i < last && clipsLevels.every((levels, c) => i < levels.length && levels[i] <= limits[c])
    if (silent && start < 0) start = i
    if (!silent && start >= 0) {
      if (!best || i - start > best.to - best.from) best = { from: start, to: i }
      start = -1
    }
  }
  if (!best || best.to - best.from < Math.round(MIN_GAP_SEC / LEVEL_STEP_SEC)) return null
  const toSec = (i: number): number => Math.round((i * LEVEL_STEP_SEC - CLIP_BEFORE_SEC) * 1000) / 1000
  return { from: toSec(best.from), to: toSec(best.to) }
}

/** The middle of the shared gap, or null when there are too few clips or no gap to go by. */
export function suggestCut(gap: Gap | null, clipCount: number): number | null {
  if (!gap || clipCount < MIN_CLIPS_FOR_SUGGESTION) return null
  return parseCutSec((gap.from + gap.to) / 2) ?? null
}

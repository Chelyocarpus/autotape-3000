import { END_GAP_MIN_TOLERANCE_MS, END_GAP_TOLERANCE_SHARE, completenessOf, formatMissing, hasKnownLength } from '../../../shared/completeness'
import type { Playback, RecordingEntry, SavingTrack } from '../types'

/**
 * Every minute of music is equally wide on the strip, so a block keeps its size while songs are
 * added. The exceptions are the ends of the range: a very short piece stays wide enough to see and
 * name, and an hour-long mix doesn't push everything else out of reach.
 */
export const STRIP_PX_PER_SEC = 0.4
export const STRIP_MIN_PX = 36
export const STRIP_MAX_PX = 480

export interface StripPart {
  kind: 'recorded' | 'missing' | 'live' | 'ahead'
  sec: number
}

export interface StripBlock {
  id: string
  title: string
  width: number
  parts: StripPart[]
  /** The whole block in words, for the tooltip and screen readers. */
  label: string
}

const usable = (sec: number | undefined): number => (typeof sec === 'number' && Number.isFinite(sec) && sec > 0 ? sec : 0)

function block(id: string, title: string, notes: string[], all: StripPart[]): StripBlock {
  const parts = all.filter((p) => p.sec > 0)
  const total = parts.reduce((sum, p) => sum + p.sec, 0)
  const width = Math.round(Math.min(STRIP_MAX_PX, Math.max(STRIP_MIN_PX, total * STRIP_PX_PER_SEC)))
  return { id, title, width, parts, label: [title, ...notes].join(', ') }
}

/** A saved song: what was recorded, with the parts that are missing at either end. */
export function savedBlock(entry: RecordingEntry): StripBlock {
  const c = completenessOf(entry)
  const missingEnd = usable(c.skippedEarlySec) || usable(c.cutOffSec)
  const notes: string[] = []
  if (c.startedLateSec) notes.push(`first ${formatMissing(c.startedLateSec)} missing`)
  if (missingEnd) notes.push(`last ${formatMissing(missingEnd)} missing`)
  if (c.state === 'complete') notes.push('whole song')
  if (!hasKnownLength(entry)) notes.push('song length unknown')
  return block(entry.id, entry.title || 'Unknown', notes, [
    { kind: 'missing', sec: usable(c.startedLateSec) },
    { kind: 'recorded', sec: Math.max(1, usable(entry.durationSec)) },
    { kind: 'missing', sec: missingEnd }
  ])
}

/** A song that has ended and is being written to disk: its place until the saved entry arrives. */
export function savingBlock(track: SavingTrack): StripBlock {
  const sec = usable((track.durationMs ?? 0) / 1000)
  return block(track.entryId, track.title || 'Unknown', ['saving'], [{ kind: 'recorded', sec: Math.max(1, sec) }])
}

/**
 * The block of a song whose recording just ended, made from its last live one, so it turns brown in
 * place while the file is being finished. What was still ahead is a gap if it is more than the
 * tolerance the recorder uses, plus the up to two seconds the last reading can be behind.
 */
export function endedBlock(live: StripBlock): StripBlock {
  const total = live.parts.reduce((sum, p) => sum + p.sec, 0)
  const tolerance = Math.max(END_GAP_MIN_TOLERANCE_MS / 1000, total * END_GAP_TOLERANCE_SHARE) + 2
  const parts = live.parts
    .filter((p) => p.kind !== 'ahead' || p.sec > tolerance)
    .map((p): StripPart => ({ sec: p.sec, kind: p.kind === 'live' ? 'recorded' : 'missing' }))
  return { ...block('ended', live.title, ['saving'], parts), width: live.width }
}

/** The song being recorded: as long as the song from the start when its length is known, otherwise it grows. */
export function liveBlock(title: string, playback: Playback): StripBlock | null {
  const { recording, durationMs } = playback
  if (!recording) return null
  const missing = usable(recording.startedLateMs / 1000)
  // At least a sliver, so the block is there from the first moment.
  const recorded = Math.max(1, usable(recording.recordedMs / 1000))
  const ahead = Math.max(0, usable(durationMs / 1000) - missing - recorded)
  const notes = ['recording now']
  if (missing) notes.push(`first ${formatMissing(missing)} missing`)
  return block('live', title || 'New song', notes, [
    { kind: 'missing', sec: missing },
    { kind: 'live', sec: recorded },
    { kind: 'ahead', sec: ahead }
  ])
}

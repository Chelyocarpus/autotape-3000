import { describe, expect, it } from 'vitest'
import { STRIP_MAX_PX, STRIP_MIN_PX, STRIP_PX_PER_SEC, endedBlock, liveBlock, savedBlock, savingBlock } from './sessionStrip'
import type { RecordingEntry } from '../types'

const entry = (o: Partial<RecordingEntry> = {}): RecordingEntry => ({
  id: 'x', artist: 'A', title: 'Song', filePath: 'C:\\a.mp3', durationSec: 200, status: 'ok', startedAt: 1, songDurationSec: 200, ...o
})
const kinds = (b: { parts: { kind: string; sec: number }[] } | null) => b?.parts.map((p) => [p.kind, p.sec])

describe('savedBlock', () => {
  it('is one recorded stretch for a whole song', () => {
    const b = savedBlock(entry())
    expect(kinds(b)).toEqual([['recorded', 200]])
    expect(b.width).toBe(200 * STRIP_PX_PER_SEC)
    expect(b.label).toBe('Song, whole song')
  })

  it('shows a missing start and a missing end as gaps in their places', () => {
    const b = savedBlock(entry({ durationSec: 100, startedLateSec: 40, endedEarlySec: 60, endedBy: 'next-song' }))
    expect(kinds(b)).toEqual([['missing', 40], ['recorded', 100], ['missing', 60]])
    expect(b.label).toBe('Song, first 0:40 missing, last 1:00 missing')
  })

  it('shows an end lost to a stop or a pause too', () => {
    expect(kinds(savedBlock(entry({ durationSec: 150, endedEarlySec: 50, endedBy: 'stopped' })))).toEqual([['recorded', 150], ['missing', 50]])
  })

  it('says when the length is unknown instead of calling the song whole', () => {
    expect(savedBlock(entry({ songDurationSec: undefined })).label).toBe('Song, song length unknown')
  })

  it('keeps every width usable: tiny, huge and broken lengths', () => {
    expect(savedBlock(entry({ durationSec: 2 })).width).toBe(STRIP_MIN_PX)
    expect(savedBlock(entry({ durationSec: 0 })).width).toBe(STRIP_MIN_PX)
    expect(savedBlock(entry({ durationSec: Number.NaN })).width).toBe(STRIP_MIN_PX)
    expect(savedBlock(entry({ durationSec: 7200 })).width).toBe(STRIP_MAX_PX)
  })
})

describe('liveBlock', () => {
  const recording = { entryId: '1', recordedMs: 60_000, startedLateMs: 0 }

  it('has the size of the whole song from the start, so nothing moves while it fills', () => {
    const early = liveBlock('Song', { positionMs: 5_000, durationMs: 200_000, recording: { entryId: '1', recordedMs: 5_000, startedLateMs: 0 } })
    const later = liveBlock('Song', { positionMs: 60_000, durationMs: 200_000, recording })
    expect(later?.width).toBe(early?.width)
    expect(kinds(later)).toEqual([['live', 60], ['ahead', 140]])
  })

  it('leaves the part before a late start open', () => {
    const b = liveBlock('Song', { positionMs: 90_000, durationMs: 200_000, recording: { entryId: '1', recordedMs: 60_000, startedLateMs: 30_000 } })
    expect(kinds(b)).toEqual([['missing', 30], ['live', 60], ['ahead', 110]])
    expect(b?.label).toBe('Song, recording now, first 0:30 missing')
  })

  it('grows when the player does not say how long the song is', () => {
    expect(kinds(liveBlock('Song', { positionMs: 0, durationMs: 0, recording }))).toEqual([['live', 60]])
  })

  it('does not go past the end when more was recorded than the song is long', () => {
    expect(kinds(liveBlock('Song', { positionMs: 0, durationMs: 50_000, recording }))).toEqual([['live', 60]])
  })

  it('is absent while nothing is recorded', () => {
    expect(liveBlock('Song', { positionMs: 5_000, durationMs: 200_000, recording: null })).toBeNull()
  })
})

describe('endedBlock', () => {
  const liveAt = (recordedSec: number) =>
    liveBlock('Song', { positionMs: 0, durationMs: 200_000, recording: { entryId: '1', recordedMs: recordedSec * 1000, startedLateMs: 0 } })!

  it('turns brown without changing size when the song played to its end', () => {
    const live = liveAt(197)
    const b = endedBlock(live)
    expect(kinds(b)).toEqual([['recorded', 197]])
    expect(b.width).toBe(live.width)
  })

  it('leaves the rest of a skipped song open', () => {
    expect(kinds(endedBlock(liveAt(90)))).toEqual([['recorded', 90], ['missing', 110]])
  })
})

describe('savingBlock', () => {
  it('holds the place of the song that just ended, at its full size when the length is known', () => {
    const track = { artist: '', title: 'Song', album: '', albumArtFile: '', isPlaying: false }
    expect(savingBlock({ ...track, entryId: 's', durationMs: 200_000 }).width).toBe(200 * STRIP_PX_PER_SEC)
    expect(savingBlock({ ...track, entryId: 's' }).width).toBe(STRIP_MIN_PX)
  })
})

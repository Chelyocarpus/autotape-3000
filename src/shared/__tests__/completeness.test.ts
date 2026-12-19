import { describe, expect, it } from 'vitest'
import { assessEnd, completenessOf, formatMissing, hasKnownLength } from '../completeness'

describe('assessEnd', () => {
  const SONG = 240_000

  it('calls a recording that covers the song complete', () => {
    expect(assessEnd({ songMs: SONG, missingStartMs: 0, recordedMs: 239_000 })).toEqual({
      checked: true,
      endedEarlyMs: 0
    })
  })

  it('says nothing when the song length is not known', () => {
    for (const songMs of [undefined, 0, -5, NaN, Infinity]) {
      expect(assessEnd({ songMs, missingStartMs: 0, recordedMs: 60_000 })).toEqual({
        checked: false,
        endedEarlyMs: 0
      })
    }
  })

  it('says nothing when the recorded or missing-start numbers are unusable', () => {
    expect(assessEnd({ songMs: SONG, missingStartMs: 0, recordedMs: NaN }).checked).toBe(false)
    expect(assessEnd({ songMs: SONG, missingStartMs: -1, recordedMs: 1000 }).checked).toBe(false)
    expect(assessEnd({ songMs: SONG, missingStartMs: NaN, recordedMs: 1000 }).checked).toBe(false)
  })

  it('reports the missing end once the gap passes the tolerance', () => {
    // 240 s song: tolerance is max(3 s, 4.8 s) = 4.8 s.
    expect(
      assessEnd({ songMs: SONG, missingStartMs: 0, recordedMs: SONG - 4_800 }).endedEarlyMs
    ).toBe(0)
    expect(
      assessEnd({ songMs: SONG, missingStartMs: 0, recordedMs: SONG - 4_801 }).endedEarlyMs
    ).toBe(4_801)
    expect(assessEnd({ songMs: SONG, missingStartMs: 0, recordedMs: 60_000 }).endedEarlyMs).toBe(
      180_000
    )
  })

  it('uses a 3 s floor for a short song', () => {
    // 30 s song: 2% is 0.6 s, so the floor of 3 s applies.
    expect(assessEnd({ songMs: 30_000, missingStartMs: 0, recordedMs: 27_000 }).endedEarlyMs).toBe(
      0
    )
    expect(assessEnd({ songMs: 30_000, missingStartMs: 0, recordedMs: 26_999 }).endedEarlyMs).toBe(
      3_001
    )
  })

  it('counts a missing start as covered, so a late start that ran to the end is not also ending early', () => {
    expect(
      assessEnd({ songMs: SONG, missingStartMs: 90_000, recordedMs: 150_000 }).endedEarlyMs
    ).toBe(0)
    expect(
      assessEnd({ songMs: SONG, missingStartMs: 90_000, recordedMs: 20_000 }).endedEarlyMs
    ).toBe(130_000)
  })

  it('treats a recording that ran past the song as complete', () => {
    expect(assessEnd({ songMs: SONG, missingStartMs: 0, recordedMs: SONG + 8_000 })).toEqual({
      checked: true,
      endedEarlyMs: 0
    })
  })

  it('a start that is missing a few seconds (below the late mark) does not read as an early end', () => {
    expect(
      assessEnd({ songMs: SONG, missingStartMs: 4_900, recordedMs: SONG - 4_900 }).endedEarlyMs
    ).toBe(0)
  })
})

describe('completenessOf', () => {
  it('has nothing to say about a row with no saved file', () => {
    expect(completenessOf({ status: 'skipped' })).toEqual({ state: 'none' })
    expect(completenessOf({ status: 'error', startedLateSec: 30 })).toEqual({ state: 'none' })
  })

  it('is complete only when the length was known and nothing is missing', () => {
    expect(completenessOf({ status: 'ok', songDurationSec: 240 })).toEqual({ state: 'complete' })
  })

  it('is not checked when the length is unknown and nothing is known to be missing', () => {
    expect(completenessOf({ status: 'ok' })).toEqual({ state: 'not-checked' })
    expect(completenessOf({ status: 'ok', songDurationSec: 0 })).toEqual({ state: 'not-checked' })
  })

  it('knows a late start without the song length', () => {
    expect(completenessOf({ status: 'ok', startedLateSec: 90 })).toEqual({
      state: 'partial',
      startedLateSec: 90
    })
  })

  it('tells skipped early (next song) from cut off (anything else)', () => {
    expect(
      completenessOf({
        status: 'ok',
        songDurationSec: 240,
        endedEarlySec: 100,
        endedBy: 'next-song'
      })
    ).toEqual({
      state: 'partial',
      skippedEarlySec: 100
    })
    expect(
      completenessOf({ status: 'ok', songDurationSec: 240, endedEarlySec: 100, endedBy: 'stopped' })
    ).toEqual({
      state: 'partial',
      cutOffSec: 100
    })
    // No reason recorded: the safe reading is "cut off", not a claim that the player skipped.
    expect(completenessOf({ status: 'ok', songDurationSec: 240, endedEarlySec: 100 })).toEqual({
      state: 'partial',
      cutOffSec: 100
    })
  })

  it('can report a late start and an early end together', () => {
    expect(
      completenessOf({
        status: 'ok',
        songDurationSec: 240,
        startedLateSec: 60,
        endedEarlySec: 30,
        endedBy: 'stopped'
      })
    ).toEqual({ state: 'partial', startedLateSec: 60, cutOffSec: 30 })
  })
})

describe('hasKnownLength', () => {
  it('is true only for a positive, finite length', () => {
    expect(hasKnownLength({ songDurationSec: 240 })).toBe(true)
    for (const songDurationSec of [undefined, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(hasKnownLength({ songDurationSec }), String(songDurationSec)).toBe(false)
    }
  })

  it('is what completenessOf uses, so an impossible length is never "complete"', () => {
    const row = { status: 'ok' as const, songDurationSec: Number.POSITIVE_INFINITY }
    expect(completenessOf(row).state).toBe('not-checked')
    expect(completenessOf({ ...row, songDurationSec: Number.NaN }).state).toBe('not-checked')
  })
})

describe('formatMissing', () => {
  it('formats minutes and seconds', () => {
    expect(formatMissing(90)).toBe('1:30')
    expect(formatMissing(5)).toBe('0:05')
    expect(formatMissing(3_605)).toBe('60:05')
  })
})

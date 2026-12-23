import { beforeEach, describe, expect, it, vi } from 'vitest'

const statSync = vi.hoisted(() => vi.fn())
vi.mock('fs', () => ({ statSync, default: { statSync } }))

import { CLIP_AFTER_SEC, MAX_CUT_SEC } from '../../../shared/cutCalibration'
import { CUT_TAIL_MARGIN_MS, CUT_TAIL_MAX_MS, MAX_JUMP_CORRECTION_MS, MAX_REPORT_DELAY_MS, captureLagSec, cutAfterSwitchSec, positionIsElapsed, songBeganAt } from '../cutTiming'

describe('cutAfterSwitchSec', () => {
  it('cuts inside the silence measured for each kind of song change', () => {
    // The clean ranges from docs/cut-timing-measurements.md.
    expect(cutAfterSwitchSec(true)).toBeGreaterThan(0.92)
    expect(cutAfterSwitchSec(true)).toBeLessThan(1.52)
    expect(cutAfterSwitchSec(false)).toBeGreaterThan(0.17)
    expect(cutAfterSwitchSec(false)).toBeLessThan(0.48)
  })

  it('uses the times the user set, each for its own kind, and keeps them in range', () => {
    const times = { cutAfterRanOutSec: 0.8, cutAfterByHandSec: 0 }
    expect(cutAfterSwitchSec(true, times)).toBe(0.8)
    expect(cutAfterSwitchSec(false, times)).toBe(0)
    expect(cutAfterSwitchSec(true, { cutAfterRanOutSec: 60 })).toBe(MAX_CUT_SEC)
    expect(cutAfterSwitchSec(true, { cutAfterRanOutSec: 'x' as unknown as number })).toBe(1.2)
    expect(cutAfterSwitchSec(false, {})).toBe(0.25)
  })

  it('lets the old recorder reach even the latest cut, and a clip show the sound after it', () => {
    expect(MAX_CUT_SEC * 1000 + CUT_TAIL_MARGIN_MS).toBeLessThanOrEqual(CUT_TAIL_MAX_MS)
    expect(CLIP_AFTER_SEC).toBeGreaterThan(MAX_CUT_SEC)
  })
})

describe('songBeganAt', () => {
  const NOW = 1_000_000
  const at = (positionMs: number, wentBackAt: number | null = null, o: { ranOut?: boolean; isPlaying?: boolean } = {}): number =>
    songBeganAt(NOW, { isPlaying: o.isPlaying ?? true, positionMs }, positionIsElapsed(positionMs), { ranOut: o.ranOut ?? false, wentBackAt }) - NOW

  it('counts back the position, up to the longest a report can take', () => {
    expect(at(200)).toBe(-200)
    expect(at(MAX_REPORT_DELAY_MS)).toBe(-MAX_REPORT_DELAY_MS)
    expect(at(MAX_REPORT_DELAY_MS + 1)).toBe(0)
    expect(at(200, null, { isPlaying: false })).toBe(0)
  })

  it('goes by the first jump only when it is one correction before that', () => {
    expect(at(0, NOW - MAX_JUMP_CORRECTION_MS)).toBe(-MAX_JUMP_CORRECTION_MS)
    expect(at(0, NOW - MAX_JUMP_CORRECTION_MS - 1)).toBe(0)
    expect(at(200, NOW - 100)).toBe(-200) // the title's own position is the earlier one
    expect(at(0, NOW - 280, { ranOut: true })).toBe(0)
  })
})

describe('captureLagSec', () => {
  const T0 = 1_000_000
  beforeEach(() => {
    statSync.mockReset()
  })

  it('is the time from the launch to the first audio, just before the file was created', () => {
    statSync.mockReturnValue({ birthtimeMs: T0 + 560 })
    expect(captureLagSec('a.wav', T0)).toBeCloseTo(0.51, 3)
  })

  it.each([
    ['before the launch', T0 - 10_000],
    ['long after the launch', T0 + 60_000],
    ['not a number', Number.NaN],
    ['missing (0)', 0]
  ])('uses the usual delay when the creation time is %s', (_name, birthtimeMs) => {
    statSync.mockReturnValue({ birthtimeMs })
    expect(captureLagSec('a.wav', T0)).toBeCloseTo(0.34, 3)
  })

  it('uses the usual delay when the file cannot be read', () => {
    statSync.mockImplementation(() => { throw new Error('ENOENT') })
    expect(captureLagSec('a.wav', T0)).toBeCloseTo(0.34, 3)
  })
})

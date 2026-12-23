import { beforeEach, describe, expect, it, vi } from 'vitest'

const statSync = vi.hoisted(() => vi.fn())
vi.mock('fs', () => ({ statSync, default: { statSync } }))

import { CUT_AFTER_BY_HAND_SEC, CUT_AFTER_RAN_OUT_SEC, captureLagSec, cutAfterSwitchSec } from '../cutTiming'

describe('cutAfterSwitchSec', () => {
  it('cuts inside the silence measured for each kind of song change', () => {
    expect(cutAfterSwitchSec(true)).toBe(CUT_AFTER_RAN_OUT_SEC)
    expect(cutAfterSwitchSec(false)).toBe(CUT_AFTER_BY_HAND_SEC)
    // The clean ranges from docs/cut-timing-measurements.md.
    expect(CUT_AFTER_RAN_OUT_SEC).toBeGreaterThan(0.92)
    expect(CUT_AFTER_RAN_OUT_SEC).toBeLessThan(1.43)
    expect(CUT_AFTER_BY_HAND_SEC).toBeGreaterThan(0.17)
    expect(CUT_AFTER_BY_HAND_SEC).toBeLessThan(0.3)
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

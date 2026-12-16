import { describe, expect, it } from 'vitest'
import { fitWindowSize, FLOOR_WINDOW_HEIGHT, MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH } from './windowSize'

// Fallback deliberately differs from the minimums, so "fell back" and "raised to the
// minimum" give different answers.
const fallback = { width: 900, height: 650 }
const bigScreen = { width: 1920, height: 1032 } // 1080p at 100%, taskbar excluded

describe('fitWindowSize', () => {
  it('keeps a saved size that fits and meets the minimum', () => {
    expect(fitWindowSize(1000, 700, fallback, bigScreen)).toEqual({
      width: 1000,
      height: 700,
      minWidth: MIN_WINDOW_WIDTH,
      minHeight: MIN_WINDOW_HEIGHT
    })
  })

  it('accepts exactly the minimum', () => {
    const fit = fitWindowSize(MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT, fallback, bigScreen)
    expect([fit.width, fit.height]).toEqual([MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT])
  })

  it('raises an old, shorter saved size (the previous 860x560 default) to the minimum', () => {
    expect(fitWindowSize(860, 560, fallback, bigScreen)).toMatchObject({ width: 860, height: MIN_WINDOW_HEIGHT })
    expect(fitWindowSize(500, 480, fallback, bigScreen)).toMatchObject({ width: MIN_WINDOW_WIDTH, height: MIN_WINDOW_HEIGHT })
  })

  it('falls back when the saved values are missing or not usable numbers', () => {
    expect(fitWindowSize(undefined, '700', fallback, bigScreen)).toMatchObject(fallback)
    expect(fitWindowSize(Number.NaN, Number.POSITIVE_INFINITY, fallback, bigScreen)).toMatchObject(fallback)
    expect(fitWindowSize(-5, 0, fallback, bigScreen)).toMatchObject(fallback)
  })

  it('on a screen shorter than the minimum, uses the usable height as the minimum (window stays above the taskbar)', () => {
    const short = { width: 1097, height: 569 } // 1080p at 175% scaling
    expect(fitWindowSize(860, 600, fallback, short)).toEqual({ width: 860, height: 569, minWidth: MIN_WINDOW_WIDTH, minHeight: 569 })
  })

  it('never goes below the old 480px minimum, however small the reported screen', () => {
    expect(fitWindowSize(860, 600, fallback, { width: 800, height: 300 })).toMatchObject({ height: FLOOR_WINDOW_HEIGHT, minHeight: FLOOR_WINDOW_HEIGHT })
  })

  it('caps a saved size that is bigger than the screen', () => {
    expect(fitWindowSize(99999, 99999, fallback, bigScreen)).toMatchObject({ width: 1920, height: 1032 })
  })

  it('uses the plain minimums when the display info is missing or broken', () => {
    expect(fitWindowSize(860, 560, fallback, null)).toMatchObject({ height: MIN_WINDOW_HEIGHT, minHeight: MIN_WINDOW_HEIGHT })
    expect(fitWindowSize(860, 560, fallback, { width: Number.NaN, height: 0 })).toMatchObject({ height: MIN_WINDOW_HEIGHT, minHeight: MIN_WINDOW_HEIGHT })
  })
})

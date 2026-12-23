import { describe, expect, it } from 'vitest'
import { clipLevels, isSilentAt, sharedGap, suggestCut } from '../cutCalibration'

/** Levels for a 4 s clip (from 1 s before the change), silent only between the given times. */
function clip(...silences: [from: number, to: number][]): Float32Array {
  return Float32Array.from({ length: 400 }, (_, i) => {
    const sec = i / 100 - 1
    return silences.some(([from, to]) => sec >= from - 1e-6 && sec < to - 1e-6) ? 0 : 0.5
  })
}

describe('clipLevels', () => {
  it('gives the peak of every 10 ms over all channels', () => {
    const pcm = new Int16Array(2 * 8_000 * 0.03)
    pcm[2 * 85 + 1] = -16384 // second 10 ms, right channel
    const levels = clipLevels({ pcm: new Uint8Array(pcm.buffer), sampleRate: 8_000, channels: 2 })
    expect([...levels]).toEqual([0, 0.5, 0])
  })

  it('reads samples from the middle of a larger buffer, as they arrive from the main process', () => {
    const big = new Uint8Array(170)
    new DataView(big.buffer).setInt16(11, 32767, true)
    expect(clipLevels({ pcm: big.subarray(9, 169), sampleRate: 8_000, channels: 1 })[0]).toBeCloseTo(1, 3)
  })
})

describe('isSilentAt', () => {
  it('tells a cut in silence from one in sound, up to the edges', () => {
    const levels = clip([0.9, 1.5])
    expect([0.89, 0.9, 1.49, 1.5].map((sec) => isSilentAt(levels, sec))).toEqual([false, true, true, false])
    expect(isSilentAt(levels, 50)).toBe(false)
  })
})

describe('sharedGap', () => {
  it('is the silence all clips have in common', () => {
    expect(sharedGap([clip([0.9, 1.6]), clip([0.7, 1.5]), clip([1, 2.4])])).toEqual({ from: 1, to: 1.5 })
  })

  it('takes the longest when there are several', () => {
    expect(sharedGap([clip([0.1, 0.2], [0.8, 1.4])])).toEqual({ from: 0.8, to: 1.4 })
  })

  it('stays within the allowed cut times', () => {
    expect(sharedGap([clip([-1, 3])])).toEqual({ from: 0, to: 2.5 })
  })

  it('is null when the silences never meet, when a song blends into the next, and with no clips', () => {
    expect(sharedGap([clip([0.2, 0.5]), clip([0.6, 1.2])])).toBeNull()
    expect(sharedGap([clip()])).toBeNull()
    expect(sharedGap([])).toBeNull()
  })

  it('sees the gap on a device that hisses, but does not take quiet music for silence', () => {
    const hiss = clip([0.9, 1.5]).map((l) => (l === 0 ? 0.004 : l))
    expect(sharedGap([hiss])).toEqual({ from: 0.9, to: 1.5 })
    expect(sharedGap([clip([0.9, 1.5]).map((l) => (l === 0 ? 0.03 : l))])).toBeNull()
  })
})

describe('suggestCut', () => {
  it('is the middle of the gap once there are three clips', () => {
    expect(suggestCut({ from: 1, to: 1.5 }, 3)).toBe(1.25)
    expect(suggestCut({ from: 1, to: 1.5 }, 2)).toBeNull()
    expect(suggestCut(null, 5)).toBeNull()
  })
})

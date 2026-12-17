import { describe, expect, it } from 'vitest'
import { orderByStart } from './entryOrder'
import type { RecordingEntry } from '../types'

function e(id: string, startedAt: number): RecordingEntry {
  return { id, artist: 'A', title: id, filePath: '', durationSec: 0, status: 'ok', startedAt }
}
const ids = (list: RecordingEntry[]): string[] => list.map((x) => x.id)

describe('orderByStart', () => {
  it('puts the song that started first first, whatever the arrival order', () => {
    expect(ids(orderByStart([e('late', 2000), e('early', 1000)]))).toEqual(['early', 'late'])
  })

  it('leaves an already ordered list alone', () => {
    expect(ids(orderByStart([e('a', 1), e('b', 2), e('c', 3)]))).toEqual(['a', 'b', 'c'])
  })

  it('keeps arrival order for equal start times', () => {
    expect(ids(orderByStart([e('a', 5), e('b', 5), e('c', 5)]))).toEqual(['a', 'b', 'c'])
  })

  it('keeps an entry with no start time at its arrival position', () => {
    expect(ids(orderByStart([e('a', 1000), e('none', 0), e('c', 3000)]))).toEqual(['a', 'none', 'c'])
  })

  it('treats negative, NaN and infinite start times as missing', () => {
    const out = orderByStart([e('a', 1000), e('neg', -5), e('nan', NaN), e('inf', Infinity), e('b', 2000)])
    expect(ids(out)).toEqual(['a', 'neg', 'nan', 'inf', 'b'])
  })

  it('sorts a missing start time after everything that arrived before it, and lets an earlier-starting later arrival go ahead', () => {
    expect(ids(orderByStart([e('a', 1000), e('none', 0), e('b', 500)]))).toEqual(['b', 'a', 'none'])
  })

  it('places a missing start time first when nothing has arrived before it', () => {
    expect(ids(orderByStart([e('none', 0), e('a', 1000)]))).toEqual(['none', 'a'])
  })

  it('does not change the input array', () => {
    const input = [e('late', 2000), e('early', 1000)]
    orderByStart(input)
    expect(ids(input)).toEqual(['late', 'early'])
  })

  it('handles an empty list', () => {
    expect(orderByStart([])).toEqual([])
  })
})

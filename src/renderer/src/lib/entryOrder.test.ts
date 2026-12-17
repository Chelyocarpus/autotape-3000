import { describe, expect, it } from 'vitest'
import { capEntries, orderByStart } from './entryOrder'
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

describe('capEntries', () => {
  it('returns the same list when it is within the limit', () => {
    const list = [e('a', 1), e('b', 2)]
    expect(capEntries(list, 2)).toBe(list)
  })

  it('drops the song that started longest ago, not the one reported first', () => {
    // 'newer' was reported first but started after 'old'.
    const out = capEntries([e('newer', 2000), e('newest', 3000), e('old', 1000)], 2)
    expect(ids(out)).toEqual(['newer', 'newest'])
  })

  it('keeps the kept entries in arrival order', () => {
    const out = capEntries([e('c', 3), e('a', 1), e('d', 4), e('b', 2)], 3)
    expect(ids(out)).toEqual(['c', 'd', 'b'])
  })

  it('drops the earliest arrival among entries with equal or missing start times', () => {
    expect(ids(capEntries([e('a', 0), e('b', 0), e('c', 0)], 2))).toEqual(['b', 'c'])
  })

  it('leaves the list alone for an unusable limit', () => {
    const list = [e('a', 1), e('b', 2)]
    expect(capEntries(list, NaN)).toBe(list)
    expect(capEntries(list, -1)).toBe(list)
    expect(capEntries(list, Infinity)).toBe(list)
  })

  it('rounds a fractional limit down and allows zero', () => {
    expect(ids(capEntries([e('a', 1), e('b', 2), e('c', 3)], 1.9))).toEqual(['c'])
    expect(capEntries([e('a', 1)], 0)).toEqual([])
  })
})

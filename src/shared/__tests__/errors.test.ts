import { describe, expect, it } from 'vitest'
import { describeError } from '../errors'

describe('describeError', () => {
  it('returns the message of an Error', () => {
    expect(describeError(new Error('disk full'))).toBe('disk full')
  })

  it('returns a thrown string as it is', () => {
    expect(describeError('disk full')).toBe('disk full')
  })

  it('trims the text it returns', () => {
    expect(describeError(new Error('  disk full  '))).toBe('disk full')
  })

  it.each([
    ['an Error with no message', new Error('')],
    ['an Error with a blank message', new Error('   ')],
    ['an empty string', ''],
    ['a blank string', '   '],
    ['undefined', undefined],
    ['null', null]
  ])('never comes back empty for %s', (_label, thrown) => {
    expect(describeError(thrown)).toBe('Unknown error')
  })

  it('describes other values by their text', () => {
    expect(describeError(42)).toBe('42')
  })
})

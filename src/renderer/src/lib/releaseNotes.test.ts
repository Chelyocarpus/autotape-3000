import { describe, expect, it } from 'vitest'
import { MAX_NOTE_BLOCKS, NOTES_TRUNCATED_NOTICE, parseInline, parseReleaseNotes } from './releaseNotes'

describe('parseInline', () => {
  it('splits bold and code and keeps the words around them', () => {
    expect(parseInline('A **bold** and `code` end')).toEqual([
      { text: 'A ' },
      { text: 'bold', bold: true },
      { text: ' and ' },
      { text: 'code', code: true },
      { text: ' end' }
    ])
  })

  it('leaves markup that is never closed as plain text', () => {
    expect(parseInline('**open and `lone')).toEqual([{ text: '**open and `lone' }])
    expect(parseInline('****')).toEqual([{ text: '****' }])
  })

  it('keeps a link’s words and drops its address', () => {
    expect(parseInline('See [the guide](https://evil.example/x) now')).toEqual([{ text: 'See the guide now' }])
  })

  it('never turns text into markup: angle brackets stay characters', () => {
    expect(parseInline('<img src=x onerror=alert(1)> **b**')).toEqual([
      { text: '<img src=x onerror=alert(1)> ' },
      { text: 'b', bold: true }
    ])
  })
})

describe('parseReleaseNotes', () => {
  it('reads headings, items and plain lines in order', () => {
    expect(parseReleaseNotes('### Added\r\n\r\n- **FLAC** Pick it.\r\n* Second\r\nA closing line')).toEqual([
      { kind: 'heading', text: 'Added' },
      { kind: 'item', spans: [{ text: 'FLAC', bold: true }, { text: ' Pick it.' }] },
      { kind: 'item', spans: [{ text: 'Second' }] },
      { kind: 'line', spans: [{ text: 'A closing line' }] }
    ])
  })

  it('gives nothing for empty text and skips empty headings and items', () => {
    expect(parseReleaseNotes('')).toEqual([])
    expect(parseReleaseNotes('###   \n-   \n\n')).toEqual([])
  })

  it('stops after MAX_NOTE_BLOCKS blocks and says the rest is elsewhere', () => {
    const many = Array.from({ length: MAX_NOTE_BLOCKS + 50 }, (_, i) => `- item ${i}`).join('\n')
    const blocks = parseReleaseNotes(many)
    expect(blocks).toHaveLength(MAX_NOTE_BLOCKS + 1)
    expect(blocks[MAX_NOTE_BLOCKS]).toEqual({ kind: 'line', spans: [{ text: NOTES_TRUNCATED_NOTICE }] })
    expect(parseReleaseNotes(Array.from({ length: MAX_NOTE_BLOCKS }, (_, i) => `- item ${i}`).join('\n'))).toHaveLength(MAX_NOTE_BLOCKS)
  })

  it('keeps code inside bold as code, with no stray marks', () => {
    expect(parseInline('**`code`**')).toEqual([{ text: 'code', code: true, bold: true }])
    expect(parseInline('**a `b` c**')).toEqual([
      { text: 'a ', bold: true },
      { text: 'b', code: true, bold: true },
      { text: ' c', bold: true }
    ])
  })

  it('stays fast on a long line of stray brackets', () => {
    const start = Date.now()
    parseInline('['.repeat(8_000))
    parseInline('[a'.repeat(4_000) + '](')
    expect(Date.now() - start).toBeLessThan(500)
  })
})

import { describe, expect, it } from 'vitest'
import {
  CUSTOM_PRESET_ID,
  FOLDER_PRESETS,
  MAX_FOLDER_DEPTH,
  MAX_SEGMENT_LENGTH,
  MAX_TEMPLATE_LENGTH,
  expandFolderTemplate,
  presetIdFor,
  previewFolderPath,
  sanitizeSegment
} from '../folderTemplate'

// Local-time constructor on purpose: the date tokens use the user's local calendar day.
const at = (y: number, m: number, d: number, h = 12, min = 0): number => new Date(y, m - 1, d, h, min).getTime()
const ctx = { artist: 'Daft Punk', album: 'Discovery', recordedAt: at(2026, 10, 1) }

describe('expandFolderTemplate', () => {
  it('returns no folders for an empty or blank template', () => {
    expect(expandFolderTemplate('', ctx)).toEqual([])
    expect(expandFolderTemplate('   ', ctx)).toEqual([])
    expect(expandFolderTemplate(undefined as unknown as string, ctx)).toEqual([])
  })

  it('expands artist and album, one folder per level', () => {
    expect(expandFolderTemplate('{artist}', ctx)).toEqual(['Daft Punk'])
    expect(expandFolderTemplate('{artist}/{album}', ctx)).toEqual(['Daft Punk', 'Discovery'])
    expect(expandFolderTemplate('{artist}\\{album}', ctx)).toEqual(['Daft Punk', 'Discovery'])
  })

  it('expands date tokens from the local recording time, zero-padded', () => {
    expect(expandFolderTemplate('{date}', ctx)).toEqual(['2026-10-01'])
    expect(expandFolderTemplate('{year}/{month}', ctx)).toEqual(['2026', '10'])
    expect(expandFolderTemplate('{day}', { ...ctx, recordedAt: at(2026, 3, 5) })).toEqual(['05'])
    expect(expandFolderTemplate('{month}', { ...ctx, recordedAt: at(2026, 3, 5) })).toEqual(['03'])
  })

  it('uses the recording start, so a track crossing midnight stays in its start-day folder', () => {
    const started = at(2026, 12, 31, 23, 59)
    expect(expandFolderTemplate('{date}', { ...ctx, recordedAt: started })).toEqual(['2026-12-31'])
    expect(expandFolderTemplate('{date}', { ...ctx, recordedAt: at(2027, 1, 1, 0, 1) })).toEqual(['2027-01-01'])
  })

  it('mixes literal text with tokens and is case-insensitive about token names', () => {
    expect(expandFolderTemplate('Recorded {DATE}', ctx)).toEqual(['Recorded 2026-10-01'])
    expect(expandFolderTemplate('{Artist} - {Album}', ctx)).toEqual(['Daft Punk - Discovery'])
  })

  it('falls back to readable names when artist or album are missing', () => {
    const blank = { ...ctx, artist: '', album: '' }
    expect(expandFolderTemplate('{artist}/{album}', blank)).toEqual(['Unknown Artist', 'Unknown Album'])
    expect(expandFolderTemplate('{artist}', { ...ctx, artist: '..' })).toEqual(['Unknown Artist'])
  })

  it('drops unknown tokens and any level that ends up empty', () => {
    expect(expandFolderTemplate('{nonsense}/{artist}', ctx)).toEqual(['Daft Punk'])
    expect(expandFolderTemplate('///{artist}///', ctx)).toEqual(['Daft Punk'])
    expect(expandFolderTemplate('...', ctx)).toEqual([])
  })

  it('cannot be made to escape: hostile metadata never adds levels or ".."', () => {
    const hostile = { ...ctx, artist: '..\\..\\Windows\\System32', album: '../../etc' }
    const segs = expandFolderTemplate('{artist}/{album}', hostile)
    expect(segs).toHaveLength(2) // exactly the two levels asked for
    for (const s of segs) {
      expect(s).not.toMatch(/[\\/]/)
      expect(s).not.toBe('..')
    }
  })

  it('cannot be made to escape: hostile TEMPLATE text is neutralised too', () => {
    const segs = expandFolderTemplate('..\\..\\Windows/C:\\Temp', ctx)
    expect(segs.every((s) => s !== '..' && s !== '.' && !/[:\\/]/.test(s))).toBe(true)
  })

  it('caps depth and template length', () => {
    const deep = expandFolderTemplate('a/b/c/d/e/f/g', ctx)
    expect(deep).toHaveLength(MAX_FOLDER_DEPTH)
    expect(deep).toEqual(['a', 'b', 'c', 'd'])

    // Anything past MAX_TEMPLATE_LENGTH characters is ignored: the second level starts after the cap.
    const long = `${'x'.repeat(MAX_TEMPLATE_LENGTH)}/{artist}`
    const out = expandFolderTemplate(long, ctx)
    expect(out).toHaveLength(1)
    expect(out[0].length).toBeLessThanOrEqual(MAX_SEGMENT_LENGTH)
  })

  it('tolerates a missing or invalid timestamp instead of producing NaN folders', () => {
    for (const bad of [NaN, Infinity, -1, 0]) {
      const [d] = expandFolderTemplate('{date}', { ...ctx, recordedAt: bad })
      expect(d).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    }
  })
})

describe('sanitizeSegment', () => {
  it('replaces characters Windows forbids', () => {
    expect(sanitizeSegment('AC/DC')).toBe('AC_DC')
    expect(sanitizeSegment('What? <Is> "This": *')).toBe('What_ _Is_ _This__ _')
  })

  it('strips trailing dots and spaces, which Windows would silently remove', () => {
    expect(sanitizeSegment('Mr. Brightside...')).toBe('Mr. Brightside')
    expect(sanitizeSegment('  padded  ')).toBe('padded')
  })

  it('rejects names made only of dots, or only of separators/blank', () => {
    expect(sanitizeSegment('.')).toBe('')
    expect(sanitizeSegment('..')).toBe('')
    expect(sanitizeSegment('   ')).toBe('')
    expect(sanitizeSegment('')).toBe('')
  })

  it('prefixes reserved device names so the folder can actually be created', () => {
    for (const name of ['CON', 'prn', 'Aux', 'NUL', 'COM1', 'lpt9', 'con.txt', 'COM¹', 'LPT²', 'com³.log']) {
      expect(sanitizeSegment(name)).toBe(`_${name}`)
    }
    expect(sanitizeSegment('Console')).toBe('Console') // only the exact reserved names
    expect(sanitizeSegment('COM10')).toBe('COM10')
  })

  it('removes control characters', () => {
    expect(sanitizeSegment('A\u0000B\u001fC')).toBe('ABC')
  })

  it('cuts long names and re-trims so the cut cannot leave a trailing space or dot', () => {
    const long = `${'a'.repeat(MAX_SEGMENT_LENGTH - 1)} . extra`
    const out = sanitizeSegment(long)
    expect(out.length).toBeLessThanOrEqual(MAX_SEGMENT_LENGTH)
    expect(out).not.toMatch(/[\s.]$/)
  })

  it('never cuts an emoji in half at the length limit', () => {
    // The emoji is two UTF-16 units, so a cut right after the first would leave a lone surrogate.
    const out = sanitizeSegment(`${'a'.repeat(MAX_SEGMENT_LENGTH - 1)}😀`)
    expect(out).toBe('a'.repeat(MAX_SEGMENT_LENGTH - 1))
    expect(out).not.toMatch(/[\uD800-\uDFFF]/)
    // A whole emoji that fits is kept.
    expect(sanitizeSegment(`${'a'.repeat(MAX_SEGMENT_LENGTH - 2)}😀`)).toBe(`${'a'.repeat(MAX_SEGMENT_LENGTH - 2)}😀`)
  })

  it('handles non-string input without throwing', () => {
    expect(sanitizeSegment(undefined as unknown as string)).toBe('')
    expect(sanitizeSegment(null as unknown as string)).toBe('')
  })
})

describe('presets and preview', () => {
  it('presetIdFor recognises the presets and falls back to custom', () => {
    for (const p of FOLDER_PRESETS) expect(presetIdFor(p.template)).toBe(p.id)
    expect(presetIdFor('  {artist}  ')).toBe('artist')
    expect(presetIdFor('{artist} ({year})')).toBe(CUSTOM_PRESET_ID)
  })

  it('every preset produces valid, non-empty folders for a normal track', () => {
    for (const p of FOLDER_PRESETS) {
      const segs = expandFolderTemplate(p.template, ctx)
      expect(segs.length).toBe(p.template ? p.template.split('/').length : 0)
      segs.forEach((s) => expect(s.length).toBeGreaterThan(0))
    }
  })

  it('previewFolderPath joins the output folder, the folders and the file name', () => {
    expect(previewFolderPath('D:\\Music\\', '{artist}/{album}', ctx, 'Daft Punk - One More Time.mp3')).toBe(
      'D:\\Music\\Daft Punk\\Discovery\\Daft Punk - One More Time.mp3'
    )
    expect(previewFolderPath('D:\\Music', '', ctx, 'x.mp3')).toBe('D:\\Music\\x.mp3')
  })
})

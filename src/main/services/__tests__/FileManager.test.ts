import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, dirname, resolve, relative, isAbsolute } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ensureParentDir, PARTIAL_FOLDER_NAME, resolveOutputPath, swapExtension } from '../FileManager'

describe('FileManager', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'autotape-filemanager-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('builds "Artist - Title.ext" and creates the output dir if missing', () => {
    const nested = join(dir, 'nested', 'output')
    const path = resolveOutputPath({
      outputDir: nested,
      artist: 'Daft Punk',
      title: 'One More Time',
      format: 'mp3',
      duplicateAction: 'increment'
    })
    expect(path).toBe(join(nested, 'Daft Punk - One More Time.mp3'))
    expect(existsSync(nested)).toBe(true)
  })

  it('sanitizes filesystem-invalid characters and falls back on empty fields', () => {
    const path = resolveOutputPath({
      outputDir: dir,
      artist: '',
      title: 'AC/DC: Back <in> Black?',
      format: 'wav',
      duplicateAction: 'increment'
    })
    expect(path).toBe(join(dir, 'Unknown Artist - AC_DC_ Back _in_ Black_.wav'))
  })

  it('returns null for "skip" when the file already exists', () => {
    const existing = join(dir, 'A - B.mp3')
    writeFileSync(existing, '')
    const path = resolveOutputPath({
      outputDir: dir, artist: 'A', title: 'B', format: 'mp3', duplicateAction: 'skip'
    })
    expect(path).toBeNull()
  })

  it('overwrites (deletes then returns the same path) for "overwrite"', () => {
    const existing = join(dir, 'A - B.mp3')
    writeFileSync(existing, 'stale data')
    const path = resolveOutputPath({
      outputDir: dir, artist: 'A', title: 'B', format: 'mp3', duplicateAction: 'overwrite'
    })
    expect(path).toBe(existing)
    expect(existsSync(existing)).toBe(false)
  })

  it('increments to the next free "(n)" suffix for "increment"', () => {
    writeFileSync(join(dir, 'A - B.mp3'), '')
    writeFileSync(join(dir, 'A - B (2).mp3'), '')
    const path = resolveOutputPath({
      outputDir: dir, artist: 'A', title: 'B', format: 'mp3', duplicateAction: 'increment'
    })
    expect(path).toBe(join(dir, 'A - B (3).mp3'))
  })

  it('treats a reservedPaths entry as taken even though it does not exist on disk yet (increment)', () => {
    const reserved = new Set([join(dir, 'A - B.mp3')])
    const path = resolveOutputPath({
      outputDir: dir, artist: 'A', title: 'B', format: 'mp3', duplicateAction: 'increment', reservedPaths: reserved
    })
    expect(path).toBe(join(dir, 'A - B (2).mp3'))
    expect(existsSync(join(dir, 'A - B.mp3'))).toBe(false) // still nothing actually on disk
  })

  it('treats a reservedPaths entry as taken even though it does not exist on disk yet (skip)', () => {
    const reserved = new Set([join(dir, 'A - B.mp3')])
    const path = resolveOutputPath({
      outputDir: dir, artist: 'A', title: 'B', format: 'mp3', duplicateAction: 'skip', reservedPaths: reserved
    })
    expect(path).toBeNull()
  })

  it('skips a reserved "(n)" candidate too, not just the reserved base name', () => {
    writeFileSync(join(dir, 'A - B.mp3'), '') // base name already on disk (first recording, done)
    const reserved = new Set([join(dir, 'A - B (2).mp3')]) // "(2)" claimed by a second in-flight finalize
    const path = resolveOutputPath({
      outputDir: dir, artist: 'A', title: 'B', format: 'mp3', duplicateAction: 'increment', reservedPaths: reserved
    })
    expect(path).toBe(join(dir, 'A - B (3).mp3'))
  })

  it('swapExtension replaces only the extension, keeping dir and basename', () => {
    const wav = join(dir, 'sub', 'A - B.wav')
    expect(swapExtension(wav, 'mp3')).toBe(join(dir, 'sub', 'A - B.mp3'))
  })

  it('resolves a path-traversal attempt in artist/title to a plain in-dir filename', () => {
    const path = resolveOutputPath({
      outputDir: dir,
      artist: '..\\..\\..\\Windows\\System32',
      title: '../../etc/passwd',
      format: 'mp3',
      duplicateAction: 'increment'
    })
    expect(path).not.toBeNull()
    expect(dirname(path!)).toBe(resolve(dir))
    expect(existsSync(dirname(path!))).toBe(true)
  })

  it('falls back to "Unknown Artist/Title" when artist/title sanitize to bare dots', () => {
    const path = resolveOutputPath({
      outputDir: dir,
      artist: '..',
      title: '...',
      format: 'mp3',
      duplicateAction: 'increment'
    })
    expect(path).toBe(join(dir, 'Unknown Artist - Unknown Title.mp3'))
  })

  describe('partial songs', () => {
    const base = { artist: 'Daft Punk', title: 'One More Time', format: 'mp3' as const, duplicateAction: 'increment' as const }

    it('puts a partial song in the _partial folder under the output folder', () => {
      expect(resolveOutputPath({ ...base, outputDir: dir, partial: true })).toBe(
        join(dir, PARTIAL_FOLDER_NAME, 'Daft Punk - One More Time.mp3')
      )
      expect(PARTIAL_FOLDER_NAME).toBe('_partial')
    })

    it('keeps the folder template inside _partial', () => {
      const path = resolveOutputPath({ ...base, outputDir: dir, album: 'Discovery', folderTemplate: '{artist}/{album}', partial: true })
      expect(path).toBe(join(dir, '_partial', 'Daft Punk', 'Discovery', 'Daft Punk - One More Time.mp3'))
    })

    it('leaves a song that is not partial exactly where it was', () => {
      expect(resolveOutputPath({ ...base, outputDir: dir })).toBe(join(dir, 'Daft Punk - One More Time.mp3'))
      expect(resolveOutputPath({ ...base, outputDir: dir, partial: false })).toBe(join(dir, 'Daft Punk - One More Time.mp3'))
    })

    it('does not create _partial while resolving', () => {
      resolveOutputPath({ ...base, outputDir: dir, partial: true })
      expect(existsSync(join(dir, '_partial'))).toBe(false)
    })

    it('judges duplicates separately: a partial copy does not block the whole song, nor the other way round', () => {
      const partial = resolveOutputPath({ ...base, outputDir: dir, partial: true })!
      ensureParentDir(partial)
      writeFileSync(partial, 'x')
      // The whole song is not a duplicate of the partial one.
      expect(resolveOutputPath({ ...base, outputDir: dir, duplicateAction: 'skip' })).toBe(join(dir, 'Daft Punk - One More Time.mp3'))
      // A second partial copy is.
      expect(resolveOutputPath({ ...base, outputDir: dir, partial: true, duplicateAction: 'skip' })).toBeNull()
      expect(resolveOutputPath({ ...base, outputDir: dir, partial: true })).toBe(
        join(dir, '_partial', 'Daft Punk - One More Time (2).mp3')
      )
    })

    it('a whole song never goes into _partial, even for an artist or album of that name', () => {
      for (const artist of ['_partial', '_PARTIAL', '_Partial']) {
        const path = resolveOutputPath({ ...base, artist, outputDir: dir, folderTemplate: '{artist}' })!
        const first = relative(resolve(dir), resolve(path)).split(/[\\/]/)[0]
        expect(first.toLowerCase(), artist).not.toBe('_partial')
      }
      // The same name for a partial song is just a folder inside _partial.
      expect(resolveOutputPath({ ...base, artist: '_partial', outputDir: dir, folderTemplate: '{artist}', partial: true })).toBe(
        join(dir, '_partial', '_partial', '_partial - One More Time.mp3')
      )
    })

    it('honours reservedPaths inside _partial', () => {
      const target = join(dir, '_partial', 'Daft Punk - One More Time.mp3')
      expect(resolveOutputPath({ ...base, outputDir: dir, partial: true, reservedPaths: new Set([target]) })).toBe(
        join(dir, '_partial', 'Daft Punk - One More Time (2).mp3')
      )
    })

    it('hostile metadata and templates stay inside _partial', () => {
      const path = resolveOutputPath({
        ...base, outputDir: dir, artist: '..\\..\\..\\Windows', album: '../../etc', folderTemplate: '..\\..\\Windows/C:\\Temp/{artist}/{album}', partial: true
      })!
      // A folder may be NAMED ".._x" (separators in it were replaced); what matters is that no
      // segment of the way from _partial to the file is "..".
      const segments = relative(resolve(join(dir, '_partial')), resolve(path)).split(/[\\/]/)
      expect(segments).not.toContain('..')
      expect(isAbsolute(relative(resolve(join(dir, '_partial')), resolve(path)))).toBe(false)
    })

    it('a too-long path falls back to _partial itself, never to the output folder of whole songs', () => {
      const longName = 'A'.repeat(70)
      const deepDir = join(dir, 'x'.repeat(80))
      const path = resolveOutputPath({
        ...base, outputDir: deepDir, artist: longName, album: longName, folderTemplate: '{artist}/{album}/{artist}/{album}', partial: true
      })!
      expect(path.length).toBeLessThanOrEqual(260)
      // Directly in _partial: no template folders, and not among the whole songs.
      expect(relative(resolve(deepDir), resolve(path)).split(/[\\/]/)).toHaveLength(2)
      expect(relative(resolve(deepDir), resolve(path)).startsWith('_partial')).toBe(true)
    })
  })

  describe('probe: a look at the duplicate rule that changes nothing', () => {
    const base = { artist: 'Daft Punk', title: 'One More Time', format: 'mp3' as const }

    it('with "overwrite" leaves the existing file alone, where a normal call deletes it', () => {
      const file = join(dir, 'Daft Punk - One More Time.mp3')
      writeFileSync(file, 'whole song')
      expect(resolveOutputPath({ ...base, outputDir: dir, duplicateAction: 'overwrite', probe: true })).toBe(file)
      expect(existsSync(file)).toBe(true)
      expect(resolveOutputPath({ ...base, outputDir: dir, duplicateAction: 'overwrite' })).toBe(file)
      expect(existsSync(file)).toBe(false)
    })

    it('answers like a normal call for "skip" and "increment"', () => {
      writeFileSync(join(dir, 'Daft Punk - One More Time.mp3'), 'x')
      expect(resolveOutputPath({ ...base, outputDir: dir, duplicateAction: 'skip', probe: true })).toBeNull()
      expect(resolveOutputPath({ ...base, outputDir: dir, duplicateAction: 'increment', probe: true })).toBe(
        join(dir, 'Daft Punk - One More Time (2).mp3')
      )
    })
  })

  describe('folder templates', () => {
    const base = { artist: 'Daft Punk', title: 'One More Time', format: 'mp3' as const, duplicateAction: 'increment' as const }
    const at = (y: number, m: number, d: number): number => new Date(y, m - 1, d, 12).getTime()

    it('saves into artist/album subfolders, keeping the "Artist - Title" file name', () => {
      const path = resolveOutputPath({ ...base, outputDir: dir, album: 'Discovery', folderTemplate: '{artist}/{album}' })
      expect(path).toBe(join(dir, 'Daft Punk', 'Discovery', 'Daft Punk - One More Time.mp3'))
    })

    it('saves into a date folder from the recording start time', () => {
      const path = resolveOutputPath({ ...base, outputDir: dir, folderTemplate: '{date}', recordedAt: at(2026, 10, 1) })
      expect(path).toBe(join(dir, '2026-10-01', 'Daft Punk - One More Time.mp3'))
    })

    it('an empty or missing template is exactly the old flat behaviour', () => {
      expect(resolveOutputPath({ ...base, outputDir: dir })).toBe(join(dir, 'Daft Punk - One More Time.mp3'))
      expect(resolveOutputPath({ ...base, outputDir: dir, folderTemplate: '' })).toBe(join(dir, 'Daft Punk - One More Time.mp3'))
    })

    it('does NOT create the subfolders while resolving (a skipped recording must leave nothing behind)', () => {
      resolveOutputPath({ ...base, outputDir: dir, folderTemplate: '{artist}/{album}', album: 'Discovery' })
      expect(existsSync(join(dir, 'Daft Punk'))).toBe(false)
    })

    it('ensureParentDir creates them on demand, and is safe to call twice', () => {
      const path = join(dir, 'Daft Punk', 'Discovery', 'x.mp3')
      ensureParentDir(path)
      ensureParentDir(path)
      expect(existsSync(join(dir, 'Daft Punk', 'Discovery'))).toBe(true)
    })

    it('judges duplicates inside the destination folder only', () => {
      const first = resolveOutputPath({ ...base, outputDir: dir, folderTemplate: '{date}', recordedAt: at(2026, 10, 1) })!
      ensureParentDir(first)
      writeFileSync(first, 'x')

      // Same song, same day -> duplicate in that folder.
      expect(resolveOutputPath({ ...base, outputDir: dir, folderTemplate: '{date}', recordedAt: at(2026, 10, 1), duplicateAction: 'skip' })).toBeNull()
      expect(resolveOutputPath({ ...base, outputDir: dir, folderTemplate: '{date}', recordedAt: at(2026, 10, 1) })).toBe(
        join(dir, '2026-10-01', 'Daft Punk - One More Time (2).mp3')
      )
      // Same song on another day -> different folder, not a duplicate.
      expect(resolveOutputPath({ ...base, outputDir: dir, folderTemplate: '{date}', recordedAt: at(2026, 10, 2), duplicateAction: 'skip' })).toBe(
        join(dir, '2026-10-02', 'Daft Punk - One More Time.mp3')
      )
    })

    it('honours reservedPaths for in-flight writes inside subfolders', () => {
      const target = join(dir, 'Daft Punk', 'Daft Punk - One More Time.mp3')
      const path = resolveOutputPath({ ...base, outputDir: dir, folderTemplate: '{artist}', reservedPaths: new Set([target]) })
      expect(path).toBe(join(dir, 'Daft Punk', 'Daft Punk - One More Time (2).mp3'))
    })

    it('hostile artist/album metadata cannot place a file outside the output folder', () => {
      const path = resolveOutputPath({
        ...base, outputDir: dir, artist: '..\..\..\Windows', album: '../../etc', folderTemplate: '{artist}/{album}'
      })!
      const rel = relative(resolve(dir), resolve(path))
      expect(rel.startsWith('..')).toBe(false)
      expect(isAbsolute(rel)).toBe(false)
    })

    it('a hostile template cannot place a file outside the output folder either', () => {
      const path = resolveOutputPath({ ...base, outputDir: dir, folderTemplate: '..\..\Windows/C:\Temp' })!
      const rel = relative(resolve(dir), resolve(path))
      expect(rel.startsWith('..')).toBe(false)
      expect(isAbsolute(rel)).toBe(false)
    })

    it('shortens folder names, or falls back to the output folder, rather than exceed the path limit', () => {
      const longName = 'A'.repeat(70)
      const deepDir = join(dir, 'x'.repeat(100)) // a long output folder eats most of the budget
      const path = resolveOutputPath({
        ...base, outputDir: deepDir, artist: longName, album: longName, folderTemplate: '{artist}/{album}/{artist}/{album}'
      })!
      expect(path.length).toBeLessThanOrEqual(260)
    })

    it('increment still terminates inside a subfolder', () => {
      const folder = join(dir, 'Daft Punk')
      ensureParentDir(join(folder, 'x'))
      writeFileSync(join(folder, 'Daft Punk - One More Time.mp3'), 'x')
      writeFileSync(join(folder, 'Daft Punk - One More Time (2).mp3'), 'x')
      expect(resolveOutputPath({ ...base, outputDir: dir, folderTemplate: '{artist}' })).toBe(
        join(folder, 'Daft Punk - One More Time (3).mp3')
      )
    })
  })
})

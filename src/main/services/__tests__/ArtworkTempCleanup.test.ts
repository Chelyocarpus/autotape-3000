import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ART_MAX_AGE_MS,
  ART_PRUNE_INTERVAL_MS,
  startArtworkTempCleanup,
  sweepArtworkTempFiles
} from '../ArtworkTempCleanup'

vi.mock('../log', () => ({ log: vi.fn(), logWarn: vi.fn(), logDebug: vi.fn() }))

// Calls through to the real unlinkSync unless a test makes it fail, to reach the delete-failed path.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  const unlinkSync = vi.fn(actual.unlinkSync)
  return { ...actual, unlinkSync, default: { ...actual, unlinkSync } }
})

const HOUR = 60 * 60 * 1000

describe('sweepArtworkTempFiles', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'autotape-art-test-'))
  })
  afterEach(() => {
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  })

  const put = (name: string, ageMs = 0): string => {
    const p = join(dir, name)
    writeFileSync(p, 'x')
    const t = (Date.now() - ageMs) / 1000
    utimesSync(p, t, t)
    return p
  }

  it('deletes every cover file at startup (age 0), current and old naming, and leaves other files', () => {
    const fresh = put('autotape_art_0123456789abcdef.jpg')
    const old = put('autotape_art_01234567.png')
    const partial = put('autotape_art_0123456789abcdef.webp.89abcdef.part')
    const wav = put('autotape_0123.wav')
    const notes = put('notes.txt')
    const lookalike = put('my_autotape_art_0123456789abcdef.jpg')
    const wrongExt = put('autotape_art_0123456789abcdef.exe')
    const cache = put('autotape_art_cache.json')

    const r = sweepArtworkTempFiles({ olderThanMs: 0, dir })

    expect(r).toEqual({ deleted: 3, failed: 0, complete: true })
    for (const p of [fresh, old, partial]) expect(existsSync(p)).toBe(false)
    for (const p of [wav, notes, lookalike, wrongExt, cache]) expect(existsSync(p)).toBe(true)
  })

  it('removes the cache file only when asked to', () => {
    const cache = put('autotape_art_cache.json')
    sweepArtworkTempFiles({ olderThanMs: 0, dir })
    expect(existsSync(cache)).toBe(true)
    sweepArtworkTempFiles({ olderThanMs: 0, removeCache: true, dir })
    expect(existsSync(cache)).toBe(false)
  })

  describe('age cut-off (a cover that may still be in use is kept)', () => {
    it('keeps a cover just inside the age and deletes one just past it', () => {
      const now = Date.now()
      const inside = put('autotape_art_aaaaaaaaaaaaaaaa.jpg', ART_MAX_AGE_MS - HOUR)
      const past = put('autotape_art_bbbbbbbbbbbbbbbb.jpg', ART_MAX_AGE_MS + HOUR)

      const r = sweepArtworkTempFiles({ olderThanMs: ART_MAX_AGE_MS, dir, now })

      expect(r.deleted).toBe(1)
      expect(existsSync(inside)).toBe(true)
      expect(existsSync(past)).toBe(false)
    })

    it('keeps a cover the script touched again, however long ago it was first written', () => {
      const p = put('autotape_art_cccccccccccccccc.jpg', ART_MAX_AGE_MS + 5 * HOUR)
      const t = Date.now() / 1000
      utimesSync(p, t, t) // what the script does when it reuses the file
      sweepArtworkTempFiles({ olderThanMs: ART_MAX_AGE_MS, dir })
      expect(existsSync(p)).toBe(true)
    })

    it.each([NaN, -1, Infinity, -Infinity])('deletes nothing and reports incomplete for age %s', (bad) => {
      const p = put('autotape_art_dddddddddddddddd.jpg', 100 * HOUR)
      const r = sweepArtworkTempFiles({ olderThanMs: bad, dir })
      expect(r).toEqual({ deleted: 0, failed: 0, complete: false })
      expect(existsSync(p)).toBe(true)
    })
  })

  describe('only regular files', () => {
    it('leaves a folder with a cover-like name, and what is inside it', () => {
      const folder = join(dir, 'autotape_art_0123456789abcdef.jpg')
      mkdirSync(folder)
      const inner = join(folder, 'keep.txt')
      writeFileSync(inner, 'x')

      const r = sweepArtworkTempFiles({ olderThanMs: 0, dir })

      expect(r.deleted).toBe(0)
      expect(existsSync(inner)).toBe(true)
    })

    it('does not follow a symlink with a cover-like name', () => {
      const target = join(dir, 'precious.txt')
      writeFileSync(target, 'x')
      const link = join(dir, 'autotape_art_0123456789abcdef.png')
      try {
        symlinkSync(target, link)
      } catch {
        return // creating symlinks needs a privilege some Windows setups lack
      }
      const r = sweepArtworkTempFiles({ olderThanMs: 0, dir })
      expect(r.deleted).toBe(0)
      expect(existsSync(target)).toBe(true)
    })
  })

  it('a second sweep over what is already gone finds nothing and is clean', () => {
    put('autotape_art_eeeeeeeeeeeeeeee.jpg')
    expect(sweepArtworkTempFiles({ olderThanMs: 0, dir }).deleted).toBe(1)
    expect(sweepArtworkTempFiles({ olderThanMs: 0, dir })).toEqual({ deleted: 0, failed: 0, complete: true })
  })

  it('counts a file it cannot delete as failed, and still deletes the rest', () => {
    const stuck = put('autotape_art_aaaaaaaaaaaaaaaa.jpg')
    const other = put('autotape_art_bbbbbbbbbbbbbbbb.jpg')
    vi.mocked(unlinkSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
    })

    const r = sweepArtworkTempFiles({ olderThanMs: 0, dir })

    expect(r).toEqual({ deleted: 1, failed: 1, complete: true })
    // readdir order is not promised, so only the counts say which one was refused.
    expect([existsSync(stuck), existsSync(other)].filter(Boolean)).toHaveLength(1)
  })

  it('treats a file that vanished before the delete as done, not failed', () => {
    put('autotape_art_aaaaaaaaaaaaaaaa.jpg')
    vi.mocked(unlinkSync).mockImplementationOnce((p) => {
      rmSync(p as string) // someone else removed it first
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    })
    expect(sweepArtworkTempFiles({ olderThanMs: 0, dir })).toEqual({ deleted: 0, failed: 0, complete: true })
  })

  it('reports an incomplete sweep when the entry cap is hit, and the next sweep finishes the job', () => {
    for (let i = 0; i < 8; i++) writeFileSync(join(dir, `autotape_art_${i.toString(16).padStart(16, '0')}.jpg`), '')

    const first = sweepArtworkTempFiles({ olderThanMs: 0, dir, maxEntries: 5 })
    expect(first).toEqual({ deleted: 5, failed: 0, complete: false })

    const second = sweepArtworkTempFiles({ olderThanMs: 0, dir, maxEntries: 5 })
    expect(second).toEqual({ deleted: 3, failed: 0, complete: true })
  })

  it('reports an unreadable folder as incomplete instead of throwing', () => {
    const r = sweepArtworkTempFiles({ olderThanMs: 0, dir: join(dir, 'does-not-exist') })
    expect(r).toEqual({ deleted: 0, failed: 0, complete: false })
  })
})

describe('startArtworkTempCleanup', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'autotape-art-start-'))
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  })
  afterEach(() => {
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  })

  it('sweeps everything at once, including the cache file', () => {
    const leftover = join(dir, 'autotape_art_0123456789abcdef.jpg')
    const cache = join(dir, 'autotape_art_cache.json')
    writeFileSync(leftover, 'x')
    writeFileSync(cache, '{}')

    const stop = startArtworkTempCleanup(dir)
    stop()

    expect(existsSync(leftover)).toBe(false)
    expect(existsSync(cache)).toBe(false)
  })

  it('then prunes by age each hour, keeps the cache file, and stops when told to', () => {
    const stop = startArtworkTempCleanup(dir)
    const cache = join(dir, 'autotape_art_cache.json')
    writeFileSync(cache, '{}')
    const later = join(dir, 'autotape_art_fedcba9876543210.png')
    writeFileSync(later, 'x')

    vi.advanceTimersByTime(ART_PRUNE_INTERVAL_MS)
    expect(existsSync(later)).toBe(true) // an hour old: still in use
    vi.advanceTimersByTime(ART_MAX_AGE_MS)
    expect(existsSync(later)).toBe(false) // unused past the max age
    expect(existsSync(cache)).toBe(true) // the running script owns it

    stop()
    const afterStop = join(dir, 'autotape_art_1111111111111111.png')
    writeFileSync(afterStop, 'x')
    vi.advanceTimersByTime(ART_MAX_AGE_MS * 2)
    expect(existsSync(afterStop)).toBe(true)
  })
})

import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let testTmpDir: string

// A plain require() (not a statically-analyzed import) resolves via Node's real
// module loader rather than Vitest's mocked graph, so this stays the genuine
// os.tmpdir() even though the 'os' module is mocked below for everything else.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const realTmpdir: () => string = require('os').tmpdir

// `default` is replaced too: the source reaches `os` through it as well as through the named export.
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>()
  const tmpdir = () => testTmpDir
  return { ...actual, tmpdir, default: { ...actual, tmpdir } }
})

describe('LosslessSourceCache', () => {
  beforeEach(() => {
    testTmpDir = mkdtempSync(join(realTmpdir(), 'autotape-lossless-'))
    vi.resetModules()
  })

  afterEach(() => {
    rmSync(testTmpDir, { recursive: true, force: true })
  })

  it('evicts the oldest-registered entry once the retention cap is exceeded, deleting its file', async () => {
    const { LosslessSourceCache, MAX_RETAINED_SOURCES } = await import('../LosslessSourceCache')

    const wavPaths: string[] = []
    for (let i = 0; i < MAX_RETAINED_SOURCES + 3; i++) {
      const wav = join(testTmpDir, `autotape_${i}.wav`)
      writeFileSync(wav, 'x')
      wavPaths.push(wav)
      LosslessSourceCache.register(`C:\\out\\song${i}.mp3`, wav, 0)
    }

    // The 3 oldest registrations (0, 1, 2) were pushed out and their files deleted.
    expect(LosslessSourceCache.get('C:\\out\\song0.mp3')).toBeNull()
    expect(LosslessSourceCache.get('C:\\out\\song1.mp3')).toBeNull()
    expect(LosslessSourceCache.get('C:\\out\\song2.mp3')).toBeNull()
    expect(existsSync(wavPaths[0])).toBe(false)
    expect(existsSync(wavPaths[1])).toBe(false)
    expect(existsSync(wavPaths[2])).toBe(false)

    // The most recent MAX_RETAINED_SOURCES registrations remain retained and untouched.
    expect(LosslessSourceCache.get('C:\\out\\song3.mp3')?.path).toBe(wavPaths[3])
    const lastIdx = MAX_RETAINED_SOURCES + 2
    expect(LosslessSourceCache.get(`C:\\out\\song${lastIdx}.mp3`)?.path).toBe(wavPaths[lastIdx])
    expect(existsSync(wavPaths[lastIdx])).toBe(true)
  })

  it('deletes the previous file when the same output path is re-registered with a different source', async () => {
    const { LosslessSourceCache } = await import('../LosslessSourceCache')
    const first = join(testTmpDir, 'autotape_first.wav')
    const second = join(testTmpDir, 'autotape_second.wav')
    writeFileSync(first, 'x')
    writeFileSync(second, 'x')

    LosslessSourceCache.register('C:\\out\\song.mp3', first, 0)
    LosslessSourceCache.register('C:\\out\\song.mp3', second, 0)

    expect(existsSync(first)).toBe(false)
    expect(LosslessSourceCache.get('C:\\out\\song.mp3')?.path).toBe(second)
  })

  it('does not delete the file when the same output path is re-registered with the SAME source', async () => {
    const { LosslessSourceCache } = await import('../LosslessSourceCache')
    const wav = join(testTmpDir, 'autotape_same.wav')
    writeFileSync(wav, 'x')

    LosslessSourceCache.register('C:\\out\\song.mp3', wav, 0)
    LosslessSourceCache.register('C:\\out\\song.mp3', wav, 0)

    expect(existsSync(wav)).toBe(true)
    expect(LosslessSourceCache.get('C:\\out\\song.mp3')?.path).toBe(wav)
  })

  it('returns null for an output path that was never registered', async () => {
    const { LosslessSourceCache } = await import('../LosslessSourceCache')
    expect(LosslessSourceCache.get('C:\\out\\never-recorded.mp3')).toBeNull()
  })

  it('get() self-heals and returns null when the retained file was deleted externally', async () => {
    const { LosslessSourceCache } = await import('../LosslessSourceCache')
    const wav = join(testTmpDir, 'autotape_external.wav')
    writeFileSync(wav, 'x')
    LosslessSourceCache.register('C:\\out\\song.mp3', wav, 0)

    // Simulate external deletion (e.g. antivirus, manual cleanup) that bypasses
    // this module's own register()/evict() bookkeeping entirely.
    rmSync(wav)

    expect(LosslessSourceCache.get('C:\\out\\song.mp3')).toBeNull()
    // The stale mapping must be dropped too, not just masked — re-registering
    // a fresh source for the same key should not attempt to delete the (already
    // gone) old path a second time or otherwise misbehave.
    const fresh = join(testTmpDir, 'autotape_fresh.wav')
    writeFileSync(fresh, 'x')
    LosslessSourceCache.register('C:\\out\\song.mp3', fresh, 0)
    expect(LosslessSourceCache.get('C:\\out\\song.mp3')?.path).toBe(fresh)
  })

  it('evict() removes the cache entry without deleting its file', async () => {
    const { LosslessSourceCache } = await import('../LosslessSourceCache')
    const wav = join(testTmpDir, 'autotape_evict.wav')
    writeFileSync(wav, 'x')
    LosslessSourceCache.register('C:\\out\\song.mp3', wav, 0)

    LosslessSourceCache.evict('C:\\out\\song.mp3')

    expect(LosslessSourceCache.get('C:\\out\\song.mp3')).toBeNull()
    expect(existsSync(wav)).toBe(true)
  })

  describe('the part of the recording that is in the file (#73)', () => {
    const out = 'C:\\out\\song.mp3'
    const wav = (name: string): string => {
      const path = join(testTmpDir, `autotape_${name}.wav`)
      writeFileSync(path, 'x')
      return path
    }

    it('moves with every trim, and never reaches past the end of the file', async () => {
      const { LosslessSourceCache } = await import('../LosslessSourceCache')
      const path = wav('a')
      LosslessSourceCache.register(out, path, 23, 180)
      expect(LosslessSourceCache.get(out)).toEqual({ path, startSec: 23, endSec: 203 })

      LosslessSourceCache.trimmed(out, LosslessSourceCache.get(out)!, 10, 60)
      expect(LosslessSourceCache.get(out)).toEqual({ path, startSec: 33, endSec: 83 })

      LosslessSourceCache.trimmed(out, LosslessSourceCache.get(out)!, 5, 50.4)
      expect(LosslessSourceCache.get(out)).toEqual({ path, startSec: 38, endSec: 83 })
    })

    it('drops the entry of a newer recording when an older trim ends, because the file is the older one', async () => {
      const { LosslessSourceCache } = await import('../LosslessSourceCache')
      LosslessSourceCache.register(out, wav('old'), 23)
      const old = LosslessSourceCache.get(out)!
      const path = wav('new')
      LosslessSourceCache.register(out, path, 7)

      expect(LosslessSourceCache.get(out)).toEqual({ path, startSec: 7, endSec: undefined })

      LosslessSourceCache.trimmed(out, old, 10, 60)
      expect(LosslessSourceCache.get(out)).toBeNull()
    })
  })

  // sweepOrphanedLosslessSources() scans os.tmpdir(), which the mock above points at `testTmpDir`,
  // so these tests write only into their own private folder and don't depend on the size of the real temp folder.
  it('sweeps orphaned autotape_*.wav files left in tmpdir, ignoring unrelated files', async () => {
    const orphanA = join(testTmpDir, 'autotape_sweep-a.wav')
    const orphanB = join(testTmpDir, 'autotape_sweep-b.wav')
    const unrelated = join(testTmpDir, 'sweep-notes.txt')
    const wrongPrefix = join(testTmpDir, 'other_autotape_sweep-looking.wav')
    const wrongSuffix = join(testTmpDir, 'autotape_sweep-c.txt')
    for (const p of [orphanA, orphanB, unrelated, wrongPrefix, wrongSuffix]) writeFileSync(p, 'x')

    const { sweepOrphanedLosslessSources, SWEEP_MIN_AGE_MS } = await import('../LosslessSourceCache')
    sweepOrphanedLosslessSources(Date.now() + SWEEP_MIN_AGE_MS + 1_000)

    expect(existsSync(orphanA)).toBe(false)
    expect(existsSync(orphanB)).toBe(false)
    expect(existsSync(unrelated)).toBe(true)
    expect(existsSync(wrongPrefix)).toBe(true)
    expect(existsSync(wrongSuffix)).toBe(true)
  })

  it('leaves a file alone that another running Autotape may still be saving', async () => {
    const { sweepOrphanedLosslessSources, SWEEP_MIN_AGE_MS } = await import('../LosslessSourceCache')
    const fresh = join(testTmpDir, 'autotape_fresh.wav')
    writeFileSync(fresh, 'x')
    sweepOrphanedLosslessSources()
    sweepOrphanedLosslessSources(Date.now() + SWEEP_MIN_AGE_MS - 5_000)
    expect(existsSync(fresh)).toBe(true)
    // A clock that was set back must not keep files for ever.
    sweepOrphanedLosslessSources(Date.now() - 86_400_000)
    expect(existsSync(fresh)).toBe(false)
  })

  it('keeps the marked recording of a song that could not be saved for 30 days, then removes it with its mark', async () => {
    const { sweepOrphanedLosslessSources, markKept } = await import('../LosslessSourceCache')
    const wav = join(testTmpDir, 'autotape_kept.wav')
    writeFileSync(wav, 'x')
    expect(markKept(wav)).toBe(true)
    const day = 86_400_000
    sweepOrphanedLosslessSources(Date.now() + 29 * day)
    sweepOrphanedLosslessSources(Date.now() - 2 * day) // the clock was set back
    expect(existsSync(wav)).toBe(true)
    sweepOrphanedLosslessSources(Date.now() + 31 * day)
    expect(readdirSync(testTmpDir)).toEqual([])
  })

  it('removes a mark whose recording is gone', async () => {
    const { sweepOrphanedLosslessSources, markKept } = await import('../LosslessSourceCache')
    expect(markKept(join(testTmpDir, 'autotape_saved-after-all.wav'))).toBe(true)
    writeFileSync(join(testTmpDir, 'other.wav.keep'), '')
    sweepOrphanedLosslessSources()
    expect(readdirSync(testTmpDir)).toEqual(['other.wav.keep'])
  })

  it('only looks at the first MAX_SWEEP_ENTRIES names in a huge tmpdir and leaves the rest alone', async () => {
    const extra = 3
    const { sweepOrphanedLosslessSources, MAX_SWEEP_ENTRIES, SWEEP_MIN_AGE_MS } = await import('../LosslessSourceCache')
    const names = Array.from({ length: MAX_SWEEP_ENTRIES + extra }, (_, i) => `autotape_big-${i}.wav`)
    for (const n of names) writeFileSync(join(testTmpDir, n), '')

    sweepOrphanedLosslessSources(Date.now() + SWEEP_MIN_AGE_MS + 1_000)

    // Which names fall past the limit depends on the filesystem's listing order, so count them.
    expect(readdirSync(testTmpDir)).toHaveLength(extra)
  }, 60_000)

  it('does nothing, without throwing, when tmpdir cannot be listed', async () => {
    const gone = join(testTmpDir, 'missing')
    const { sweepOrphanedLosslessSources } = await import('../LosslessSourceCache')
    const real = testTmpDir
    testTmpDir = gone
    try {
      expect(() => sweepOrphanedLosslessSources()).not.toThrow()
    } finally {
      testTmpDir = real // afterEach removes the real folder, not the missing one
    }
  })
})

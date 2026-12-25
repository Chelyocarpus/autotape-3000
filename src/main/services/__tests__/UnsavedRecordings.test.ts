import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { basename, dirname, join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** The error every move of a WAV out of the temp folder fails with, or '' when moving works. */
const move = vi.hoisted(() => ({ fails: '', copyFails: false }))
const failure = vi.hoisted(() => (code: string) => Object.assign(new Error(`${code}: failed`), { code }))
vi.mock('fs', async (original) => {
  const real = await original<typeof import('fs')>()
  const renameSync: typeof real.renameSync = (from, to) => {
    if (move.fails && /autotape_\w+\.wav$/.test(String(from))) throw failure(move.fails)
    real.renameSync(from, to)
  }
  return { ...real, default: { ...real, renameSync }, renameSync }
})
vi.mock('fs/promises', async (original) => {
  const real = await original<typeof import('fs/promises')>()
  const { writeFileSync: write } = await import('fs')
  const copyFile = async (from: string, to: string): Promise<void> => {
    if (!move.copyFails) return real.copyFile(from, to)
    write(to, 'half')
    throw failure('ENOSPC')
  }
  return { ...real, default: { ...real, copyFile }, copyFile }
})
vi.mock('../log', () => ({ log: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))
vi.mock('../FfmpegResolver', () => ({ getFfmpegPath: () => 'ffmpeg' }))

import { saveProblem, UnsavedRecordings } from '../UnsavedRecordings'

const song = { artist: 'Artist', title: 'Song' }
const at = new Date(2026, 11, 25, 14, 3, 22)

describe('UnsavedRecordings', () => {
  let root = ''
  let dir = ''
  let count = 0
  const wav = (bytes = 4000): string => {
    const path = join(root, `autotape_${count++}.wav`)
    writeFileSync(path, Buffer.alloc(bytes, count))
    return path
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'autotape-unsaved-'))
    dir = join(root, 'data', 'unsaved')
    Object.assign(move, { fails: '', copyFails: false })
  })
  afterEach(() => {
    vi.useRealTimers()
    rmSync(root, { recursive: true, force: true })
  })

  it('moves the recording into its folder, under the name of the song and the time', async () => {
    const from = wav()
    const sound = readFileSync(from)
    const kept = await new UnsavedRecordings(dir).keep(from, song, at)
    expect(dirname(kept!)).toBe(dir)
    expect(basename(kept!)).toMatch(/^Artist - Song \[2026-12-25 14\.03\.22 [0-9a-f]{8}\]\.wav$/)
    expect(readFileSync(kept!).equals(sound)).toBe(true)
    expect(existsSync(from)).toBe(false)
  })

  it('never puts one recording over another, also when two are kept at once', async () => {
    const unsaved = new UnsavedRecordings(dir)
    const kept = await Promise.all([wav(), wav(), wav()].map((path) => unsaved.keep(path, song, at)))
    expect(new Set(kept).size).toBe(3)
    expect(new Set(kept.map((path) => readFileSync(path!)[0])).size).toBe(3)
  })

  it.each([
    ['no file', () => join(root, 'autotape_none.wav')],
    ['a file without sound', () => wav(78)]
  ])('has nothing to keep for %s', async (_what, path) => {
    expect(await new UnsavedRecordings(dir).keep(path(), song, at)).toBeNull()
    expect(existsSync(dir)).toBe(false)
  })

  it.each([
    ['control characters', { artist: 'A\u0000B', title: 'C\nD' }],
    ['a very long title', { artist: 'Artist', title: '😀'.repeat(2000) }],
    ['characters Windows does not allow', { artist: 'AC/DC', title: 'What? <1:2>' }],
    ['a way out of the folder', { artist: '..', title: '..\\..\\x' }]
  ])('gives a usable name to a title with %s', async (_what, odd) => {
    const kept = await new UnsavedRecordings(dir).keep(wav(), odd, at)
    expect(dirname(kept!)).toBe(dir)
    expect(readdirSync(dir)).toEqual([basename(kept!)])
  })

  it('copies it when the temp folder is on another drive, and removes the original', async () => {
    move.fails = 'EXDEV'
    const from = wav()
    const kept = await new UnsavedRecordings(dir).keep(from, song, at)
    expect(dirname(kept!)).toBe(dir)
    expect(existsSync(from)).toBe(false)
    expect(readdirSync(dir)).toHaveLength(1)
  })

  it('leaves it in the temp folder, marked, when that copy fails; no half file stays', async () => {
    Object.assign(move, { fails: 'EXDEV', copyFails: true })
    const from = wav()
    expect(await new UnsavedRecordings(dir).keep(from, song, at)).toBe(from)
    expect(existsSync(from) && existsSync(`${from}.keep`)).toBe(true)
    expect(readdirSync(dir)).toEqual([])
  })

  it('leaves it in the temp folder, marked, when it is blocked for good or the folder cannot be made', async () => {
    vi.useFakeTimers()
    move.fails = 'EBUSY'
    const blocked = wav()
    const kept = new UnsavedRecordings(dir).keep(blocked, song, at)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await kept).toBe(blocked)
    expect(existsSync(`${blocked}.keep`)).toBe(true)

    move.fails = ''
    writeFileSync(join(root, 'a file'), '')
    const other = wav()
    expect(await new UnsavedRecordings(join(root, 'a file', 'unsaved')).keep(other, song, at)).toBe(other)
    expect(existsSync(`${other}.keep`)).toBe(true)
  })

  it('does not say that it was kept when it could be neither moved nor marked', async () => {
    writeFileSync(join(root, 'a file'), '')
    const from = wav()
    mkdirSync(`${from}.keep`) // so that no mark can be written
    expect(await new UnsavedRecordings(join(root, 'a file', 'unsaved')).keep(from, song, at)).toBeNull()
    expect(existsSync(from)).toBe(true)
  })

  it('also clears away a copy that was cut off, once over the limit', async () => {
    mkdirSync(dir, { recursive: true })
    const part = join(dir, 'A - B [2026-12-24 10.00.00 0123abcd].wav.part')
    writeFileSync(part, Buffer.alloc(9_000))
    utimesSync(part, 1000, 1000)
    await new UnsavedRecordings(dir, 10_000).keep(wav(4000), song, at)
    expect(existsSync(part)).toBe(false)
  })

  it('deletes the oldest over the limit, never the newest or a file of somebody else', async () => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'my own.wav'), Buffer.alloc(50_000))
    const unsaved = new UnsavedRecordings(dir, 10_000)
    const kept: string[] = []
    for (let i = 0; i < 4; i++) {
      const from = wav(4000)
      utimesSync(from, 1000 + i, 1000 + i)
      kept.push((await unsaved.keep(from, { artist: 'A', title: String(i) }, at))!)
    }
    expect(kept.map((path) => existsSync(path))).toEqual([false, false, true, true])
    const big = await unsaved.keep(wav(20_000), song, at)
    expect(readdirSync(dir).sort()).toEqual([basename(big!), 'my own.wav'].sort())
  })
})

describe('saveProblem', () => {
  const fail = (code: string, syscall: string): Error => Object.assign(new Error(`${code}: raw text, ${syscall} 'C:\\x'`), { code, syscall })
  it.each([
    ['a full disk', fail('ENOSPC', 'copyfile'), 'the disk is full'],
    ['a full disk, as ffmpeg says it', new Error('ffmpeg failed: song.mp3.part: No space left on device'), 'the disk is full'],
    ['a refused move', Object.assign(new Error('x', { cause: fail('EBUSY', 'rename') }), { code: 'EBUSY' }), 'Windows did not allow it. Another program may have the file open, or the folder is protected'],
    ['a drive that is gone', fail('ENOENT', 'mkdir'), "the output folder can't be reached"],
    ['a missing ffmpeg, which is not a missing folder', fail('ENOENT', 'spawn C:\\ffmpeg.exe'), "ENOENT: raw text, spawn C:\\ffmpeg.exe 'C:\\x'"],
    ['anything else', new Error('ffmpeg exploded'), 'ffmpeg exploded'],
    ['no error at all', undefined, 'unknown error']
  ])('says %s in words', (_what, err, text) => {
    expect(saveProblem(err)).toBe(text)
  })
})

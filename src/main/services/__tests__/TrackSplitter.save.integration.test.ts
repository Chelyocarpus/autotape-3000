// A song is saved by the real splitter, file manager and bundled ffmpeg; only the capture is faked.
// Checks what is on disk together with what the list is told. Skipped when no ffmpeg binary is installed.
import { spawnSync } from 'child_process'
import { EventEmitter } from 'events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import ffmpegStatic from 'ffmpeg-static'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GsmtcService, GsmtcTrack } from '../GsmtcService'
import type { RecordingEntry } from '../TrackSplitter'

const ffmpeg: string = typeof ffmpegStatic === 'string' ? ffmpegStatic : ''
/** What a recorder that starts now leaves behind when it stops: a file's content, or null for no file at all. */
const capture = vi.hoisted(() => ({ dir: '', count: 0, leaves: '' as string | Buffer | null }))

/** Moves of a file with this in its name that Windows still refuses, as for a file a virus scanner has open. */
const refuse = vi.hoisted(() => ({ name: '', times: 0 }))

vi.mock('fs', async (original) => {
  const real = await original<typeof import('fs')>()
  const renameSync: typeof real.renameSync = (from, to) => {
    if (refuse.times > 0 && String(from).endsWith(refuse.name)) {
      refuse.times--
      throw Object.assign(new Error('EBUSY: resource busy or locked, rename'), { code: 'EBUSY' })
    }
    real.renameSync(from, to)
  }
  return { ...real, default: { ...real, renameSync }, renameSync }
})
vi.mock('electron', () => ({ powerSaveBlocker: { start: vi.fn(() => 1), stop: vi.fn() } }))
vi.mock('../FfmpegResolver', async () => {
  const { default: bundled } = await import('ffmpeg-static')
  return { getFfmpegPath: () => bundled as string, resolveFfmpegPath: async () => bundled as string }
})
vi.mock('../log', () => ({ log: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))
vi.mock('../AudioRecorder', async (original) => {
  const real = await original<typeof import('../AudioRecorder')>()
  const { EventEmitter: Emitter } = await import('events')
  const { writeFileSync: write } = await import('fs')
  class AudioRecorder extends Emitter {
    static trimWav = real.AudioRecorder.trimWav
    isRunning = false
    private _path = `${capture.dir}/capture-${capture.count++}.wav`
    private _leaves: string | Buffer | null = null
    get filePath(): string | null {
      return this.isRunning ? this._path : null
    }
    start(): string {
      this.isRunning = true
      this._leaves = capture.leaves
      return this._path
    }
    async stop(): Promise<string> {
      this.isRunning = false
      if (this._leaves !== null) write(this._path, this._leaves)
      return this._path
    }
  }
  return { ...real, AudioRecorder }
})

import { SongFiles } from '../SongFiles'
import { trimSong } from '../SongTrim'
import { TrackSplitter } from '../TrackSplitter'

const OLD = 'the old song'
const BROKEN = 'not a recording ffmpeg can read'
const nothing: GsmtcTrack = { artist: '', title: '', album: '', albumArtFile: '', sourceAppId: 'app', positionMs: 0, isPlaying: false }

class FakeGsmtc extends EventEmitter {
  currentTrack = nothing
  fetchArtworkForCurrentTrack = vi.fn()
  snapshot = vi.fn(async () => null)
  estimatePositionMs = vi.fn(() => null)
}

/** A silent stereo WAV of this many seconds. Its length tells which recording ended up in a file. */
function silence(sec: number): Buffer {
  const data = sec * 44_100 * 4
  const head = Buffer.alloc(44)
  head.write('RIFF', 0)
  head.writeUInt32LE(36 + data, 4)
  head.write('WAVEfmt ', 8)
  head.writeUInt32LE(16, 16)
  head.writeUInt16LE(1, 20)
  head.writeUInt16LE(2, 22)
  head.writeUInt32LE(44_100, 24)
  head.writeUInt32LE(44_100 * 4, 28)
  head.writeUInt16LE(4, 32)
  head.writeUInt16LE(16, 34)
  head.write('data', 36)
  head.writeUInt32LE(data, 40)
  return Buffer.concat([head, Buffer.alloc(data)])
}

function lengthOf(file: string): number {
  const r = spawnSync(ffmpeg, ['-v', 'error', '-i', file, '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], { maxBuffer: 64 * 1024 * 1024 })
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr}`)
  return r.stdout.length / 2 / 8000
}

describe.skipIf(ffmpeg === '' || !existsSync(ffmpeg))('saving with "Replace the old file"', () => {
  let root = ''
  let music = ''

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'autotape-save-'))
    music = join(root, 'music')
    mkdirSync(music)
    capture.dir = root
    refuse.times = 0
    vi.useFakeTimers({ toFake: ['Date'] })
  })
  afterEach(() => {
    vi.useRealTimers()
    rmSync(root, { recursive: true, force: true })
  })

  /** Records "Artist - Song" for ten seconds. Calling the result stops, saves, and gives the row the list gets. */
  async function recording(format: 'mp3' | 'wav', leaves: string | Buffer | null, songFiles = new SongFiles()): Promise<() => Promise<RecordingEntry>> {
    capture.leaves = leaves
    const gsmtc = new FakeGsmtc()
    const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService, songFiles)
    splitter.on('error', () => {})
    const row = new Promise<RecordingEntry>((resolve) => splitter.once('recordingFinished', resolve))
    splitter.startListening({
      outputDir: music, format, bitrate: 192, deviceId: 'default', duplicateAction: 'overwrite', sessionFilter: 'auto', minSaveSeconds: 0
    })
    gsmtc.currentTrack = { ...nothing, artist: 'Artist', title: 'Song', isPlaying: true }
    gsmtc.emit('trackChanged', nothing, gsmtc.currentTrack)
    await new Promise((resolve) => setTimeout(resolve, 0))
    vi.setSystemTime(Date.now() + 10_000)
    return async () => {
      await splitter.stopListening()
      return row
    }
  }
  const record = async (format: 'mp3' | 'wav', leaves: string | Buffer | null, songFiles?: SongFiles): Promise<RecordingEntry> =>
    (await recording(format, leaves, songFiles))()

  const read = (name: string): string => readFileSync(join(music, name), 'utf8')

  it.each([
    ['mp3', 'the recording cannot be read', BROKEN],
    ['wav', 'the recording is gone', null]
  ] as const)('%s: reports the error and leaves the old song as it was when %s (#70)', async (format, _why, leaves) => {
    writeFileSync(join(music, `Artist - Song.${format}`), OLD)
    const row = await record(format, leaves)
    expect(row).toMatchObject({ title: 'Song', status: 'error', filePath: '' })
    expect(row.error).toBeTruthy()
    expect(readdirSync(music)).toEqual([`Artist - Song.${format}`])
    expect(read(`Artist - Song.${format}`)).toBe(OLD)
  }, 20_000)

  it('wav: saves a recording that cannot be cut next to the old song, not over it, and says so (#70)', async () => {
    writeFileSync(join(music, 'Artist - Song.wav'), OLD)
    const row = await record('wav', BROKEN)
    expect(read('Artist - Song.wav')).toBe(OLD)
    expect(row).toMatchObject({ status: 'ok', filePath: join(music, 'Artist - Song (2).wav'), oldFileKept: true, savedUncut: true })
    expect(read('Artist - Song (2).wav')).toBe(BROKEN)
    expect(readdirSync(music)).toHaveLength(2)
  }, 20_000)

  it('wav: saves a recording that cannot be cut under its own name when there is no old song', async () => {
    const row = await record('wav', BROKEN)
    expect(row).toMatchObject({ status: 'ok', filePath: join(music, 'Artist - Song.wav'), savedUncut: true })
    expect(row).not.toHaveProperty('oldFileKept')
    expect(readdirSync(music)).toEqual(['Artist - Song.wav'])
  }, 20_000)

  describe('a WAV song after a song change, whose recorder already ran during the song before', () => {
    /** "First" plays for 20 s, then "Second" for 10 s. The recorder of "Second" leaves 40 s, about 20 of them before the song. */
    async function second(): Promise<RecordingEntry> {
      capture.leaves = silence(40)
      const gsmtc = new FakeGsmtc()
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      const rows: RecordingEntry[] = []
      splitter.on('error', () => {})
      splitter.on('recordingFinished', (row) => rows.push(row))
      splitter.startListening({
        outputDir: music, format: 'wav', bitrate: 192, deviceId: 'default', duplicateAction: 'overwrite', sessionFilter: 'auto', minSaveSeconds: 0
      })
      let playing = nothing
      for (const [title, sec] of [['First', 20], ['Second', 10]] as const) {
        const next = { ...nothing, artist: 'Artist', title, isPlaying: true }
        gsmtc.currentTrack = next
        gsmtc.emit('trackChanged', playing, next)
        playing = next
        await new Promise((resolve) => setTimeout(resolve, 0))
        vi.setSystemTime(Date.now() + sec * 1000)
      }
      await splitter.stopListening()
      await vi.waitFor(() => expect(rows).toHaveLength(2), { timeout: 10_000 })
      return rows.find((row) => row.title === 'Second')!
    }

    it('is saved cut when the move of the cut file is refused for a moment', async () => {
      Object.assign(refuse, { name: 'Second.wav.part', times: 2 })
      const row = await second()
      expect(refuse.times).toBe(0)
      expect(row).toMatchObject({ status: 'ok', filePath: join(music, 'Artist - Second.wav') })
      expect(row).not.toHaveProperty('savedUncut')
      expect(lengthOf(row.filePath)).toBeLessThan(21)
    }, 20_000)

    it('is saved whole, and says so, when the cut file can never be moved', async () => {
      Object.assign(refuse, { name: 'Second.wav.part', times: 1000 })
      const row = await second()
      expect(row).toMatchObject({ status: 'ok', filePath: join(music, 'Artist - Second.wav'), savedUncut: true })
      expect(lengthOf(row.filePath)).toBeCloseTo(40, 0)
      expect(readdirSync(music).sort()).toEqual(['Artist - First.wav', 'Artist - Second.wav'])
    }, 20_000)

    it('is an error, never "saved", when the uncut recording cannot be moved either; the recording is not deleted', async () => {
      Object.assign(refuse, { name: '', times: 1000 }) // every file
      const row = await second()
      expect(row).toMatchObject({ status: 'error', filePath: '', error: expect.stringContaining('EBUSY') })
      expect(row).not.toHaveProperty('savedUncut')
      expect(readdirSync(music)).toEqual([])
      expect(readdirSync(capture.dir).filter((f) => f.endsWith('.wav')).map((f) => Math.round(lengthOf(join(capture.dir, f))))).toContain(40)
    }, 20_000)
  })

  describe('while the same song is being written already (#72)', () => {
    it.each(['mp3', 'wav'] as const)('%s: a second save waits, and its recording is the one that stays', async (format) => {
      const songFiles = new SongFiles()
      const first = await recording(format, silence(8), songFiles)
      const second = await recording(format, silence(4), songFiles)
      const rows = await Promise.all([first(), second()])
      const file = join(music, `Artist - Song.${format}`)
      expect(rows.map((r) => [r.status, r.filePath, r.error])).toEqual([['ok', file, undefined], ['ok', file, undefined]])
      expect(readdirSync(music)).toEqual([`Artist - Song.${format}`])
      expect(lengthOf(file)).toBeCloseTo(4, 0)
    }, 20_000)

    it('a second save still works when the first one fails, and each row says what happened to its own', async () => {
      const songFiles = new SongFiles()
      const first = await recording('mp3', BROKEN, songFiles)
      const second = await recording('mp3', silence(4), songFiles)
      const rows = await Promise.all([first(), second()])
      expect(rows.map((r) => r.status)).toEqual(['error', 'ok'])
      expect(lengthOf(join(music, 'Artist - Song.mp3'))).toBeCloseTo(4, 0)
    }, 20_000)

    it('a new recording that ends during a trim replaces the trimmed song, not the other way round', async () => {
      const songFiles = new SongFiles()
      const file = (await record('mp3', silence(8), songFiles)).filePath
      songFiles.shown(file)
      const stop = await recording('mp3', silence(4), songFiles)
      const trim = songFiles.trim(file, () => trimSong(file, 0, 2))
      const [row] = await Promise.all([stop(), trim])
      expect(row).toMatchObject({ status: 'ok', filePath: file })
      expect(lengthOf(file)).toBeCloseTo(4, 0)
      expect(readdirSync(music)).toEqual(['Artist - Song.mp3'])
    }, 20_000)

    it('a trim that was picked on the old recording leaves the new one alone and says why', async () => {
      const songFiles = new SongFiles()
      const file = (await record('mp3', silence(8), songFiles)).filePath
      songFiles.shown(file)
      const saving = (await recording('mp3', silence(4), songFiles))()
      await vi.waitFor(() => expect(songFiles.has(file)).toBe(true), { interval: 1 })
      await expect(songFiles.trim(file, () => trimSong(file, 0, 2))).rejects.toThrow('being saved again')
      await saving
      await expect(songFiles.trim(file, () => trimSong(file, 0, 2))).rejects.toThrow('recorded again')
      expect(lengthOf(file)).toBeCloseTo(4, 0)
      // Opened again, the window shows the new recording, and that can be trimmed.
      songFiles.shown(file)
      await songFiles.trim(file, () => trimSong(file, 0, 2))
      expect(lengthOf(file)).toBeCloseTo(2, 0)
    }, 20_000)
  })
})

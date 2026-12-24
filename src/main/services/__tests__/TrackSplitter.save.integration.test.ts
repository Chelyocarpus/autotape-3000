// A song is saved by the real splitter, file manager and bundled ffmpeg; only the capture is faked.
// Checks what is on disk together with what the list is told. Skipped when no ffmpeg binary is installed.
import { EventEmitter } from 'events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import ffmpegStatic from 'ffmpeg-static'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GsmtcService, GsmtcTrack } from '../GsmtcService'
import type { RecordingEntry } from '../TrackSplitter'

const ffmpeg: string = typeof ffmpegStatic === 'string' ? ffmpegStatic : ''
/** What the recorder leaves behind when it stops: the text of an unreadable file, or null for no file at all. */
const capture = vi.hoisted(() => ({ dir: '', count: 0, leaves: '' as string | null }))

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
    get filePath(): string | null {
      return this.isRunning ? this._path : null
    }
    start(): string {
      this.isRunning = true
      return this._path
    }
    async stop(): Promise<string> {
      this.isRunning = false
      if (capture.leaves !== null) write(this._path, capture.leaves)
      return this._path
    }
  }
  return { ...real, AudioRecorder }
})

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

describe.skipIf(ffmpeg === '' || !existsSync(ffmpeg))('a save that fails, with "Replace the old file" (#70)', () => {
  let root = ''
  let music = ''

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'autotape-save-'))
    music = join(root, 'music')
    mkdirSync(music)
    capture.dir = root
    vi.useFakeTimers({ toFake: ['Date'] })
  })
  afterEach(() => {
    vi.useRealTimers()
    rmSync(root, { recursive: true, force: true })
  })

  /** Records ten seconds of "Artist - Song", stops, and returns the row the list gets. */
  async function record(format: 'mp3' | 'wav', leaves: string | null): Promise<RecordingEntry> {
    capture.leaves = leaves
    const gsmtc = new FakeGsmtc()
    const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
    splitter.on('error', () => {})
    const row = new Promise<RecordingEntry>((resolve) => splitter.once('recordingFinished', resolve))
    splitter.startListening({
      outputDir: music, format, bitrate: 192, deviceId: 'default', duplicateAction: 'overwrite', sessionFilter: 'auto', minSaveSeconds: 0
    })
    gsmtc.currentTrack = { ...nothing, artist: 'Artist', title: 'Song', isPlaying: true }
    gsmtc.emit('trackChanged', nothing, gsmtc.currentTrack)
    await new Promise((resolve) => setTimeout(resolve, 0))
    vi.setSystemTime(Date.now() + 10_000)
    await splitter.stopListening()
    return row
  }

  const read = (name: string): string => readFileSync(join(music, name), 'utf8')

  it.each([
    ['mp3', 'the recording cannot be read', BROKEN],
    ['wav', 'the recording is gone', null]
  ] as const)('%s: reports the error and leaves the old song as it was when %s', async (format, _why, leaves) => {
    writeFileSync(join(music, `Artist - Song.${format}`), OLD)
    const row = await record(format, leaves)
    expect(row).toMatchObject({ title: 'Song', status: 'error', filePath: '' })
    expect(row.error).toBeTruthy()
    expect(readdirSync(music)).toEqual([`Artist - Song.${format}`])
    expect(read(`Artist - Song.${format}`)).toBe(OLD)
  }, 20_000)

  it('wav: saves a recording that cannot be cut next to the old song, not over it, and says so', async () => {
    writeFileSync(join(music, 'Artist - Song.wav'), OLD)
    const row = await record('wav', BROKEN)
    expect(read('Artist - Song.wav')).toBe(OLD)
    expect(row).toMatchObject({ status: 'ok', filePath: join(music, 'Artist - Song (2).wav'), oldFileKept: true })
    expect(read('Artist - Song (2).wav')).toBe(BROKEN)
    expect(readdirSync(music)).toHaveLength(2)
  }, 20_000)

  it('wav: saves a recording that cannot be cut under its own name when there is no old song', async () => {
    const row = await record('wav', BROKEN)
    expect(row).toMatchObject({ status: 'ok', filePath: join(music, 'Artist - Song.wav') })
    expect(row).not.toHaveProperty('oldFileKept')
    expect(readdirSync(music)).toEqual(['Artist - Song.wav'])
  }, 20_000)
})

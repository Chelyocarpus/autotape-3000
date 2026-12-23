import { EventEmitter } from 'events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GsmtcService, GsmtcTrack } from '../GsmtcService'
import type { SongSwitch } from '../CutClips'
import type { RecordingEntry, TrackSplitterSettings } from '../TrackSplitter'

// Where two songs are cut apart, with the real timing values and the real wait for the cut.
// TrackSplitter.test.ts covers everything else with that wait switched off.

const LAG = 0.5 // every fake file is created 550 ms after its recorder was launched

const recorders = vi.hoisted(() => ({ all: [] as FakeRecorder[], born: new Map<string, number>() }))
interface FakeRecorder extends EventEmitter {
  path: string
  isRunning: boolean
  stoppedAt: number | null
  die: () => void
}

vi.mock('electron', () => ({ powerSaveBlocker: { start: vi.fn(() => 1), stop: vi.fn() } }))
vi.mock('../AudioRecorder', async () => {
  const { EventEmitter: Emitter } = await import('events')
  class AudioRecorder extends Emitter {
    static trimWav = vi.fn().mockResolvedValue(undefined)
    path = `C:\\tmp\\rec-${recorders.all.length}.wav`
    isRunning = false
    stoppedAt: number | null = null
    constructor() {
      super()
      recorders.all.push(this as unknown as FakeRecorder)
    }
    get filePath(): string | null {
      return this.isRunning ? this.path : null
    }
    start(): string {
      this.isRunning = true
      recorders.born.set(this.path, Date.now() + 550)
      return this.path
    }
    stop(): Promise<string> {
      if (!this.isRunning) return Promise.reject(new Error('Recorder not running'))
      this.isRunning = false
      this.stoppedAt = Date.now()
      return Promise.resolve(this.path)
    }
    die(): void {
      this.isRunning = false
      this.emit('stopped', this.path)
    }
  }
  return { AudioRecorder }
})
vi.mock('fs', () => {
  const api = {
    renameSync: vi.fn(),
    unlinkSync: vi.fn(),
    statSync: (p: string) => ({ birthtimeMs: recorders.born.get(p) })
  }
  return { ...api, default: api }
})
vi.mock('../FileManager', () => ({
  resolveOutputPath: vi.fn(({ title, format }: { title: string; format: string }) => `C:\\Music\\${title}.${format}`),
  swapExtension: (p: string) => p,
  ensureParentDir: vi.fn()
}))
vi.mock('../MetadataTagger', () => ({ buildEncodeTags: vi.fn(() => ({})) }))
vi.mock('../AudioEncoder', () => ({ encodeRecording: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../TempFileRemoval', () => ({ removeTempWav: vi.fn().mockResolvedValue('removed') }))
vi.mock('../LosslessSourceCache', () => ({ LosslessSourceCache: { register: vi.fn(), get: vi.fn(() => null) } }))

import { encodeRecording } from '../AudioEncoder'
import { AudioRecorder } from '../AudioRecorder'
import { TrackSplitter } from '../TrackSplitter'

const T0 = 10_000_000
const encode = vi.mocked(encodeRecording)

class FakeGsmtc extends EventEmitter {
  fetchArtworkForCurrentTrack = vi.fn()
  snapshot = vi.fn(async () => null)
  estimatePositionMs = vi.fn(() => null)
  currentTrack = track({ title: '', isPlaying: false })
}

function track(o: Partial<GsmtcTrack> = {}): GsmtcTrack {
  return { artist: 'Artist', title: 'Song', album: '', albumArtFile: '', sourceAppId: 'app', positionMs: 0, isPlaying: true, ...o }
}

function setup(settings: Partial<TrackSplitterSettings> = {}) {
  const gsmtc = new FakeGsmtc()
  const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
  const finished: RecordingEntry[] = []
  splitter.on('recordingFinished', (e) => finished.push(e))
  splitter.on('error', () => {})
  splitter.startListening({
    outputDir: 'C:\\Music', format: 'mp3', bitrate: 320, deviceId: 'default', duplicateAction: 'increment',
    sessionFilter: 'auto', minSaveSeconds: 0, ...settings
  })
  /** The player began `title` at `sec`; Autotape hears of it `positionMs` later. */
  const change = async (sec: number, title: string, ranOut: boolean, over: Partial<GsmtcTrack> = {}, wentBackSec?: number): Promise<void> => {
    const positionMs = over.positionMs ?? 200
    await vi.advanceTimersByTimeAsync(T0 + sec * 1000 + Math.max(0, positionMs) - Date.now())
    const next = track({ title, positionMs, ...over })
    const old = gsmtc.currentTrack
    gsmtc.currentTrack = next
    gsmtc.emit('trackChanged', old, next, { ranOut, wentBackAt: wentBackSec === undefined ? null : T0 + wentBackSec * 1000 })
    await vi.advanceTimersByTimeAsync(0)
  }
  /** Where the saved song starts and ends, in seconds after T0. */
  const saved = (call: number): { from: number; to: number } => {
    const req = encode.mock.calls[call][0]
    const launched = (recorders.born.get(req.input)! - 550 - T0) / 1000
    const from = launched + LAG + (req.startSec ?? 0)
    return { from, to: from + (req.durationSec ?? Number.POSITIVE_INFINITY) }
  }
  return { gsmtc, splitter, finished, change, saved }
}

describe('where songs are cut', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.useFakeTimers()
    vi.setSystemTime(T0)
    recorders.all.length = 0
    recorders.born.clear()
    encode.mockReset().mockResolvedValue(undefined)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('cuts 1.2 s after the switch when the song ran out, 0.25 s when it was changed by hand', async () => {
    const { change, saved } = setup()
    await change(10, 'A', true)
    await change(60, 'B', false)
    await change(100, 'C', true)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(saved(0).from).toBeCloseTo(11.2, 3)
    expect(saved(0).to).toBeCloseTo(60.25, 3)
    // The next song starts exactly where the one before ended.
    expect(saved(1).from).toBeCloseTo(60.25, 3)
    expect(saved(1).to).toBeCloseTo(101.2, 3)
  })

  it('uses the cut times from the settings, also when they change while recording', async () => {
    const { splitter, change, saved } = setup({ cutAfterRanOutSec: 0.8, cutAfterByHandSec: 0.4 })
    await change(10, 'A', false)
    splitter.updateSettings({ cutAfterRanOutSec: 2 })
    await change(60, 'B', true)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(saved(0).from).toBeCloseTo(10.4, 3)
    expect(saved(0).to).toBeCloseTo(62, 3)
  })

  it('counts a change by hand from the first jump to 0:00, not from a corrected position', async () => {
    const { splitter, change, saved } = setup()
    const seen: SongSwitch[] = []
    splitter.on('songSwitched', (s) => seen.push(s))
    await change(10, 'A', false)
    await change(60.28, 'B', false, { positionMs: 134 }, 60) // corrected before the title came
    await change(120, 'C', false, {}, 120.01) // title first: the title's own position is the earlier one
    await vi.advanceTimersByTimeAsync(3_000)
    expect(saved(0).to).toBeCloseTo(60.25, 3)
    expect(saved(1).from).toBeCloseTo(60.25, 3)
    expect(saved(1).to).toBeCloseTo(120.25, 3)
    expect(seen.map((s) => s.switchedAt - T0)).toEqual([60_000, 120_000])
  })

  it('leaves a song that ran out, and one that loads paused, where they were', async () => {
    const { change, saved } = setup()
    await change(10, 'A', false)
    await change(60.2, 'B', true, {}, 60)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(saved(0).to).toBeCloseTo(61.4, 3)
    await change(120, 'C', false, { isPlaying: false, positionMs: 0 }, 119)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(saved(1).to).toBeGreaterThanOrEqual(120)
  })

  it('announces a song change whose sound is in the new recording, until that recording ends', async () => {
    const { splitter, change } = setup()
    const seen: SongSwitch[] = []
    splitter.on('songSwitched', (s) => seen.push(s))
    await change(10, 'A', false)
    expect(seen).toHaveLength(0) // nothing was recorded before it, so no two songs met
    await change(60, 'B', true)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ switchedAt: T0 + 60_000, ranOut: true, fromTitle: 'A' })
    expect(seen[0].currentTitle()).toBe('B')
    await change(90, 'C', false)
    expect(seen[0].currentTitle()).toBeNull()
    expect(seen[1].currentTitle()).toBe('C')
    await vi.advanceTimersByTimeAsync(3_000)
    expect(encode.mock.calls[1][0].input).toBe(seen[0].wavPath) // B's own recording
  })

  it('keeps the whole old song when the next one is reported far in, as from another app', async () => {
    const { change, saved, finished } = setup()
    await change(10, 'A', false)
    await change(170, 'B', false, { positionMs: 90_000, sourceAppId: 'other' }) // heard of at 260 s
    await vi.advanceTimersByTimeAsync(3_000)
    expect(saved(0).to).toBeCloseTo(260.25, 3)
    expect(finished[0]).toMatchObject({ title: 'A', status: 'ok' })
  })

  it('saves an old song shorter than the position the next one is reported at', async () => {
    const { change, finished } = setup()
    await change(10, 'A', false)
    await change(-20, 'B', false, { positionMs: 90_000 }) // heard of at 70 s
    await vi.advanceTimersByTimeAsync(3_000)
    expect(finished[0]).toMatchObject({ title: 'A', status: 'ok', durationSec: 60 })
  })

  it('counts from the title when the jump came too long before it, as with "previous" pressed twice', async () => {
    const { change, saved } = setup()
    await change(10, 'A', false)
    await change(60, 'B', false, {}, 59.2)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(saved(0).to).toBeCloseTo(60.25, 3)
  })

  it('keeps the old recorder running until the cut is in its file, and starts the next song meanwhile', async () => {
    const { splitter, change, finished } = setup()
    await change(10, 'A', false)
    const recorderOfA = recorders.all[1]
    await change(60, 'B', true)
    expect(recorderOfA.isRunning).toBe(true)
    expect(finished).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(recorderOfA.stoppedAt! - T0).toBeGreaterThanOrEqual(61_200)
    expect(recorderOfA.stoppedAt! - T0).toBeLessThanOrEqual(61_700)
    expect(finished).toMatchObject([{ title: 'A', status: 'ok', durationSec: 51 }])
    expect(splitter.isBusy).toBe(true) // B is being recorded
  })

  it('stays busy while the last song runs on to its cut after "stop after this song"', async () => {
    const { splitter, change, finished } = setup()
    await change(10, 'A', false)
    await splitter.stopAfterTrack()
    await change(60, 'B', true)
    expect(splitter.isBusy).toBe(true)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(finished).toMatchObject([{ title: 'A', status: 'ok' }])
    expect(splitter.isBusy).toBe(false)
  })

  it('still saves the song when its recorder dies while running on to the cut', async () => {
    const { change, finished } = setup()
    await change(10, 'A', false)
    const recorderOfA = recorders.all[1]
    await change(60, 'B', true)
    recorderOfA.die()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(finished).toMatchObject([{ title: 'A', status: 'ok' }])
    expect(recorderOfA.listenerCount('stopped')).toBeLessThanOrEqual(2) // the waiting one is gone
  })

  it('skips a song that was changed again before its own cut, instead of failing', async () => {
    const { change, finished } = setup()
    await change(10, 'A', false)
    await change(60, 'B', true) // B is cut in at 61.2
    await change(60.6, 'C', false) // and out at 60.85
    await vi.advanceTimersByTimeAsync(3_000)
    expect(finished.find((e) => e.title === 'B')).toMatchObject({ status: 'skipped' })
    expect(finished.find((e) => e.title === 'A')).toMatchObject({ status: 'ok' })
    expect(encode).toHaveBeenCalledTimes(1)
  })

  it('skips a song stopped before its own cut, instead of failing', async () => {
    const { splitter, change, finished } = setup()
    await change(10, 'A', true) // cut in at 11.2
    await vi.advanceTimersByTimeAsync(300)
    await splitter.stopListening()
    expect(finished).toMatchObject([{ title: 'A', status: 'skipped' }])
    expect(encode).not.toHaveBeenCalled()
  })

  it('never waits longer than 3 s, whatever position the player gives', async () => {
    const { change, finished } = setup()
    await change(10, 'A', false)
    const recorderOfA = recorders.all[1]
    await change(60, 'B', true, { positionMs: -3_600_000 })
    await vi.advanceTimersByTimeAsync(3_100)
    expect(recorderOfA.isRunning).toBe(false)
    expect(finished).toHaveLength(1)
  })

  it('trims the end of the old song off a recorder that had to be started at the change', async () => {
    const { change, saved } = setup()
    recorders.all[1].die() // the warm recorder is gone when A begins
    await change(0.5, 'A', true)
    await change(60, 'B', false)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(saved(0).from).toBeCloseTo(1.7, 3)
    expect(saved(0).to).toBeCloseTo(60.25, 3)
  })

  it('cuts the same way when the new title arrives after the change', async () => {
    const { gsmtc, change, saved } = setup()
    await change(10, '', true)
    gsmtc.emit('trackMetadataUpdated', track({ title: 'A' }))
    await change(60, '', false)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(saved(0).from).toBeCloseTo(11.2, 3)
    expect(saved(0).to).toBeCloseTo(60.25, 3)
  })

  it('keeps everything up to the stop when recording is stopped', async () => {
    const { splitter, change, saved, finished } = setup()
    await change(10, 'A', false)
    await vi.advanceTimersByTimeAsync(20_000)
    await splitter.stopListening()
    expect(saved(0).from).toBeCloseTo(10.25, 3)
    expect(saved(0).to).toBe(Number.POSITIVE_INFINITY)
    expect(finished).toMatchObject([{ status: 'ok', durationSec: 20 }])
  })

  it('cuts wav files at the same place', async () => {
    const { change } = setup({ format: 'wav' })
    await change(10, 'A', true)
    await change(60, 'B', false)
    await vi.advanceTimersByTimeAsync(3_000)
    const [, , start, length] = vi.mocked(AudioRecorder.trimWav).mock.calls.at(-1)!
    expect(start).toBeCloseTo(11.2 - LAG, 3)
    expect(length).toBeCloseTo(60.25 - 11.2, 3)
  })
})

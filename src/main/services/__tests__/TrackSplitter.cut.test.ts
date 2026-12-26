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
vi.mock('../AudioEncoder', () => ({ encodeRecording: vi.fn().mockResolvedValue(undefined), moveIntoPlace: vi.fn(async (from: string, to: string, place: (from: string, to: string) => void) => place(from, to)), placeSong: vi.fn((_from: string, to: string) => to), placeUncut: vi.fn((_from: string, to: string) => to) }))
vi.mock('../TempFileRemoval', () => ({ removeTempWav: vi.fn().mockResolvedValue('removed') }))
vi.mock('../LosslessSourceCache', () => ({ LosslessSourceCache: { register: vi.fn(), get: vi.fn(() => null) } }))

import { encodeRecording } from '../AudioEncoder'
import { AudioRecorder } from '../AudioRecorder'
import { resolveOutputPath } from '../FileManager'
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
    vi.mocked(resolveOutputPath).mockClear()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('cuts 1.3 s after the switch when the song ran out, 0.25 s when it was changed by hand', async () => {
    const { change, saved } = setup()
    await change(10, 'A', true)
    await change(60, 'B', false)
    await change(100, 'C', true)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(saved(0).from).toBeCloseTo(11.3, 3)
    expect(saved(0).to).toBeCloseTo(60.25, 3)
    // The next song starts exactly where the one before ended.
    expect(saved(1).from).toBeCloseTo(60.25, 3)
    expect(saved(1).to).toBeCloseTo(101.3, 3)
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

  describe('after a pause, when the waiting recorder is older than the resumed song', () => {
    /** A from 10 s, B from 20 s, B paused at 30 s and resumed at 38 s, then C at 44 s. */
    const pauseThenNext = async (t: ReturnType<typeof setup>): Promise<void> => {
      await t.change(10, 'A', false)
      await t.change(20, 'B', false)
      await vi.advanceTimersByTimeAsync(T0 + 30_000 - Date.now())
      t.gsmtc.emit('playStateChanged', false)
      await vi.advanceTimersByTimeAsync(8_000)
      // 10 s in, so B goes on with a recorder of its own and the one from 20 s keeps waiting.
      t.gsmtc.estimatePositionMs.mockReturnValue(10_000 as never)
      t.gsmtc.emit('playStateChanged', true)
      await t.change(44, 'C', false)
    }
    const rows = (finished: RecordingEntry[]): string[] =>
      [...finished].sort((a, b) => a.startedAt - b.startedAt).map((e) => `${e.title} ${e.status}`)

    it('dates each song by when it began to be recorded, for its row and its folder, and cuts as before', async () => {
      const t = setup()
      await pauseThenNext(t)
      await t.change(60, 'D', false)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(rows(t.finished)).toEqual(['A ok', 'B ok', 'B ok', 'C ok'])
      const c = t.finished.find((e) => e.title === 'C')!
      expect(c.startedAt).toBe(T0 + 44_200)
      const folder = vi.mocked(resolveOutputPath).mock.calls.map(([o]) => o).filter((o) => o.title === 'C')
      expect(folder.at(-1)?.recordedAt).toBe(T0 + 44_200)
      const call = encode.mock.calls.findIndex(([req]) => req.output.includes('\\C.'))
      expect(t.saved(call).from).toBeCloseTo(44.25, 3)
      expect(t.saved(call).to).toBeCloseTo(60.25, 3)
    })

    it('does the same for a song that is stopped, lost or not saved', async () => {
      const ends: [string, (t: ReturnType<typeof setup>) => unknown][] = [
        ['ok', (t) => t.splitter.stopListening()],
        ['error', () => recorders.all.filter((r) => r.isRunning)[0].die()],
        ['error', (t) => { encode.mockRejectedValue(new Error('disk full')); return t.change(60, 'D', false) }],
        ['skipped', (t) => { vi.mocked(resolveOutputPath).mockReturnValueOnce(null); return t.change(60, 'D', false) }]
      ]
      for (const [status, end] of ends) {
        vi.setSystemTime(T0)
        recorders.all.length = 0
        const t = setup()
        await pauseThenNext(t)
        await vi.advanceTimersByTimeAsync(3_000)
        void end(t)
        await vi.advanceTimersByTimeAsync(20_000)
        const c = t.finished.filter((e) => e.title === 'C')
        expect(c.map((e) => [e.status, e.startedAt])).toEqual([[status, T0 + 44_200]])
        await t.splitter.stopListening()
        encode.mockReset().mockResolvedValue(undefined)
      }
    })
  })

  it('says how much of the current song is recorded, counted from its cut, and nothing once it stops', async () => {
    const { splitter, gsmtc, change } = setup()
    expect(splitter.recordingProgress).toBeNull()
    await change(10, 'A', false)
    await change(60, 'B', true) // promotes the recorder that has been running since song A
    await vi.advanceTimersByTimeAsync(T0 + 90_000 - Date.now())
    expect(splitter.recordingProgress).toEqual({ entryId: expect.any(String), recordedMs: 28_700, startedLateMs: 0 }) // 90 s minus the cut at 61.3 s
    gsmtc.currentTrack = track({ title: 'B', positionMs: 30_000, isPlaying: false })
    gsmtc.emit('playStateChanged', false)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(splitter.recordingProgress).toBeNull()
  })

  it('counts a song that ran out from the first jump too, but not one that loads paused', async () => {
    const { change, saved } = setup()
    await change(10, 'A', false)
    await change(60.45, 'B', true, {}, 60) // measured: corrected by 0.45 s before the title came
    await vi.advanceTimersByTimeAsync(3_000)
    expect(saved(0).to).toBeCloseTo(61.3, 3)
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

  describe('a player that pauses between two songs, like Firefox with YouTube', () => {
    const session = (settings: Partial<TrackSplitterSettings> = {}) => {
      const t = setup(settings)
      const seen: SongSwitch[] = []
      t.splitter.on('songSwitched', (s) => seen.push(s))
      const until = (sec: number) => vi.advanceTimersByTimeAsync(T0 + sec * 1000 - Date.now())
      const playing = async (sec: number, isPlaying: boolean, positionMs = 0): Promise<void> => {
        await until(sec)
        t.gsmtc.currentTrack = { ...t.gsmtc.currentTrack, isPlaying, positionMs }
        t.gsmtc.emit('playStateChanged', isPlaying)
        await vi.advanceTimersByTimeAsync(0)
      }
      return { ...t, seen, playing }
    }

    it('announces the change when the next song is loaded paused and then plays', async () => {
      const { seen, change, playing } = session()
      await change(10, 'A', false)
      await playing(60, false)
      await change(61.2, 'B', false, { isPlaying: false, positionMs: 0 })
      expect(seen).toHaveLength(0)
      await playing(61.21, true, 10)
      expect(seen).toHaveLength(1)
      expect(seen[0]).toMatchObject({ switchedAt: T0 + 61_200, ranOut: false, fromTitle: 'A' })
      expect(seen[0].currentTitle()).toBe('B')
      await change(100, 'C', false)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(encode.mock.calls[1][0].input).toBe(seen[0].wavPath) // B's own recording
    })

    it('saves the first song up to its pause and the next from the cut for a change by hand', async () => {
      const { change, playing, saved } = session()
      await change(10, 'A', false)
      await playing(60, false)
      await change(61.2, 'B', false, { isPlaying: false, positionMs: 0 })
      await playing(61.21, true, 10)
      await change(100, 'C', false)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(recorders.all.find((r) => r.path === encode.mock.calls[0][0].input)?.stoppedAt).toBe(T0 + 60_000)
      expect(encode.mock.calls[0][0].durationSec).toBeUndefined()
      expect(saved(1).from).toBeCloseTo(61.45, 3)
      expect(saved(1).to).toBeCloseTo(100.25, 3)
    })

    it('announces the change when the next song already plays when its title comes', async () => {
      const { seen, change, playing } = session()
      await change(10, 'A', false)
      await playing(60, false)
      await change(61.4, 'B', false, { positionMs: 0 })
      expect(seen).toHaveLength(1)
      expect(seen[0]).toMatchObject({ switchedAt: T0 + 61_400, fromTitle: 'A' })
    })

    it('announces the change when the title comes paused, with no pause reported before it', async () => {
      const { seen, change, playing } = session()
      await change(10, 'A', false)
      await change(60, 'B', false, { isPlaying: false, positionMs: 0 })
      await playing(60.3, true, 5)
      expect(seen.map((s) => s.fromTitle)).toEqual(['A'])
    })

    it('does not take a resumed song, a long pause, another app or a new session for a change', async () => {
      const resumed = session()
      await resumed.change(10, 'A', false)
      await resumed.playing(12, false)
      await resumed.playing(13, true, 0)
      expect(resumed.seen).toHaveLength(0)
      // It is the song before the next one again, once.
      await resumed.change(40, 'B', false)
      expect(resumed.seen.map((s) => s.fromTitle)).toEqual(['A'])

      vi.setSystemTime(T0)
      const long = session()
      await long.change(10, 'A', false)
      await long.playing(60, false)
      await long.change(65.1, 'B', false, { positionMs: 0 })
      expect(long.seen).toHaveLength(0)

      vi.setSystemTime(T0)
      const other = session()
      await other.change(10, 'A', false)
      await other.playing(60, false)
      await other.change(61, 'B', false, { sourceAppId: 'Other.exe', positionMs: 0 })
      expect(other.seen).toHaveLength(0)
    })

    it.each([['no title', ''], ['only the name of the app', 'app']])('says nothing about a song before with %s yet', async (_what, title) => {
      const { seen, change, playing } = session()
      await change(10, title, false)
      await playing(20, false)
      await change(21, 'B', false, { positionMs: 0 })
      expect(seen).toHaveLength(0)
    })

    it('forgets the paused song when recording is stopped', async () => {
      const { seen, change, playing, splitter } = session()
      await change(10, 'A', false)
      await playing(60, false)
      await splitter.stopListening()
      splitter.startListening({
        outputDir: 'C:\\Music', format: 'mp3', bitrate: 320, deviceId: 'default', duplicateAction: 'increment',
        sessionFilter: 'auto', minSaveSeconds: 0
      })
      await change(62, 'B', false, { positionMs: 0 })
      expect(seen).toHaveLength(0)
    })
  })

  // On Auto, another player is only taken over about 5 s after the first one went quiet (SourceSelector.cs).
  it('keeps the beginning of a song in another app that is reported 5 s after the first app paused', async () => {
    const { gsmtc, change, saved } = setup()
    await change(10, 'A', true)
    await vi.advanceTimersByTimeAsync(T0 + 30_000 - Date.now())
    gsmtc.currentTrack = track({ title: 'A', positionMs: 20_000, isPlaying: false })
    gsmtc.emit('playStateChanged', false)
    await change(31, 'B', false, { sourceAppId: 'Other.exe', positionMs: 4_000 })
    await change(90, 'C', false, { sourceAppId: 'Other.exe' })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(saved(1).from).toBeCloseTo(31.25, 3)
    expect(saved(1).to).toBeCloseTo(90.25, 3)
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
    expect(recorderOfA.stoppedAt! - T0).toBeGreaterThanOrEqual(61_300)
    expect(recorderOfA.stoppedAt! - T0).toBeLessThanOrEqual(61_800)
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
    await change(60, 'B', true) // B is cut in at 61.3
    await change(60.6, 'C', false) // and out at 60.85
    await vi.advanceTimersByTimeAsync(3_000)
    expect(finished.find((e) => e.title === 'B')).toMatchObject({ status: 'skipped' })
    expect(finished.find((e) => e.title === 'A')).toMatchObject({ status: 'ok' })
    expect(encode).toHaveBeenCalledTimes(1)
  })

  it('skips a song stopped before its own cut, instead of failing', async () => {
    const { splitter, change, finished } = setup()
    await change(10, 'A', true) // cut in at 11.3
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
    expect(saved(0).from).toBeCloseTo(1.8, 3)
    expect(saved(0).to).toBeCloseTo(60.25, 3)
  })

  it('cuts the same way when the new title arrives after the change', async () => {
    const { gsmtc, change, saved } = setup()
    await change(10, '', true)
    gsmtc.emit('trackMetadataUpdated', track({ title: 'A' }))
    await change(60, '', false)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(saved(0).from).toBeCloseTo(11.3, 3)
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
    expect(start).toBeCloseTo(11.3 - LAG, 3)
    expect(length).toBeCloseTo(60.25 - 11.3, 3)
  })

  describe('when a new title comes with the old position', () => {
    /** B's title at `sec`, 4.5 s after A began, still with A's position. */
    const skipEarly = async (gsmtc: FakeGsmtc, sec: number): Promise<void> => {
      await vi.advanceTimersByTimeAsync(T0 + sec * 1000 - Date.now())
      gsmtc.currentTrack = track({ title: 'B', positionMs: 4_500 })
      gsmtc.emit('trackChanged', track({ title: 'A' }), gsmtc.currentTrack, { ranOut: false, wentBackAt: null, oldPosition: true })
      await vi.advanceTimersByTimeAsync(0)
    }

    it('leaves the sound of a song skipped in its first seconds to that song', async () => {
      const { gsmtc, change, saved, finished } = setup()
      await change(10, 'A', false)
      await skipEarly(gsmtc, 14.5)
      await change(60, 'C', false)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(finished.map((e) => `${e.title} ${e.status}`)).toEqual(['A ok', 'B ok'])
      expect(saved(0).to).toBeCloseTo(14.75, 3)
      expect(saved(1).from).toBeCloseTo(14.75, 3)
    })

    it('does not call the start of the new song missing', async () => {
      const { gsmtc, change, finished } = setup()
      await change(10, 'A', false)
      await vi.advanceTimersByTimeAsync(T0 + 90_000 - Date.now())
      gsmtc.currentTrack = track({ title: 'B', positionMs: 900_000 })
      gsmtc.emit('trackChanged', track({ title: 'A' }), gsmtc.currentTrack, { ranOut: false, wentBackAt: null, oldPosition: true })
      await change(150, 'C', false)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(finished[1]).toMatchObject({ title: 'B', status: 'ok' })
      expect(finished[1].startedLateSec).toBeUndefined()
    })
  })

  describe('when the player corrects where the song began', () => {
    /** The new title came with the old position; `ms` later the player says it is at `positionMs`. */
    const correct = async (gsmtc: FakeGsmtc, ms: number, positionMs: number, ranOut = false): Promise<void> => {
      await vi.advanceTimersByTimeAsync(ms)
      const t = { ...gsmtc.currentTrack, positionMs }
      gsmtc.currentTrack = t
      gsmtc.emit('startCorrected', t, { ranOut, wentBackAt: Date.now() - positionMs })
      await vi.advanceTimersByTimeAsync(0)
    }
    const stale = { positionMs: 50_000 } // B is heard of 50 s after the second given to change()

    it.each([
      ['changed by hand', 10, 6, false, 60.254],
      ['ran out', 10, 10, true, 61.3],
      ['a slower player', 480, 80, true, 61.7],
      ['a song a bit further in', 100, 400, false, 59.95]
    ])('cuts both songs at the corrected moment and saves no piece between them: %s', async (_what, ms, pos, ranOut, cutAt) => {
      const { gsmtc, change, saved, finished } = setup()
      await change(10, 'A', false)
      await change(10, 'B', false, stale)
      await correct(gsmtc, ms, pos, ranOut)
      await change(120, 'C', false)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(finished.map((e) => `${e.title} ${e.status}`)).toEqual(['A ok', 'B ok'])
      expect(saved(0).to).toBeCloseTo(cutAt, 3)
      expect(saved(1).from).toBeCloseTo(cutAt, 3)
      expect(saved(1).to).toBeCloseTo(120.25, 3)
      // Its start is all there: 50 s in was the old song's position.
      expect(finished[1].startedLateSec).toBeUndefined()
    })

    it.each([
      ['moves the start of the new song past the end of one that ran out', 1_670, 1_685, 61.285],
      ['leaves the cut alone when that is too long ago to count back from', 5_900, 5_900, 60.25],
      ['leaves the cut alone when the song began at another time', 2_000, 700, 60.25]
    ])('when the right position comes late: %s', async (_what, ms, pos, from) => {
      const { gsmtc, change, saved, finished } = setup()
      await change(10, 'A', false)
      await change(10, 'B', false, stale)
      await correct(gsmtc, ms, pos, true)
      await change(120, 'C', false)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(finished.map((e) => `${e.title} ${e.status}`)).toEqual(['A ok', 'B ok'])
      // The old song was cut and is being saved by then; it keeps the end it got.
      expect(saved(0).to).toBeCloseTo(60.25, 3)
      expect(saved(1).from).toBeCloseTo(from, 3)
      expect(saved(1).to).toBeCloseTo(120.25, 3)
      expect(finished[1].startedLateSec).toBeUndefined()
    })

    it('lets the old recorder run on to a cut that moved later', async () => {
      const { gsmtc, change } = setup()
      await change(10, 'A', false)
      const recorderOfA = recorders.all[1]
      await change(10, 'B', false, stale) // cut at 60.25
      await correct(gsmtc, 10, 10, true) // cut at 61.2
      await vi.advanceTimersByTimeAsync(1_000)
      expect(recorderOfA.isRunning).toBe(true)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(recorderOfA.stoppedAt! - T0).toBeGreaterThanOrEqual(61_500)
      expect(recorderOfA.stoppedAt! - T0).toBeLessThanOrEqual(61_600)
    })

    it('still saves the old song when its recorder dies before the later cut', async () => {
      const { gsmtc, change, finished } = setup()
      await change(10, 'A', false)
      const recorderOfA = recorders.all[1]
      await change(10, 'B', false, stale)
      await correct(gsmtc, 10, 10, true)
      recorderOfA.die()
      await vi.advanceTimersByTimeAsync(4_000)
      expect(finished).toMatchObject([{ title: 'A', status: 'ok' }])
    })

    it('does not hang on a position that is no number', async () => {
      const { gsmtc, change, finished } = setup()
      await change(10, 'A', false)
      await change(10, 'B', false, stale)
      await correct(gsmtc, 10, Number.NaN)
      await vi.advanceTimersByTimeAsync(4_000)
      expect(finished.map((e) => e.title)).toEqual(['A'])
    })

    it('moves the clip of the change along with it', async () => {
      const { splitter, gsmtc, change } = setup()
      const seen: SongSwitch[] = []
      splitter.on('songSwitched', (x) => seen.push(x))
      await change(10, 'A', false)
      await change(10, 'B', false, stale)
      await correct(gsmtc, 100, 40, true)
      expect(seen).toHaveLength(1)
      expect(seen[0]).toMatchObject({ switchedAt: T0 + 60_060, ranOut: true })
    })

    it('never moves the cut of a song that was already playing', async () => {
      const { gsmtc, change, saved } = setup()
      await change(10, 'A', false)
      await vi.advanceTimersByTimeAsync(40_000)
      await correct(gsmtc, 0, 0)
      await change(60, 'B', false)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(saved(0).from).toBeCloseTo(10.25, 3)
    })

    it('only corrects the missing start of a song that was resumed', async () => {
      const { gsmtc, change, saved, finished } = setup()
      await change(10, 'A', false, { isPlaying: false })
      gsmtc.currentTrack = track({ title: 'A', positionMs: 9_000 })
      gsmtc.emit('playStateChanged', true)
      await vi.advanceTimersByTimeAsync(1)
      gsmtc.currentTrack = track({ title: 'A', positionMs: 70 })
      gsmtc.emit('startCorrected', gsmtc.currentTrack, null)
      await change(60, 'B', false)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(finished).toMatchObject([{ title: 'A', status: 'ok' }])
      expect(finished[0].startedLateSec).toBeUndefined()
      expect(saved(0).from).toBeCloseTo(10.2 + LAG, 3)
    })

    it('starts nothing for a song that is not being recorded', async () => {
      const { splitter, gsmtc, change } = setup({ sessionFilter: 'other.exe' })
      await change(10, 'A', false)
      const started = vi.fn()
      splitter.on('recordingStarted', started)
      await correct(gsmtc, 10, 0)
      await change(60, 'B', false)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(started).not.toHaveBeenCalled()
      expect(encode).not.toHaveBeenCalled()
    })
  })

  describe('pieces of less than a second', () => {
    const pause = async (gsmtc: FakeGsmtc, afterMs: number): Promise<void> => {
      await vi.advanceTimersByTimeAsync(afterMs)
      gsmtc.currentTrack = { ...gsmtc.currentTrack, isPlaying: false }
      gsmtc.emit('playStateChanged', false)
      await vi.advanceTimersByTimeAsync(1_100) // a pause this soon after a change is waited out
    }

    // A is cut in 0.25 s after it began and heard of at 0.2 s.
    it.each([
      [500, 'skipped'],
      [1_040, 'skipped'],
      [1_060, 'ok']
    ])('are not saved when the player pauses %i ms after the change: %s', async (ms, status) => {
      const { gsmtc, change, finished } = setup()
      await change(10, 'A', false)
      await pause(gsmtc, ms)
      expect(finished).toMatchObject([{ title: 'A', status }])
      expect(encode).toHaveBeenCalledTimes(status === 'ok' ? 1 : 0)
      if (status === 'skipped') expect(finished[0].error).toBe('Less than a second of the song was recorded')
    })

    it('are not saved when the song is changed again at once', async () => {
      const { change, finished } = setup()
      await change(10, 'A', false)
      await change(60, 'B', false)
      await change(60.9, 'C', false)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(finished.map((e) => `${e.title} ${e.status}`).sort()).toEqual(['A ok', 'B skipped'])
    })

    it('are saved when the user stops the recording', async () => {
      const { splitter, change, finished } = setup()
      await change(10, 'A', false)
      await vi.advanceTimersByTimeAsync(500)
      await splitter.stopListening()
      expect(finished).toMatchObject([{ title: 'A', status: 'ok' }])
    })

    it('name the minimum from the settings when that is what they miss', async () => {
      const { gsmtc, change, finished } = setup({ minSaveSeconds: 5 })
      await change(10, 'A', false)
      await pause(gsmtc, 500)
      expect(finished[0]).toMatchObject({ status: 'skipped', error: 'Dropped recording below minimum duration (< 5s)' })
    })
  })

  describe('when a player reports a song as paused while it loads it', () => {
    const play = async (gsmtc: FakeGsmtc, afterMs: number, isPlaying: boolean, positionMs = 0): Promise<void> => {
      await vi.advanceTimersByTimeAsync(afterMs)
      gsmtc.currentTrack = { ...gsmtc.currentTrack, isPlaying, positionMs }
      gsmtc.emit('playStateChanged', isPlaying)
      await vi.advanceTimersByTimeAsync(0)
    }

    it('keeps the recording that already runs, with the start of the song and no extra row', async () => {
      const { gsmtc, change, saved, finished } = setup()
      await change(10, 'A', false)
      await change(60, 'B', false)
      const count = recorders.all.length
      await play(gsmtc, 10, false)
      await play(gsmtc, 990, true)
      expect(recorders.all).toHaveLength(count)
      await change(120, 'C', false)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(finished.map((e) => `${e.title} ${e.status}`)).toEqual(['A ok', 'B ok'])
      expect(saved(1).from).toBeCloseTo(60.25, 3)
      expect(saved(1).to).toBeCloseTo(120.25, 3)
    })

    it('takes the missing start from where the song goes on', async () => {
      const { gsmtc, change, finished } = setup()
      await change(10, 'A', false)
      await change(0, 'B', false, { positionMs: 90_000 }) // a wrong position, heard of at 90 s
      await play(gsmtc, 10, false)
      await play(gsmtc, 12, true, 2)
      gsmtc.estimatePositionMs.mockReturnValue(null)
      await change(120, 'C', false)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(finished[1]).toMatchObject({ title: 'B', status: 'ok' })
      expect(finished[1].startedLateSec).toBeUndefined()
    })

    it('ends the song at the pause when it was a real one', async () => {
      const { gsmtc, change, saved, finished } = setup()
      await change(10, 'A', false)
      // Heard of 3 s after it began, so what there is of it is long enough to keep.
      await change(60, 'B', false, { positionMs: 3_000 })
      await play(gsmtc, 500, false)
      await vi.advanceTimersByTimeAsync(900)
      expect(finished.map((e) => e.title)).toEqual(['A'])
      await vi.advanceTimersByTimeAsync(200)
      expect(finished.map((e) => `${e.title} ${e.status}`)).toEqual(['A ok', 'B ok'])
      expect(saved(1).from).toBeCloseTo(60.25, 3)
      expect(saved(1).to).toBeCloseTo(63.5, 3)
    })

    it('ends the song at the pause when another one follows', async () => {
      const { gsmtc, change, saved } = setup()
      await change(10, 'A', false)
      await change(60, 'B', false, { positionMs: 3_000 })
      await play(gsmtc, 500, false)
      await change(64, 'C', false)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(saved(1).to).toBeCloseTo(63.5, 3)
    })

    it('still stops at once for a pause later in the song', async () => {
      const { gsmtc, change, finished } = setup()
      await change(10, 'A', false)
      await play(gsmtc, 1_001, false)
      await vi.advanceTimersByTimeAsync(10)
      expect(finished).toHaveLength(1)
    })

    it('ends "stop after this song" when the pause was a real one', async () => {
      const { splitter, gsmtc, change } = setup()
      const ended = vi.fn()
      splitter.on('sessionEnded', ended)
      await change(10, 'A', false)
      await splitter.stopAfterTrack()
      await play(gsmtc, 10, false)
      expect(ended).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1_100)
      expect(ended).toHaveBeenCalledTimes(1)
    })

    it('does nothing more once listening is off', async () => {
      const { splitter, gsmtc, change, finished } = setup()
      await change(10, 'A', false)
      await play(gsmtc, 500, false)
      await splitter.stopListening()
      expect(finished).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(finished).toHaveLength(1)
      expect(recorders.all.some((r) => r.isRunning)).toBe(false)
    })

    it('records on when the title comes for a song that is playing again', async () => {
      const { gsmtc, change, finished } = setup()
      await change(10, 'A', false)
      await change(60, '', false)
      await play(gsmtc, 10, false)
      await change(60.3, 'B', false)
      await play(gsmtc, 500, false) // a second pause, still within a second of the change
      await play(gsmtc, 100, true)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(finished.map((e) => e.title)).toEqual(['A'])
      await change(120, 'C', false)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(finished.map((e) => `${e.title} ${e.status}`)).toEqual(['A ok', 'B ok'])
    })

    it.each([
      ['its title', ''],
      ['the same title again', 'B']
    ])('forgets the pause when %s comes for a song that plays again', async (_what, first) => {
      const { gsmtc, change, saved } = setup()
      await change(10, 'A', false)
      await change(60, first, false, { positionMs: 3_000 })
      await play(gsmtc, 10, false)
      await change(63.3, 'B', false, { positionMs: 0 })
      await change(63.8, 'C', false, { positionMs: 0 })
      await vi.advanceTimersByTimeAsync(3_000)
      expect(saved(1).to).toBeCloseTo(64.05, 3)
    })

    it('records on when the player plays again without saying so', async () => {
      const { gsmtc, change, finished } = setup()
      await change(10, 'A', false)
      await play(gsmtc, 10, false)
      gsmtc.currentTrack = { ...gsmtc.currentTrack, isPlaying: true }
      await vi.advanceTimersByTimeAsync(3_000)
      expect(finished).toHaveLength(0)
    })

    it('does not carry over to a new session', async () => {
      const { splitter, gsmtc, change, finished } = setup()
      await change(10, 'A', false)
      await play(gsmtc, 10, false)
      await splitter.stopListening()
      gsmtc.currentTrack = { ...gsmtc.currentTrack, isPlaying: true }
      splitter.startListening({
        outputDir: 'C:\\Music', format: 'mp3', bitrate: 320, deviceId: 'default', duplicateAction: 'increment',
        sessionFilter: 'auto', minSaveSeconds: 0
      })
      const before = finished.length
      await play(gsmtc, 300, false)
      expect(finished).toHaveLength(before + 1)
    })

    it('has the start of a song that was loaded paused', async () => {
      const { gsmtc, change, saved, finished } = setup()
      await change(10, 'A', false)
      await change(60, 'B', false, { isPlaying: false, positionMs: 0 })
      await play(gsmtc, 5_000, true, 100) // it began at 64.9 s
      gsmtc.estimatePositionMs.mockReturnValue(null)
      await change(120, 'C', false)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(finished.map((e) => `${e.title} ${e.status}`)).toEqual(['A ok', 'B ok'])
      expect(saved(1).from).toBeCloseTo(65.15, 3)
    })

    it('does not take the pause before a resume in the middle of a song into the file', async () => {
      const { gsmtc, change, saved } = setup()
      await change(10, 'A', false)
      await play(gsmtc, 20_000, false, 20_000)
      await play(gsmtc, 10_000, true, 20_000)
      await change(120, 'B', false)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(saved(1).from).toBeCloseTo(40.2 + LAG, 3)
    })

    it('stops the waiting recorder when a song that was loaded paused never starts', async () => {
      const { change } = setup()
      await change(10, 'A', false)
      await change(60, 'B', false, { isPlaying: false })
      expect(recorders.all.some((r) => r.isRunning)).toBe(true)
      await vi.advanceTimersByTimeAsync(TrackSplitter.WARM_IDLE_GRACE_MS + 3_000)
      expect(recorders.all.some((r) => r.isRunning)).toBe(false)
    })
  })

  describe('when a song starts over', () => {
    /** The app hears of it 5 s after it happened at `sec`. */
    const repeat = async (gsmtc: FakeGsmtc, sec: number, ranOut: boolean): Promise<void> => {
      await vi.advanceTimersByTimeAsync(T0 + (sec + 5.1) * 1000 - Date.now())
      const old = gsmtc.currentTrack
      gsmtc.currentTrack = { ...old, positionMs: 5_100 }
      const at = T0 + sec * 1000
      gsmtc.emit('trackChanged', old, gsmtc.currentTrack, { ranOut, wentBackAt: at, repeatedAt: at })
      await vi.advanceTimersByTimeAsync(0)
    }

    it.each([
      ['ran out', true, 61.3],
      ['was restarted by hand', false, 60.25]
    ])('saves both plays, cut where the first one %s', async (_what, ranOut, cutAt) => {
      const { gsmtc, change, saved, finished } = setup()
      await change(10, 'A', false)
      await repeat(gsmtc, 60, ranOut)
      await change(120, 'B', false)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(finished.map((e) => `${e.title} ${e.status}`)).toEqual(['A ok', 'A ok'])
      expect(finished[1].startedLateSec).toBeUndefined()
      expect(saved(0).to).toBeCloseTo(cutAt, 3)
      expect(saved(1).from).toBeCloseTo(cutAt, 3)
      expect(saved(1).to).toBeCloseTo(120.25, 3)
    })

    it.each([
      ['has', false],
      ['does not have', true]
    ])('ends "stop after this song" with exactly the first play saved when the waiting recorder %s the start of the second', async (_what, replaced) => {
      const { splitter, gsmtc, change, saved, finished } = setup()
      const ended = vi.fn()
      splitter.on('sessionEnded', ended)
      await change(10, 'A', false)
      expect(await splitter.stopAfterTrack()).toBe('pending')
      if (replaced) {
        await vi.advanceTimersByTimeAsync(52_000)
        recorders.all.at(-1)!.die()
      }
      await repeat(gsmtc, 60, true)
      expect(ended).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(finished.map((e) => `${e.title} ${e.status}`)).toEqual(['A ok'])
      expect(saved(0).from).toBeCloseTo(10.25, 3)
      expect(saved(0).to).toBeCloseTo(61.3, 3)
      expect(recorders.all.some((r) => r.isRunning)).toBe(false)
    })

    it('keeps both plays in one file when no other recorder has the start of the second', async () => {
      const { gsmtc, change, saved, finished } = setup()
      await change(10, 'A', false)
      await vi.advanceTimersByTimeAsync(52_000) // the waiting recorder ends 2 s after the repeat, and is replaced
      recorders.all.at(-1)!.die()
      await repeat(gsmtc, 60, true)
      await change(120, 'B', false)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(finished.map((e) => `${e.title} ${e.status}`)).toEqual(['A ok'])
      expect(saved(0).from).toBeCloseTo(10.25, 3)
      expect(saved(0).to).toBeCloseTo(120.25, 3)
    })

    it('records it when the user chose to wait for the next song', async () => {
      const { splitter, gsmtc, change, saved } = setup()
      await change(10, 'A', false)
      recorders.all[1].die() // the song is lost, and the next one is waited for
      await vi.advanceTimersByTimeAsync(10)
      expect(splitter.phase.phase).toBe('waiting')
      await repeat(gsmtc, 60, true)
      await change(120, 'B', false)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(saved(0).from).toBeCloseTo(61.3, 3)
    })
  })
})

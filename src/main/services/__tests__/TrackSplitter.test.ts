import { EventEmitter } from 'events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GsmtcService, GsmtcTrack } from '../GsmtcService'
import type { RecordingEntry, TrackSplitterSettings } from '../TrackSplitter'

// TrackSplitter drives everything through a real AudioRecorder (ffmpeg child process)
// and touches the filesystem via FileManager/MetadataTagger. None of
// that is needed to exercise the splitter's own state machine and trim math, so every
// collaborator is faked and the splitter is driven only through its public event-based
// API (gsmtc events in, recordingStarted/recordingFinished events out).

vi.mock('electron', () => ({
  powerSaveBlocker: {
    start: vi.fn(() => 1),
    stop: vi.fn()
  }
}))

vi.mock('../AudioRecorder', async () => {
  const { EventEmitter: HoistSafeEventEmitter } = await import('events')
  class FakeAudioRecorder extends HoistSafeEventEmitter {
    static instances: FakeAudioRecorder[] = []
    static trimWav = vi.fn().mockResolvedValue(undefined)
    // When true, stop() doesn't resolve (or flip isRunning) until releaseNextStop()
    // is called — mirrors the real AudioRecorder, where isRunning stays true from
    // stop() until ffmpeg's process actually exits, so tests can exercise races
    // that land in that window.
    static manualStop = false
    // When true, stop() rejects, like the real recorder does when it is not running.
    static failStop = false
    // When true, start() throws, like the real recorder does when ffmpeg cannot be spawned.
    static failStart = false
    // When true, only the next start() throws, then it works again: the song's recorder fails to start while a warm recorder started afterwards could succeed.
    static failNextStart = false
    private static _pendingStopResolvers: Array<() => void> = []

    static releaseNextStop(): void {
      const fn = FakeAudioRecorder._pendingStopResolvers.shift()
      if (fn) fn()
    }

    isRunning = false
    startCalls: string[] = []
    stopCalls: Array<{ fast?: boolean } | undefined> = []
    private readonly _tmpPath: string

    constructor() {
      super()
      this._tmpPath = `C:\\tmp\\rec-${FakeAudioRecorder.instances.length}.wav`
      FakeAudioRecorder.instances.push(this)
    }

    start(deviceId: string): string {
      if (FakeAudioRecorder.failStart) throw new Error('spawn EACCES')
      if (FakeAudioRecorder.failNextStart) {
        FakeAudioRecorder.failNextStart = false
        throw new Error('spawn EACCES')
      }
      this.isRunning = true
      this.startCalls.push(deviceId)
      return this._tmpPath
    }

    stop(options?: { fast?: boolean }): Promise<string> {
      this.stopCalls.push(options)
      if (FakeAudioRecorder.failStop) return Promise.reject(new Error('Recorder not running'))
      if (FakeAudioRecorder.manualStop) {
        return new Promise((resolve) => {
          FakeAudioRecorder._pendingStopResolvers.push(() => {
            this.isRunning = false
            resolve(this._tmpPath)
          })
        })
      }
      this.isRunning = false
      return Promise.resolve(this._tmpPath)
    }
  }
  return { AudioRecorder: FakeAudioRecorder }
})

vi.mock('../FileManager', () => ({
  resolveOutputPath: vi.fn(
    ({ outputDir, artist, title, format }: { outputDir: string; artist: string; title: string; format: string }) =>
      `${outputDir}\\${artist} - ${title}.${format}`
  ),
  swapExtension: (filePath: string, newExt: string) => filePath.replace(/\.[^.]+$/, `.${newExt}`),
  ensureParentDir: vi.fn()
}))

vi.mock('../MetadataTagger', () => ({
  buildEncodeTags: vi.fn(() => ({}))
}))

vi.mock('../AudioEncoder', () => ({
  moveIntoPlace: vi.fn(async (from: string, to: string, place: (from: string, to: string) => void) => place(from, to)),
  placeSong: vi.fn((_from: string, to: string) => to),
  placeUncut: vi.fn((_from: string, to: string) => to),
  encodeRecording: vi.fn().mockResolvedValue(undefined)
}))

// Deleting a discarded warm recorder's temp file. Its own behaviour is tested in TempFileRemoval.test.ts;
// here it is only asked what the splitter passes to it, and when.
vi.mock('../TempFileRemoval', () => ({
  removeTempWav: vi.fn().mockResolvedValue('removed')
}))

// At a song change the old recorder runs on until the cut. These tests are about what happens around
// that, so the wait is switched off here; TrackSplitter.cut.test.ts covers it with the real values.
vi.mock('../cutTiming', async (original) => ({
  ...(await original<typeof import('../cutTiming')>()),
  CUT_TAIL_MAX_MS: 0
}))

vi.mock('../LosslessSourceCache', () => ({
  LosslessSourceCache: { register: vi.fn(), get: vi.fn(() => null) }
}))

vi.mock('fs', () => {
  const unlinkSync = vi.fn()
  return { unlinkSync, default: { unlinkSync } }
})

import { unlinkSync } from 'fs'
import { powerSaveBlocker } from 'electron'
import { AudioRecorder } from '../AudioRecorder'
import { LosslessSourceCache } from '../LosslessSourceCache'
import { resolveOutputPath } from '../FileManager'
import { TrackSplitter } from '../TrackSplitter'
import { SongFiles } from '../SongFiles'
import { buildEncodeTags } from '../MetadataTagger'
import { encodeRecording, placeSong, placeUncut } from '../AudioEncoder'
import { removeTempWav } from '../TempFileRemoval'
import type { RecorderPhase } from '../../../shared/types'

const encodeMock = vi.mocked(encodeRecording)

type FakeAudioRecorderCtor = typeof AudioRecorder & {
  instances: Array<{
    isRunning: boolean
    startCalls: string[]
    stopCalls: Array<{ fast?: boolean } | undefined>
    emit: (event: string, ...args: unknown[]) => boolean
  }>
  trimWav: ReturnType<typeof vi.fn>
  manualStop: boolean
  failStop: boolean
  failStart: boolean
  failNextStart: boolean
  releaseNextStop: () => void
}

const FakeRecorder = AudioRecorder as unknown as FakeAudioRecorderCtor

class FakeGsmtc extends EventEmitter {
  fetchArtworkForCurrentTrack = vi.fn()
  // The helper commands used when recording starts mid-song (see the "mid-song" describe below).
  snapshot = vi.fn(async (): Promise<GsmtcTrack | null> => null)
  estimatePositionMs = vi.fn((): number | null => null)
  seekToStart = vi.fn(
    async (): Promise<{ ok: boolean; reason: string | null; track: GsmtcTrack | null }> => ({
      ok: true,
      reason: null,
      track: null
    })
  )
  expectRestart = vi.fn()
  clearExpectedRestart = vi.fn()
  constructor(public currentTrack: GsmtcTrack) {
    super()
  }
}

function track(overrides: Partial<GsmtcTrack> = {}): GsmtcTrack {
  return {
    artist: 'Artist',
    title: 'Title',
    album: 'Album',
    albumArtFile: '',
    sourceAppId: 'Spotify.exe',
    positionMs: 0,
    isPlaying: true,
    ...overrides
  }
}

function makeSettings(overrides: Partial<TrackSplitterSettings> = {}): TrackSplitterSettings {
  return {
    outputDir: 'C:\\Music',
    format: 'mp3',
    bitrate: 320,
    deviceId: 'default',
    duplicateAction: 'increment',
    sessionFilter: 'auto',
    minSaveSeconds: 0,
    ...overrides
  }
}

/** Drain the microtask queue so fire-and-forget async finalize chains settle. */
async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0)
}

describe('TrackSplitter', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.useFakeTimers()
    FakeRecorder.instances.length = 0
    encodeMock.mockClear()
    FakeRecorder.trimWav.mockClear()
    FakeRecorder.manualStop = false
    FakeRecorder.failStop = false
    FakeRecorder.failStart = false
    FakeRecorder.failNextStart = false
    vi.mocked(resolveOutputPath).mockClear()
    vi.mocked(resolveOutputPath).mockImplementation(
      ({ outputDir, artist, title, format }) => `${outputDir}\\${artist} - ${title}.${format}`
    )
    vi.mocked(unlinkSync).mockClear()
    vi.mocked(LosslessSourceCache.register).mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.mocked(console.log).mockRestore()
  })

  it('startListening() twice (a double click) attaches the GSMTC handlers once, not twice', async () => {
    const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
    const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)

    splitter.startListening(makeSettings({ minSaveSeconds: 1 }))
    const recordersAfterFirst = FakeRecorder.instances.length
    splitter.startListening(makeSettings({ minSaveSeconds: 7 }))

    for (const event of ['trackChanged', 'trackMetadataUpdated', 'playStateChanged', 'artworkUpdated']) {
      expect(gsmtc.listenerCount(event)).toBe(1)
    }
    // The second call neither starts another warm recorder nor re-runs the start-up work...
    expect(FakeRecorder.instances).toHaveLength(recordersAfterFirst)
    // ...but it does take the newer settings.
    expect((splitter as unknown as { _settings: TrackSplitterSettings })._settings.minSaveSeconds).toBe(7)

    // After a stop, listening works again and still attaches exactly one handler per event.
    await splitter.stopListening()
    expect(gsmtc.listenerCount('trackChanged')).toBe(0)
    splitter.startListening(makeSettings())
    expect(gsmtc.listenerCount('trackChanged')).toBe(1)
  })

  it('trims the warm-recorder pre-roll and computes the precise duration at the next track change, using a graceful stop', async () => {
    const T0 = 1_000_000
    vi.setSystemTime(T0)

    const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
    const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
    const started: GsmtcTrack[] = []
    const finished: RecordingEntry[] = []
    splitter.on('recordingStarted', (t) => started.push(t))
    splitter.on('recordingFinished', (e) => finished.push(e))

    splitter.startListening(makeSettings())
    // Idle _recorder (index 0) + the warm recorder pre-started for the next song (index 1).
    expect(FakeRecorder.instances).toHaveLength(2)
    const warmForSongA = FakeRecorder.instances[1]
    expect(warmForSongA.isRunning).toBe(true)

    // Song A is detected 2s after the warm recorder started; GSMTC reports position=50ms
    // (a small detection lag between the audio actually starting and the event firing).
    vi.setSystemTime(T0 + 2_000)
    const songA = track({ artist: 'Artist A', title: 'Song A', positionMs: 50, isPlaying: true })
    gsmtc.emit('trackChanged', track({ isPlaying: false }), songA)
    await flush()

    expect(started).toEqual([songA])
    // The warm recorder was promoted in place to capture song A (no fresh recorder was
    // started to capture it) — the 4th instance is the next warm recorder, pre-started
    // for the following track change, plus the throwaway instance _swapRecorder() always
    // allocates as `this._recorder` before the warm-promotion branch overwrites it.
    expect(FakeRecorder.instances).toHaveLength(4)
    expect(warmForSongA.isRunning).toBe(true)

    // Song B arrives 5s later, with its own small detection lag (positionMs=80).
    vi.setSystemTime(T0 + 7_000)
    const songB = track({ artist: 'Artist B', title: 'Song B', positionMs: 80, isPlaying: true })
    gsmtc.emit('trackChanged', songA, songB)
    await flush()

    // Song A's recorder must be stopped gracefully (not fast) so ffmpeg can flush its
    // capture buffer — a fast stop here would risk truncating the tail of the song.
    expect(warmForSongA.stopCalls).toEqual([{ fast: false }])

    // Both songs are cut 0.25 s after the player began the new one (changed by hand), and the file
    // begins 0.34 s after the recorder was launched (the usual delay: there is no real file here).
    // trimSec = 2.00 - positionSec(0.05) + 0.25 - 0.34 = 1.86
    // durationSec = switch to switch = (7.00 - 0.08) - (2.00 - 0.05) = 4.97 -> rounds to 5
    expect(encodeMock).toHaveBeenCalledTimes(1)
    const { bitrateKbps: bitrate, startSec: trimSec, durationSec: maxDurationSec } = encodeMock.mock.calls[0][0]
    expect(bitrate).toBe(320)
    expect(trimSec).toBeCloseTo(1.86, 2)
    expect(maxDurationSec).toBeCloseTo(4.97, 2)

    expect(finished).toHaveLength(1)
    expect(finished[0]).toMatchObject({ title: 'Song A', album: 'Album', status: 'ok', durationSec: 5 })
  })

  it('drops a recording shorter than minSaveSeconds on track change and tags the reason accordingly', async () => {
    const T0 = 2_000_000
    vi.setSystemTime(T0)

    const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
    const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
    const finished: RecordingEntry[] = []
    splitter.on('recordingFinished', (e) => finished.push(e))

    splitter.startListening(makeSettings({ minSaveSeconds: 3 }))

    const songA = track({ artist: 'A', title: 'Short Song', positionMs: 0, isPlaying: true })
    gsmtc.emit('trackChanged', track({ isPlaying: false }), songA)
    await flush()

    // Song B arrives after only 1s — below the 3s minimum.
    vi.setSystemTime(T0 + 1_000)
    const songB = track({ artist: 'B', title: 'Song B', positionMs: 0, isPlaying: true })
    gsmtc.emit('trackChanged', songA, songB)
    await flush()

    expect(encodeMock).not.toHaveBeenCalled()
    expect(finished).toHaveLength(1)
    expect(finished[0]).toMatchObject({ title: 'Short Song', album: 'Album', status: 'skipped' })
    expect(finished[0].error).toMatch(/track change/i)
    expect(unlinkSync).toHaveBeenCalled()
  })

  it('drops a recording that rounds up to the minimum but is actually shorter (false-precision guard)', async () => {
    const T0 = 3_000_000
    vi.setSystemTime(T0)

    const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
    const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
    const finished: RecordingEntry[] = []
    splitter.on('recordingFinished', (e) => finished.push(e))

    splitter.startListening(makeSettings({ minSaveSeconds: 5 }))

    const songA = track({ artist: 'A', title: 'Almost Long Enough', positionMs: 0, isPlaying: true })
    gsmtc.emit('trackChanged', track({ isPlaying: false }), songA)
    await flush()

    // Song B arrives after 4.501s — Math.round(4.501) is 5, which would wrongly pass a
    // `5 < 5` check against the rounded duration. The unrounded 4.501s is still below
    // the 5s minimum and must be dropped.
    vi.setSystemTime(T0 + 4_501)
    const songB = track({ artist: 'B', title: 'Song B', positionMs: 0, isPlaying: true })
    gsmtc.emit('trackChanged', songA, songB)
    await flush()

    expect(encodeMock).not.toHaveBeenCalled()
    expect(finished).toHaveLength(1)
    expect(finished[0]).toMatchObject({ title: 'Almost Long Enough', status: 'skipped' })
    expect(unlinkSync).toHaveBeenCalled()
  })

  it('does not drop a resume that races a graceful stop still closing ffmpeg', async () => {
    const T0 = 5_000_000
    vi.setSystemTime(T0)

    // Track already playing when listening starts, so _startRecording runs immediately
    // against the base recorder (no warm-recorder promotion involved).
    const initialTrack = track({ artist: 'Artist', title: 'Song A', positionMs: 30_000, isPlaying: true })
    const gsmtc = new FakeGsmtc(initialTrack)
    const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
    const started: GsmtcTrack[] = []
    splitter.on('recordingStarted', (t) => started.push(t))

    splitter.startListening(makeSettings())
    expect(FakeRecorder.instances[0].isRunning).toBe(true)
    started.length = 0 // discard the initial recordingStarted from startListening() itself

    // The graceful stop is put under manual control from here on, so it won't resolve
    // (or flip isRunning) until the test explicitly releases it.
    FakeRecorder.manualStop = true

    // Pause: kicks off a graceful stop that won't settle until released below.
    gsmtc.currentTrack = { ...initialTrack, isPlaying: false }
    gsmtc.emit('playStateChanged', false)
    await flush()
    expect(FakeRecorder.instances[0].isRunning).toBe(true) // stop is still in flight

    // Resume arrives while the previous stop is still closing ffmpeg — this is the
    // race: the old code checked `!recorder.isRunning`, saw it still true, and
    // silently dropped this resume.
    gsmtc.currentTrack = { ...initialTrack, isPlaying: true }
    gsmtc.emit('playStateChanged', true)
    await flush()
    expect(started).toHaveLength(0) // resume is waiting on the in-flight stop, not dropped

    // The outgoing recorder's ffmpeg process finally exits.
    FakeRecorder.releaseNextStop()
    await flush()

    expect(started).toEqual([{ ...initialTrack, isPlaying: true }])
    expect(FakeRecorder.instances[0].isRunning).toBe(true)
  })

  it('does not drop a resume when an older stop finishes after a newer stop has begun', async () => {
    const T0 = 5_500_000
    vi.setSystemTime(T0)

    const songA = track({ artist: 'Artist', title: 'Song A', positionMs: 0, isPlaying: true })
    const songB = track({ artist: 'Artist', title: 'Song B', positionMs: 0, isPlaying: true })
    const gsmtc = new FakeGsmtc(songA)
    const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
    const started: GsmtcTrack[] = []
    splitter.on('recordingStarted', (t) => started.push(t))
    splitter.startListening(makeSettings())
    started.length = 0

    // Every graceful stop from here on stays open until the test releases it, in the order begun.
    FakeRecorder.manualStop = true

    // Pause during song A: stop 1 begins and is still closing ffmpeg.
    gsmtc.currentTrack = { ...songA, isPlaying: false }
    gsmtc.emit('playStateChanged', false)
    await flush()

    // The player moves on to song B while stop 1 is still open; song B starts recording.
    vi.setSystemTime(T0 + 200)
    gsmtc.currentTrack = songB
    gsmtc.emit('trackChanged', songA, songB)
    await flush()
    expect(started.map((t) => t.title)).toEqual(['Song B'])

    // Pause again during song B: stop 2 begins, while stop 1 has still not finished.
    vi.setSystemTime(T0 + 1_500)
    gsmtc.currentTrack = { ...songB, isPlaying: false }
    gsmtc.emit('playStateChanged', false)
    await flush()

    // Stop 1 finishes first. It must not clear the marker that now belongs to stop 2.
    FakeRecorder.releaseNextStop()
    await flush()

    // Resume while stop 2 is still open: it has to wait for it, not give up because the recorder
    // is still (briefly) running.
    vi.setSystemTime(T0 + 1_600)
    gsmtc.currentTrack = songB
    gsmtc.emit('playStateChanged', true)
    await flush()
    expect(started.map((t) => t.title)).toEqual(['Song B'])

    // Stop 2 finishes; the resume that waited for it now records song B again.
    FakeRecorder.releaseNextStop()
    await flush()
    expect(started.map((t) => t.title)).toEqual(['Song B', 'Song B'])
  })

  it('emits recordingFinalizing (for a "processing" UI indicator) before recordingFinished on a successful save', async () => {
    const T0 = 6_000_000
    vi.setSystemTime(T0)

    const initialTrack = track({ artist: 'Artist', title: 'Song A', positionMs: 0, isPlaying: true })
    const gsmtc = new FakeGsmtc(initialTrack)
    const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
    const events: string[] = []
    splitter.on('recordingFinalizing', (t) => events.push(`finalizing:${t.title}`))
    splitter.on('recordingFinished', (e) => events.push(`finished:${e.title}`))

    splitter.startListening(makeSettings())

    vi.setSystemTime(T0 + 3_000)
    const songB = track({ artist: 'Artist', title: 'Song B', positionMs: 0, isPlaying: true })
    gsmtc.emit('trackChanged', initialTrack, songB)
    await flush()

    expect(events).toEqual(['finalizing:Song A', 'finished:Song A'])
  })

  it('announces overlapping saves under the ids their own entries get, whichever finishes first', async () => {
    let releaseFirst: () => void = () => {}
    encodeMock.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseFirst = resolve }))
    const T0 = 6_200_000
    vi.setSystemTime(T0)
    const song = track({ artist: 'Artist', title: 'Song A', positionMs: 0, isPlaying: true })
    const other = track({ artist: 'Artist', title: 'Song B', positionMs: 0, isPlaying: true })
    const gsmtc = new FakeGsmtc(song)
    const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
    const saving: string[] = []
    const live: Array<string | undefined> = []
    const events: string[] = []
    splitter.on('recordingFinalizing', (t) => { saving.push(t.entryId); events.push(`saving ${t.title}`) })
    splitter.on('recordingFinished', (e) => events.push(`${e.status} ${e.title} ${saving.indexOf(e.id)}`))

    splitter.startListening(makeSettings())
    live.push(splitter.recordingProgress?.entryId)
    vi.setSystemTime(T0 + 3_000)
    gsmtc.emit('trackChanged', song, other)
    await flush()
    live.push(splitter.recordingProgress?.entryId)
    vi.setSystemTime(T0 + 6_000)
    gsmtc.emit('trackChanged', other, song)
    await flush()
    expect(events).toEqual(['saving Song A', 'saving Song B', 'ok Song B 1'])

    releaseFirst()
    await flush()
    expect(events.at(-1)).toBe('ok Song A 0')
    // The strip follows a song from its reading to its save to its entry by this.
    expect(new Set(live).size).toBe(2)
    expect(saving).toEqual(live)
  })

  it.each([
    ['at a song change', async (_splitter: TrackSplitter, gsmtc: FakeGsmtc, song: GsmtcTrack) => {
      gsmtc.emit('trackChanged', song, track({ artist: 'Artist', title: 'Song B', positionMs: 0, isPlaying: true }))
    }],
    ['when recording is stopped', async (splitter: TrackSplitter) => { await splitter.stopListening() }]
  ])('reports a save that throws %s under the id it was announced with', async (_when, end) => {
    vi.mocked(AudioRecorder.trimWav).mockRejectedValueOnce(new Error('trim failed'))
    vi.mocked(placeUncut).mockImplementationOnce(() => { throw new Error('EBUSY') })
    const T0 = 6_300_000
    vi.setSystemTime(T0)
    const song = track({ artist: 'Artist', title: 'Song A', positionMs: 0, isPlaying: true })
    const gsmtc = new FakeGsmtc(song)
    const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
    splitter.on('error', () => {})
    const saving: string[] = []
    const finished: RecordingEntry[] = []
    splitter.on('recordingFinalizing', (t) => saving.push(t.entryId))
    splitter.on('recordingFinished', (e) => finished.push(e))

    splitter.startListening(makeSettings({ format: 'wav' }))
    vi.setSystemTime(T0 + 3_000)
    await end(splitter, gsmtc, song)
    await flush()

    expect(saving).toHaveLength(1)
    expect(finished.map((e) => [e.id, e.status, e.error])).toEqual([[saving[0], 'error', "Couldn't save this song: EBUSY."]])
  })

  it('does not emit recordingFinalizing for a recording dropped below minSaveSeconds', async () => {
    const T0 = 6_500_000
    vi.setSystemTime(T0)

    const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
    const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
    const finalizing: GsmtcTrack[] = []
    splitter.on('recordingFinalizing', (t) => finalizing.push(t))

    splitter.startListening(makeSettings({ minSaveSeconds: 3 }))

    const songA = track({ artist: 'A', title: 'Short Song', positionMs: 0, isPlaying: true })
    gsmtc.emit('trackChanged', track({ isPlaying: false }), songA)
    await flush()

    vi.setSystemTime(T0 + 1_000)
    const songB = track({ artist: 'B', title: 'Song B', positionMs: 0, isPlaying: true })
    gsmtc.emit('trackChanged', songA, songB)
    await flush()

    expect(finalizing).toHaveLength(0)
  })

  it('reserves the output path for the duration of a write, so a second concurrent finalize for the same artist+title does not resolve to the identical not-yet-on-disk path', async () => {
    // Mirrors resolveOutputPath's real increment behavior, but keyed off reservedPaths
    // instead of the filesystem (these tests never touch real files) — this is the
    // exact race the reservation in SongFiles exists to close: two detached,
    // unserialized finalizes for the same track identity (e.g. a replayed song)
    // must not both resolve to "Song A.mp3" while the first is still encoding it.
    vi.mocked(resolveOutputPath).mockImplementation(({ outputDir, artist, title, format, reservedPaths }) => {
      const base = `${outputDir}\\${artist} - ${title}.${format}`
      if (!reservedPaths?.has(base)) return base
      return `${outputDir}\\${artist} - ${title} (2).${format}`
    })

    // Gate the first "Song A" encode so it's still in-flight (and its reservation
    // still held) when the second "Song A" finalize runs its own resolveOutputPath.
    let releaseFirstEncode: () => void = () => {}
    const firstEncodeGate = new Promise<void>((resolve) => { releaseFirstEncode = resolve })
    encodeMock.mockImplementationOnce(() => firstEncodeGate)

    const T0 = 8_000_000
    vi.setSystemTime(T0)
    const songA = track({ artist: 'Artist', title: 'Song A', positionMs: 0, isPlaying: true })
    const gsmtc = new FakeGsmtc(songA)
    const songFiles = new SongFiles()
    const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService, songFiles)
    const finished: RecordingEntry[] = []
    splitter.on('recordingFinished', (e) => finished.push(e))

    splitter.startListening(makeSettings())

    // Song A → B: outgoing "Song A" #1 starts finalizing (encode gated, reservation held).
    vi.setSystemTime(T0 + 3_000)
    const songB = track({ artist: 'Artist', title: 'Song B', positionMs: 0, isPlaying: true })
    gsmtc.emit('trackChanged', songA, songB)
    await flush()

    // Song B → A → B: outgoing "Song B" finalizes (unrelated path), then Song A plays
    // again and its own B-transition finalize ("Song A" #2) runs resolveOutputPath
    // while #1's reservation on the base path is still held.
    vi.setSystemTime(T0 + 6_000)
    gsmtc.emit('trackChanged', songB, songA)
    await flush()
    vi.setSystemTime(T0 + 9_000)
    gsmtc.emit('trackChanged', songA, songB)
    await flush()

    // Let the first, gated encode complete now that both resolutions have happened.
    releaseFirstEncode()
    await flush()

    // The second finalize's encode isn't gated, so it resolves (and emits recordingFinished)
    // before the first, gated one is released below — order isn't what's under test here,
    // only that the two concurrent finalizes landed on two DISTINCT paths instead of both
    // resolving to the same not-yet-on-disk "Song A.mp3" and clobbering each other.
    const songAResults = finished.filter((e) => e.title === 'Song A' && e.status === 'ok')
    expect(songAResults).toHaveLength(2)
    const paths = songAResults.map((e) => e.filePath).sort()
    expect(paths).toEqual(['C:\\Music\\Artist - Song A (2).mp3', 'C:\\Music\\Artist - Song A.mp3'])
    // The reservation must not leak past its write completing.
    expect(songFiles.has('C:\\Music\\Artist - Song A.mp3')).toBe(false)
  })

  it('skips starting a recording when the resolved output path is already taken (duplicate, action=skip)', () => {
    vi.mocked(resolveOutputPath).mockReturnValueOnce(null)

    const gsmtc = new FakeGsmtc(track({ isPlaying: true, title: 'Existing Song' }))
    const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
    const finished: RecordingEntry[] = []
    splitter.on('recordingFinished', (e) => finished.push(e))

    splitter.startListening(makeSettings({ duplicateAction: 'skip' }))

    expect(finished).toHaveLength(1)
    expect(finished[0]).toMatchObject({ title: 'Existing Song', status: 'skipped' })
    expect(finished[0].error).toMatch(/already exists/i)
    // The main recorder (instance 0) must never have been started for the duplicate.
    expect(FakeRecorder.instances[0].isRunning).toBe(false)
  })

  it('discards an in-progress sentinel recording via a fast stop once its metadata turns out to be a duplicate', async () => {
    vi.setSystemTime(3_000_000)

    const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
    const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
    const finished: RecordingEntry[] = []
    splitter.on('recordingFinished', (e) => finished.push(e))

    splitter.startListening(makeSettings())
    const warm = FakeRecorder.instances[1]
    expect(warm.isRunning).toBe(true)

    // Playback starts before GSMTC has resolved a title (sentinel capture).
    const sentinel = track({ title: '', artist: '', isPlaying: true, positionMs: 0 })
    gsmtc.emit('trackChanged', track({ isPlaying: false }), sentinel)
    await flush()
    expect(warm.isRunning).toBe(true) // promoted, still capturing
    const entryId = splitter.recordingProgress?.entryId
    expect(entryId).toBeTruthy()

    // The real metadata arrives a few seconds later and turns out to collide with an existing file.
    vi.setSystemTime(3_004_000)
    vi.mocked(resolveOutputPath).mockReturnValueOnce(null)
    const real = track({ title: 'Dup Song', artist: 'Dup Artist', isPlaying: true })
    gsmtc.emit('trackMetadataUpdated', real)
    await flush()

    expect(warm.stopCalls).toEqual([{ fast: true }])
    expect(encodeMock).not.toHaveBeenCalled()
    expect(finished).toHaveLength(1)
    expect(finished[0]).toMatchObject({ id: entryId, title: 'Dup Song', status: 'skipped', durationSec: 0 })
    // The row is dated by when the song began capturing, so the log sorts it before later songs.
    expect(finished[0].startedAt).toBe(3_000_000)
    expect(finished[0].error).toMatch(/already exists/i)
  })

  it('updates in-place instead of restarting when the same song identity is reported again mid-recording', async () => {
    vi.setSystemTime(4_000_000)

    const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
    const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
    const trackUpdated: GsmtcTrack[] = []
    const finished: RecordingEntry[] = []
    splitter.on('recordingTrackUpdated', (t) => trackUpdated.push(t))
    splitter.on('recordingFinished', (e) => finished.push(e))

    splitter.startListening(makeSettings())
    const songA = track({ artist: 'Artist A', title: 'Song A', positionMs: 0, isPlaying: true })
    gsmtc.emit('trackChanged', track({ isPlaying: false }), songA)
    await flush()

    const activeRecorder = FakeRecorder.instances[1]
    expect(activeRecorder.isRunning).toBe(true)

    // A redundant trackChanged for the identical song (e.g. album art populated late).
    const sameSongUpdate = track({ artist: 'Artist A', title: 'Song A', album: 'New Album', isPlaying: true, positionMs: 12_345 })
    gsmtc.emit('trackChanged', songA, sameSongUpdate)
    await flush()

    // No stop/restart happened — same recorder instance, no finalize, just a metadata update.
    expect(activeRecorder.stopCalls).toEqual([])
    expect(activeRecorder.isRunning).toBe(true)
    expect(finished).toHaveLength(0)
    expect(trackUpdated).toEqual([sameSongUpdate])
  })

  it('performs a graceful (non-fast) stop and finalizes the recording when stopListening is called', async () => {
    vi.setSystemTime(5_000_000)

    const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
    const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
    const finished: RecordingEntry[] = []
    splitter.on('recordingFinished', (e) => finished.push(e))

    splitter.startListening(makeSettings())
    const songA = track({ artist: 'Artist A', title: 'Song A', positionMs: 0, isPlaying: true })
    gsmtc.emit('trackChanged', track({ isPlaying: false }), songA)
    await flush()

    const activeRecorder = FakeRecorder.instances[1]
    vi.setSystemTime(5_010_000)
    await splitter.stopListening()

    expect(activeRecorder.stopCalls).toEqual([{ fast: false }])
    expect(finished).toHaveLength(1)
    expect(finished[0]).toMatchObject({ title: 'Song A', status: 'ok' })
  })

  it('registers the lossless source cache instead of deleting the temp WAV on a successful mp3 save', async () => {
    const T0 = 6_000_000
    vi.setSystemTime(T0)

    const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
    const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
    const finished: RecordingEntry[] = []
    splitter.on('recordingFinished', (e) => finished.push(e))

    splitter.startListening(makeSettings())
    const songA = track({ artist: 'Artist A', title: 'Song A', positionMs: 0, isPlaying: true })
    gsmtc.emit('trackChanged', track({ isPlaying: false }), songA)
    await flush()

    vi.setSystemTime(T0 + 3_000)
    const songB = track({ artist: 'Artist B', title: 'Song B', positionMs: 0, isPlaying: true })
    gsmtc.emit('trackChanged', songA, songB)
    await flush()

    expect(finished).toHaveLength(1)
    expect(finished[0]).toMatchObject({ title: 'Song A', status: 'ok' })
    expect(unlinkSync).not.toHaveBeenCalled()
    expect(LosslessSourceCache.register).toHaveBeenCalledTimes(1)
    const [registeredMp3Path, registeredTmpWav, ...registeredPart] = vi.mocked(LosslessSourceCache.register).mock.calls[0]
    expect(registeredMp3Path).toBe(finished[0].filePath)
    expect(registeredTmpWav).toContain('C:\\tmp\\rec-')

    // One encode call writes the audio and its tags: nothing is written to the file afterwards.
    expect(encodeMock).toHaveBeenCalledTimes(1)
    expect(encodeMock.mock.calls[0][0]).toMatchObject({
      format: 'mp3',
      input: registeredTmpWav,
      output: finished[0].filePath,
      bitrateKbps: 320
    })
    // A later trim counts from the same part of the recording (#73).
    expect(registeredPart).toEqual([encodeMock.mock.calls[0][0].startSec, encodeMock.mock.calls[0][0].durationSec])
    expect(vi.mocked(buildEncodeTags)).toHaveBeenCalledWith(expect.objectContaining({ title: 'Song A' }))
  })

  it('keeps the recording when an mp3 encode fails and says where, without registering the lossless source cache', async () => {
    encodeMock.mockRejectedValueOnce(new Error('ffmpeg exploded'))

    const T0 = 6_500_000
    vi.setSystemTime(T0)

    const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
    const keep = vi.fn(async (_wav: string, _song: GsmtcTrack) => 'C:\\data\\unsaved\\kept.wav')
    const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService, new SongFiles(), keep)
    const finished: RecordingEntry[] = []
    splitter.on('recordingFinished', (e) => finished.push(e))

    splitter.startListening(makeSettings())
    const songA = track({ artist: 'Artist A', title: 'Song A', positionMs: 0, isPlaying: true })
    gsmtc.emit('trackChanged', track({ isPlaying: false }), songA)
    await flush()

    vi.setSystemTime(T0 + 3_000)
    const songB = track({ artist: 'Artist B', title: 'Song B', positionMs: 0, isPlaying: true })
    gsmtc.emit('trackChanged', songA, songB)
    await flush()

    expect(finished).toHaveLength(1)
    expect(finished[0]).toMatchObject({
      title: 'Song A',
      status: 'error',
      keptFile: 'C:\\data\\unsaved\\kept.wav',
      error: "Couldn't save this song: ffmpeg exploded. Its recording was kept: use the folder button to find it."
    })
    expect(keep).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('C:\\tmp\\rec-'), expect.objectContaining({ title: 'Song A' }))
    // Neither the recording nor the song's own path (which could be another file by now) is deleted from here.
    expect(unlinkSync).not.toHaveBeenCalled()
    expect(LosslessSourceCache.register).not.toHaveBeenCalled()
    expect(finished[0].filePath).toBe('')
  })

  describe.each([
    { format: 'flac', keepsSource: false, bitrate: 320 },
    { format: 'opus', keepsSource: true, bitrate: 128 },
    { format: 'm4a', keepsSource: true, bitrate: 192 }
  ] as const)('saving a $format song', ({ format, keepsSource, bitrate }) => {
    async function recordTwoSongs(T0: number) {
      vi.setSystemTime(T0)
      const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      const finished: RecordingEntry[] = []
      splitter.on('recordingFinished', (e) => finished.push(e))

      splitter.startListening(makeSettings({ format, bitrate }))
      const songA = track({ artist: 'Artist A', title: 'Song A', positionMs: 0, isPlaying: true })
      gsmtc.emit('trackChanged', track({ isPlaying: false }), songA)
      await flush()

      vi.setSystemTime(T0 + 3_000)
      gsmtc.emit('trackChanged', songA, track({ artist: 'Artist B', title: 'Song B', positionMs: 0, isPlaying: true }))
      await flush()
      return finished
    }

    it(`encodes once with the ${format} format and the chosen bitrate, into a file with that extension`, async () => {
      const finished = await recordTwoSongs(7_000_000)

      expect(finished).toHaveLength(1)
      expect(finished[0]).toMatchObject({ title: 'Song A', status: 'ok' })
      expect(finished[0].filePath).toBe(`C:\\Music\\Artist A - Song A.${format}`)
      expect(encodeMock).toHaveBeenCalledTimes(1)
      expect(encodeMock.mock.calls[0][0]).toMatchObject({ format, output: finished[0].filePath, bitrateKbps: bitrate })
    })

    it(keepsSource
      ? 'keeps the temp WAV in the lossless source cache for a quick retrim, and does not delete it'
      : 'deletes the temp WAV once the file is saved, and keeps nothing in the lossless source cache', async () => {
      const finished = await recordTwoSongs(7_100_000)

      expect(finished[0]).toMatchObject({ status: 'ok' })
      if (keepsSource) {
        expect(LosslessSourceCache.register).toHaveBeenCalledTimes(1)
        expect(vi.mocked(LosslessSourceCache.register).mock.calls[0][0]).toBe(finished[0].filePath)
        expect(unlinkSync).not.toHaveBeenCalled()
      } else {
        expect(LosslessSourceCache.register).not.toHaveBeenCalled()
        expect(unlinkSync).toHaveBeenCalledTimes(1)
        expect(vi.mocked(unlinkSync).mock.calls[0][0]).toContain('C:\\tmp\\rec-')
      }
    })

    it('reports the error and deletes nothing when the encode fails, whatever the format', async () => {
      encodeMock.mockRejectedValueOnce(new Error('ffmpeg exploded'))
      const finished = await recordTwoSongs(7_200_000)

      expect(finished[0]).toMatchObject({ status: 'error', filePath: '' })
      expect(LosslessSourceCache.register).not.toHaveBeenCalled()
      expect(unlinkSync).not.toHaveBeenCalled()
    })
  })

  describe('isBusy (an app update must wait for it to be false)', () => {
    it('is false when nothing was started, true while listening, false again once stopped', async () => {
      const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      expect(splitter.isBusy).toBe(false)
      splitter.startListening(makeSettings())
      expect(splitter.isBusy).toBe(true)
      await splitter.stopListening()
      expect(splitter.isBusy).toBe(false)
    })

    it('stays true while ffmpeg is still stopping, and while the song is being saved, and ends false', async () => {
      vi.setSystemTime(7_000_000)
      const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      splitter.startListening(makeSettings())
      gsmtc.emit('trackChanged', track({ isPlaying: false }), track({ title: 'Song A', positionMs: 0 }))
      await flush()

      // The save is held open so the test can look at each stage.
      let finishEncode!: () => void
      encodeMock.mockImplementation(() => new Promise<void>((resolve) => (finishEncode = resolve)))
      try {
        FakeRecorder.manualStop = true
        vi.setSystemTime(7_010_000)
        const stopping = splitter.stopListening()
        await flush()

        // Stage 1: listening is already off, ffmpeg has not exited, no save has started.
        expect((splitter as unknown as { _active: boolean })._active).toBe(false)
        expect(encodeMock).not.toHaveBeenCalled()
        expect(splitter.isBusy).toBe(true)

        // Stage 2: ffmpeg is done; the song is being encoded and moved into place. (Stopping also
        // drops the idle warm recorder, which queues its own stop first, so release them all.)
        for (let i = 0; i < 3; i++) FakeRecorder.releaseNextStop()
        for (let i = 0; i < 20 && encodeMock.mock.calls.length === 0; i++) await flush()
        expect(encodeMock).toHaveBeenCalledTimes(1)
        expect(splitter.isBusy).toBe(true)

        // Stage 3: the save is done.
        finishEncode()
        await stopping
        await flush()
        expect(splitter.isBusy).toBe(false)
      } finally {
        encodeMock.mockReset()
        encodeMock.mockResolvedValue(undefined)
      }
    })

    it('stays true while the idle warm recorder is still stopping after listening ends', async () => {
      const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      splitter.startListening(makeSettings())
      const warm = FakeRecorder.instances[FakeRecorder.instances.length - 1]
      expect(warm.isRunning).toBe(true)

      // stopListening() does not wait for the warm recorder: it only asks it to stop.
      FakeRecorder.manualStop = true
      await splitter.stopListening()
      await flush()
      expect(warm.isRunning).toBe(true)
      expect(splitter.isBusy).toBe(true)

      for (let i = 0; i < 3; i++) FakeRecorder.releaseNextStop()
      await flush()
      expect(warm.isRunning).toBe(false)
      expect(splitter.isBusy).toBe(false)
    })

    it('goes back to false when the idle warm recorder fails to stop, so it cannot block an update for good', async () => {
      const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      splitter.startListening(makeSettings())
      const warm = FakeRecorder.instances[FakeRecorder.instances.length - 1]

      FakeRecorder.failStop = true
      await splitter.stopListening()
      await flush()
      expect(warm.stopCalls).toEqual([{ fast: true }])
      expect(splitter.isBusy).toBe(false)
    })

    it('goes back to false when a save fails, so a failed save cannot block an update for good', async () => {
      vi.setSystemTime(8_000_000)
      const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      splitter.on('error', () => {})
      splitter.startListening(makeSettings())
      gsmtc.emit('trackChanged', track({ isPlaying: false }), track({ title: 'Song A', positionMs: 0 }))
      await flush()
      encodeMock.mockRejectedValue(new Error('disk full'))
      try {
        vi.setSystemTime(8_010_000)
        await splitter.stopListening()
        await flush()
        expect(encodeMock).toHaveBeenCalled()
        expect(splitter.isBusy).toBe(false)
      } finally {
        encodeMock.mockReset()
        encodeMock.mockResolvedValue(undefined)
      }
    })
  })

  describe('stop after this song', () => {
    /** A splitter that is recording `songA`, started at T0. */
    async function recordingSongA(T0: number, settings: Partial<TrackSplitterSettings> = {}) {
      vi.setSystemTime(T0)
      const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      const finished: RecordingEntry[] = []
      const ended = vi.fn()
      splitter.on('recordingFinished', (e) => finished.push(e))
      splitter.on('sessionEnded', ended)
      splitter.startListening(makeSettings(settings))
      const songA = track({ artist: 'Artist A', title: 'Song A', positionMs: 0, isPlaying: true })
      gsmtc.emit('trackChanged', track({ isPlaying: false }), songA)
      await flush()
      return { gsmtc, splitter, finished, ended, songA }
    }

    it('keeps recording the current song, then saves it and stops at the next track change without starting the next', async () => {
      const T0 = 8_000_000
      const { gsmtc, splitter, finished, ended, songA } = await recordingSongA(T0)

      await expect(splitter.stopAfterTrack()).resolves.toBe('pending')
      expect(splitter.isStopPending).toBe(true)
      // Nothing was cut: the song is still being captured and nothing is saved yet.
      expect(finished).toHaveLength(0)
      expect(ended).not.toHaveBeenCalled()

      vi.setSystemTime(T0 + 4_000)
      const songB = track({ artist: 'Artist B', title: 'Song B', positionMs: 0, isPlaying: true })
      const instancesBefore = FakeRecorder.instances.length
      gsmtc.emit('trackChanged', songA, songB)
      await flush()

      // Song A is saved in full, with the same cut point a normal track change uses...
      expect(finished).toHaveLength(1)
      expect(finished[0]).toMatchObject({ title: 'Song A', status: 'ok', durationSec: 4 })
      // ...song B is not recorded, no new warm recorder is started, and the session is over.
      expect(ended).toHaveBeenCalledTimes(1)
      expect(splitter.isStopPending).toBe(false)
      expect(FakeRecorder.instances.slice(instancesBefore).filter((r) => r.isRunning)).toHaveLength(0)
      for (const event of ['trackChanged', 'trackMetadataUpdated', 'playStateChanged', 'artworkUpdated']) {
        expect(gsmtc.listenerCount(event)).toBe(0)
      }
      // The warm recorder was shut down and nothing keeps capturing.
      expect(FakeRecorder.instances.filter((r) => r.isRunning)).toHaveLength(0)
    })

    it('isBusy stays true while the outgoing song is still stopping after a "stop after this song" change', async () => {
      const T0 = 8_300_000
      const { gsmtc, splitter, finished, songA } = await recordingSongA(T0)
      await splitter.stopAfterTrack()

      // The song changes while ffmpeg takes its time to stop. The splitter has already swapped in a
      // new recorder and ended the session, so neither `_active` nor the current recorder shows it.
      FakeRecorder.manualStop = true
      vi.setSystemTime(T0 + 5_000)
      gsmtc.emit('trackChanged', songA, track({ title: 'Song B' }))
      await flush()
      expect((splitter as unknown as { _active: boolean })._active).toBe(false)
      expect(finished).toHaveLength(0)
      expect(splitter.isBusy).toBe(true)

      for (let i = 0; i < 4; i++) FakeRecorder.releaseNextStop()
      for (let i = 0; i < 20 && finished.length === 0; i++) await flush()
      expect(finished).toHaveLength(1)
      expect(finished[0]).toMatchObject({ title: 'Song A', status: 'ok' })
      await flush()
      expect(splitter.isBusy).toBe(false)
    })

    it('does not end on a metadata refresh of the same song', async () => {
      const T0 = 8_100_000
      const { gsmtc, splitter, finished, ended, songA } = await recordingSongA(T0)
      await splitter.stopAfterTrack()

      vi.setSystemTime(T0 + 1_000)
      gsmtc.emit('trackChanged', songA, { ...songA, album: 'Late album' })
      await flush()

      expect(ended).not.toHaveBeenCalled()
      expect(finished).toHaveLength(0)
      expect(splitter.isStopPending).toBe(true)
    })

    it('a second request (stop now) saves what was recorded at once and clears the wait', async () => {
      const T0 = 8_200_000
      const { gsmtc, splitter, finished, ended, songA } = await recordingSongA(T0)
      await splitter.stopAfterTrack()

      vi.setSystemTime(T0 + 2_000)
      await splitter.stopListening()

      expect(finished).toHaveLength(1)
      expect(finished[0]).toMatchObject({ title: 'Song A', status: 'ok' })
      expect(splitter.isStopPending).toBe(false)
      // A later track change does nothing: it is no longer listening.
      gsmtc.emit('trackChanged', songA, track({ title: 'Song B' }))
      await flush()
      expect(finished).toHaveLength(1)
      expect(ended).not.toHaveBeenCalled()
    })

    it('stops at once, with nothing to wait for, when no song is being recorded', async () => {
      const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      splitter.startListening(makeSettings())

      await expect(splitter.stopAfterTrack()).resolves.toBe('stopped')
      expect(splitter.isStopPending).toBe(false)
      expect(gsmtc.listenerCount('trackChanged')).toBe(0)

      // Not listening at all: still 'stopped', and nothing is left armed.
      await expect(splitter.stopAfterTrack()).resolves.toBe('stopped')
      expect(splitter.isStopPending).toBe(false)
    })

    it('ends the session when the music stops while waiting, after saving the song', async () => {
      const T0 = 8_300_000
      const { gsmtc, splitter, finished, ended } = await recordingSongA(T0)
      await splitter.stopAfterTrack()

      vi.setSystemTime(T0 + 3_000)
      gsmtc.emit('playStateChanged', false)
      await flush()

      expect(finished).toHaveLength(1)
      expect(finished[0]).toMatchObject({ title: 'Song A', status: 'ok' })
      expect(ended).toHaveBeenCalledTimes(1)
      expect(splitter.isStopPending).toBe(false)
    })

    it('ends the wait when playback stops on a source that is not the selected one', async () => {
      const T0 = 8_350_000
      const { gsmtc, splitter, finished, ended } = await recordingSongA(T0, { sessionFilter: 'Spotify.exe' })
      await splitter.stopAfterTrack()

      vi.setSystemTime(T0 + 3_000)
      gsmtc.currentTrack = track({ sourceAppId: 'Other.exe', isPlaying: false })
      gsmtc.emit('playStateChanged', false)
      await flush()

      expect(finished).toHaveLength(1)
      expect(ended).toHaveBeenCalledTimes(1)
      expect(splitter.isStopPending).toBe(false)
      expect(gsmtc.listenerCount('playStateChanged')).toBe(0)
    })

    it('a pause followed at once by a resume does not leave a recorder running after the session ends', async () => {
      const T0 = 8_360_000
      const { gsmtc, splitter, finished, ended } = await recordingSongA(T0)
      await splitter.stopAfterTrack()

      // The pause's stop is slow to settle (ffmpeg takes a moment to exit)...
      FakeRecorder.manualStop = true
      vi.setSystemTime(T0 + 3_000)
      gsmtc.currentTrack = track({ title: 'Song A', artist: 'Artist A', isPlaying: false })
      gsmtc.emit('playStateChanged', false)
      await flush()
      // ...and playback resumes before it has.
      gsmtc.currentTrack = track({ title: 'Song A', artist: 'Artist A', isPlaying: true })
      gsmtc.emit('playStateChanged', true)
      await flush()

      // Let every stop settle: the pause's, then the warm recorder shut down when the session ends.
      FakeRecorder.releaseNextStop()
      await flush()
      FakeRecorder.releaseNextStop()
      await flush()

      expect(ended).toHaveBeenCalledTimes(1)
      expect(splitter.isStopPending).toBe(false)
      expect(finished).toHaveLength(1)
      // Nothing — neither a recording nor a warm recorder — is still capturing.
      expect(FakeRecorder.instances.filter((r) => r.isRunning)).toHaveLength(0)
    })

    it('saves the full song when the next track arrives paused part-way in', async () => {
      const T0 = 8_380_000
      const { gsmtc, splitter, finished, ended, songA } = await recordingSongA(T0)
      await splitter.stopAfterTrack()

      vi.setSystemTime(T0 + 4_000)
      // A paused song's position is where it was left, not time that has passed since the switch.
      gsmtc.emit('trackChanged', songA, track({ title: 'Song B', isPlaying: false, positionMs: 30_000 }))
      await flush()

      expect(ended).toHaveBeenCalledTimes(1)
      expect(finished).toHaveLength(1)
      expect(finished[0]).toMatchObject({ title: 'Song A', status: 'ok', durationSec: 4 })
    })

    it('ends the wait when the song being waited on turns out to be a duplicate and is discarded', async () => {
      const T0 = 8_370_000
      vi.setSystemTime(T0)
      const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      const finished: RecordingEntry[] = []
      const ended = vi.fn()
      splitter.on('recordingFinished', (e) => finished.push(e))
      splitter.on('sessionEnded', ended)
      splitter.startListening(makeSettings())

      // The song starts before its title is known, so it is recorded under a placeholder.
      gsmtc.emit('trackChanged', track({ isPlaying: false }), track({ title: '', artist: '', isPlaying: true }))
      await flush()
      await expect(splitter.stopAfterTrack()).resolves.toBe('pending')

      // The title arrives and the file already exists: the recording is discarded.
      vi.mocked(resolveOutputPath).mockReturnValue(null)
      gsmtc.emit('trackMetadataUpdated', track({ title: 'Song A', artist: 'Artist A', isPlaying: true }))
      await flush()

      expect(finished).toHaveLength(1)
      expect(finished[0]).toMatchObject({ status: 'skipped' })
      expect(ended).toHaveBeenCalledTimes(1)
      expect(splitter.isStopPending).toBe(false)
      expect(FakeRecorder.instances.filter((r) => r.isRunning)).toHaveLength(0)
    })

    it('does not start a new recording from a metadata update once the recorder behind the wait has died', async () => {
      const T0 = 8_390_000
      const { gsmtc, splitter, ended, songA } = await recordingSongA(T0)
      await splitter.stopAfterTrack()

      // ffmpeg dies mid-song, then the source re-sends the song's metadata.
      ;(splitter as unknown as { _recorder: { isRunning: boolean } })._recorder.isRunning = false
      const startsBefore = FakeRecorder.instances.length
      gsmtc.emit('trackMetadataUpdated', { ...songA, album: 'Refreshed' })
      await flush()

      expect(ended).toHaveBeenCalledTimes(1)
      expect(splitter.isStopPending).toBe(false)
      expect(FakeRecorder.instances).toHaveLength(startsBefore)
      expect(FakeRecorder.instances.filter((r) => r.isRunning)).toHaveLength(0)
    })

    it('does not carry a finished wait into the next recording session', async () => {
      const T0 = 8_400_000
      const { gsmtc, splitter, ended, songA } = await recordingSongA(T0)
      await splitter.stopAfterTrack()
      vi.setSystemTime(T0 + 2_000)
      gsmtc.emit('trackChanged', songA, track({ title: 'Song B', positionMs: 0 }))
      await flush()
      expect(ended).toHaveBeenCalledTimes(1)

      // Start again: the next song change records normally instead of ending the session.
      gsmtc.currentTrack = track({ title: 'Song C', isPlaying: true })
      splitter.startListening(makeSettings())
      expect(splitter.isStopPending).toBe(false)
      vi.setSystemTime(T0 + 5_000)
      const songD = track({ artist: 'Artist D', title: 'Song D', positionMs: 0, isPlaying: true })
      gsmtc.emit('trackChanged', gsmtc.currentTrack, songD)
      await flush()
      expect(ended).toHaveBeenCalledTimes(1)
      expect(gsmtc.listenerCount('trackChanged')).toBe(1)
    })
  })

  describe('recorder dies on its own (ffmpeg crash)', () => {
    type Died = { isRunning: boolean; emit: (event: string, ...args: unknown[]) => boolean }
    const activeRecorder = (splitter: TrackSplitter) => (splitter as unknown as { _recorder: Died })._recorder

    async function recordingSongA(T0: number) {
      vi.setSystemTime(T0)
      vi.mocked(powerSaveBlocker.stop).mockClear()
      const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      const finished: RecordingEntry[] = []
      const started: GsmtcTrack[] = []
      splitter.on('recordingFinished', (e) => finished.push(e))
      splitter.on('recordingStarted', (t) => started.push(t))
      splitter.on('error', () => {}) // an unhandled 'error' event would throw
      splitter.startListening(makeSettings())
      const songA = track({ artist: 'Artist A', title: 'Song A', positionMs: 0, isPlaying: true })
      gsmtc.emit('trackChanged', track({ isPlaying: false }), songA)
      await flush()
      return { gsmtc, splitter, finished, started, songA }
    }

    it('tells the user the song was lost, cleans up, and keeps listening for the next song', async () => {
      const T0 = 9_000_000
      const { gsmtc, splitter, finished, started, songA } = await recordingSongA(T0)

      const rec = activeRecorder(splitter)
      const entryId = splitter.recordingProgress?.entryId
      expect(entryId).toBeTruthy()
      rec.isRunning = false
      // ffmpeg exits by itself: the app didn't ask for it.
      rec.emit('stopped', 'C:\\tmp\\crashed.wav')

      expect(finished).toHaveLength(1)
      expect(finished[0]).toMatchObject({ id: entryId, title: 'Song A', status: 'error', durationSec: 0 })
      expect(finished[0].error).toMatch(/stopped unexpectedly.*not saved/i)
      expect(unlinkSync).toHaveBeenCalledWith('C:\\tmp\\crashed.wav')
      expect(powerSaveBlocker.stop).toHaveBeenCalledTimes(1)
      expect(encodeMock).not.toHaveBeenCalled()

      // Still listening: the next song records normally.
      vi.setSystemTime(T0 + 3_000)
      const songB = track({ artist: 'Artist B', title: 'Song B', positionMs: 0, isPlaying: true })
      gsmtc.emit('trackChanged', songA, songB)
      await flush()
      expect(started.map((t) => t.title)).toEqual(['Song A', 'Song B'])
      expect(finished).toHaveLength(1) // nothing more was saved or reported for the lost song
    })

    it('gives one error row, not two, when ffmpeg reports an error and then exits', async () => {
      const { splitter, finished } = await recordingSongA(9_050_000)
      const rec = activeRecorder(splitter)
      rec.isRunning = false
      rec.emit('error', new Error('spawn ffmpeg ENOENT'))
      rec.emit('stopped', 'C:\\tmp\\crashed.wav')
      expect(finished).toHaveLength(1)
      expect(finished[0]).toMatchObject({ title: 'Song A', status: 'error' })
    })

    it('names a song without a real title "Current song", not the app that was playing it', async () => {
      vi.setSystemTime(9_060_000)
      const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      const finished: RecordingEntry[] = []
      splitter.on('recordingFinished', (e) => finished.push(e))
      splitter.on('error', () => {})
      splitter.startListening(makeSettings())
      // The source's own name stands in for the title until the real one arrives.
      gsmtc.emit('trackChanged', track({ isPlaying: false }), track({ title: 'Spotify.exe', sourceAppId: 'Spotify.exe', isPlaying: true }))
      await flush()

      const rec = activeRecorder(splitter)
      rec.isRunning = false
      rec.emit('stopped', 'C:\\tmp\\crashed.wav')

      expect(finished).toHaveLength(1)
      expect(finished[0]).toMatchObject({ title: 'Current song', status: 'error' })
    })

    it('still clears the song when a listener of the splitter\'s error event throws', async () => {
      const { splitter, finished } = await recordingSongA(9_070_000)
      splitter.removeAllListeners('error')
      splitter.on('error', () => { throw new Error('listener bug') })
      const rec = activeRecorder(splitter)
      rec.isRunning = false
      expect(() => rec.emit('error', new Error('spawn ffmpeg ENOENT'))).toThrow('listener bug')
      expect(finished).toHaveLength(1)
      expect(finished[0]).toMatchObject({ status: 'error' })
    })

    it('waits for ffmpeg to really exit when an error arrives while it is still running, then deletes its temp file', async () => {
      const { splitter, finished } = await recordingSongA(9_080_000)
      const rec = activeRecorder(splitter)

      // An error with the process still alive (isRunning stays true) is not yet the end.
      rec.emit('error', new Error('could not signal ffmpeg'))
      expect(finished).toHaveLength(0)

      // When it does exit, the song is reported once and the half-written file is removed.
      rec.isRunning = false
      rec.emit('stopped', 'C:\\tmp\\late.wav')
      expect(finished).toHaveLength(1)
      expect(finished[0]).toMatchObject({ title: 'Song A', status: 'error' })
      expect(unlinkSync).toHaveBeenCalledWith('C:\\tmp\\late.wav')
    })

    it('ends a pending stop even when a listener of the error row throws', async () => {
      const { splitter } = await recordingSongA(9_090_000)
      const ended = vi.fn()
      splitter.on('sessionEnded', ended)
      splitter.on('recordingFinished', () => { throw new Error('window already closed') })
      await splitter.stopAfterTrack()

      const rec = activeRecorder(splitter)
      rec.isRunning = false
      expect(() => rec.emit('stopped', 'C:\\tmp\\crashed.wav')).toThrow('window already closed')

      expect(ended).toHaveBeenCalledTimes(1)
      expect(splitter.isStopPending).toBe(false)
    })

    it('does not report a stop the app asked for as a crash', async () => {
      const T0 = 9_100_000
      const { splitter, finished } = await recordingSongA(T0)
      const rec = activeRecorder(splitter)

      FakeRecorder.manualStop = true
      vi.setSystemTime(T0 + 4_000)
      const stopping = splitter.stopListening()
      await flush()
      // ffmpeg's exit event arrives while the stop is still being handled.
      rec.emit('stopped', 'C:\\tmp\\rec-1.wav')
      FakeRecorder.releaseNextStop()
      FakeRecorder.releaseNextStop()
      await stopping
      await flush()

      expect(finished).toHaveLength(1)
      expect(finished[0]).toMatchObject({ title: 'Song A', status: 'ok' })
    })

    it('releases the power-save blocker when stopping after the recorder died without a word', async () => {
      const T0 = 9_200_000
      const { splitter } = await recordingSongA(T0)
      expect(powerSaveBlocker.start).toHaveBeenCalled()

      activeRecorder(splitter).isRunning = false // gone, and no event was seen
      await splitter.stopListening()

      expect(powerSaveBlocker.stop).toHaveBeenCalledTimes(1)
    })

    it('ends a pending "stop after this song" because there is no song left to wait for', async () => {
      const T0 = 9_300_000
      const { splitter, finished } = await recordingSongA(T0)
      const ended = vi.fn()
      splitter.on('sessionEnded', ended)
      await splitter.stopAfterTrack()

      const rec = activeRecorder(splitter)
      rec.isRunning = false
      rec.emit('stopped', 'C:\\tmp\\crashed.wav')

      expect(ended).toHaveBeenCalledTimes(1)
      expect(splitter.isStopPending).toBe(false)
      expect(finished).toHaveLength(1)
      expect(finished[0].status).toBe('error')
    })
  })
  describe('after the recorder is lost (it crashed, or could not start): wait for the next song', () => {
    type Rec = { isRunning: boolean; startCalls: string[]; emit: (event: string, ...args: unknown[]) => boolean }
    const active = (splitter: TrackSplitter) => (splitter as unknown as { _recorder: Rec })._recorder

    function setupSplitter(initial: GsmtcTrack) {
      const gsmtc = new FakeGsmtc(initial)
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      const finished: RecordingEntry[] = []
      const started: GsmtcTrack[] = []
      const phases: RecorderPhase[] = []
      splitter.on('recordingFinished', (e) => finished.push(e))
      splitter.on('recordingStarted', (t) => started.push(t))
      splitter.on('phaseChanged', (p) => phases.push(p))
      splitter.on('error', () => {}) // an unhandled 'error' event would throw
      return { gsmtc, splitter, finished, started, phases }
    }

    /** A song that begins before the player has told us its title, recorded under a placeholder. */
    async function placeholderRecording(placeholderTitle: string) {
      vi.setSystemTime(20_000_000)
      const s = setupSplitter(track({ isPlaying: false, title: '' }))
      s.splitter.startListening(makeSettings())
      const placeholder = track({ title: placeholderTitle, artist: '', album: '', isPlaying: true, positionMs: 0 })
      s.gsmtc.currentTrack = placeholder
      s.gsmtc.emit('trackChanged', track({ isPlaying: false }), placeholder)
      await flush()
      return { ...s, placeholder }
    }

    /** A song with its title, recorded from the start. */
    function titledRecording() {
      vi.setSystemTime(21_000_000)
      const song = track({ artist: 'Artist A', title: 'Song A', isPlaying: true, positionMs: 0 })
      const s = setupSplitter(song)
      s.splitter.startListening(makeSettings())
      return { ...s, song }
    }

    const crash = (splitter: TrackSplitter): void => {
      const rec = active(splitter)
      rec.isRunning = false
      rec.emit('stopped', 'C:\\tmp\\crashed.wav')
    }

    // ── #50: nothing records the rest of a lost song ─────────────────────

    it.each([
      ['no title yet', ''],
      ["the app's own name standing in for the title", 'Spotify.exe']
    ])('a title that arrives after a crash (%s) does not start a recording of the rest of the song', async (_label, placeholderTitle) => {
      const { gsmtc, splitter, finished, started } = await placeholderRecording(placeholderTitle)
      crash(splitter)
      expect(finished).toHaveLength(1)
      const startCalls = active(splitter).startCalls.length
      const startedBefore = started.length

      const titled = track({ title: 'Song A', artist: 'Artist A', isPlaying: true, positionMs: 4_000 })
      gsmtc.currentTrack = titled
      gsmtc.emit('trackMetadataUpdated', titled)
      await flush()

      expect(active(splitter).startCalls.length).toBe(startCalls) // nothing was started
      expect(active(splitter).isRunning).toBe(false)
      expect(started).toHaveLength(startedBefore) // and nothing was announced
      expect(finished).toHaveLength(1) // and no second row
      expect(splitter.phase.phase).toBe('waiting')
    })

    it('a late album for a song lost with its title known does not start a recording either', async () => {
      const { gsmtc, splitter, finished, song } = titledRecording()
      crash(splitter)
      const startCalls = active(splitter).startCalls.length

      const withAlbum = { ...song, album: 'The Album', positionMs: 6_000 }
      gsmtc.currentTrack = withAlbum
      gsmtc.emit('trackMetadataUpdated', withAlbum)
      await flush()

      expect(active(splitter).startCalls.length).toBe(startCalls)
      expect(finished).toHaveLength(1)
    })

    it('a pause and resume after the crash does not record the rest of the song', async () => {
      const { gsmtc, splitter, finished, song } = titledRecording()
      crash(splitter)
      const startCalls = active(splitter).startCalls.length

      gsmtc.currentTrack = { ...song, isPlaying: false, positionMs: 20_000 }
      gsmtc.emit('playStateChanged', false)
      await flush()
      gsmtc.currentTrack = { ...song, isPlaying: true, positionMs: 25_000 }
      gsmtc.emit('playStateChanged', true)
      await flush()

      expect(active(splitter).startCalls.length).toBe(startCalls)
      expect(finished).toHaveLength(1)
      expect(splitter.phase.phase).toBe('waiting')
    })

    it('a resume after a crash of a song that had no title yet does not record the rest of it', async () => {
      const { gsmtc, splitter, finished } = await placeholderRecording('Spotify.exe')
      crash(splitter)
      const startCalls = active(splitter).startCalls.length

      // The title is known by now, but no update event was seen: the lost song can't be told from it by name.
      const titled = track({ title: 'Song A', artist: 'Artist A', isPlaying: true, positionMs: 30_000 })
      gsmtc.currentTrack = { ...titled, isPlaying: false }
      gsmtc.emit('playStateChanged', false)
      await flush()
      gsmtc.currentTrack = titled
      gsmtc.emit('playStateChanged', true)
      await flush()

      expect(active(splitter).startCalls.length).toBe(startCalls)
      expect(finished).toHaveLength(1)
    })

    it('a title that arrives as a track change well into the song is the lost song, not a new one', async () => {
      // GSMTC sends the title this way once its wait for it has timed out, long after the song began.
      const { gsmtc, splitter, finished, started, placeholder } = await placeholderRecording('')
      crash(splitter)
      const startCalls = active(splitter).startCalls.length
      const startedBefore = started.length

      vi.setSystemTime(20_012_000)
      const titled = track({ title: 'Song A', artist: 'Artist A', isPlaying: true, positionMs: 12_000 })
      gsmtc.currentTrack = titled
      gsmtc.emit('trackChanged', placeholder, titled)
      await flush()

      expect(active(splitter).startCalls.length).toBe(startCalls)
      expect(started).toHaveLength(startedBefore)
      expect(finished).toHaveLength(1)
      expect(splitter.phase.phase).toBe('waiting')
    })

    it('a title from another app that arrives as a track change is a new song, and records', async () => {
      const { gsmtc, splitter, started, placeholder } = await placeholderRecording('')
      crash(splitter)

      vi.setSystemTime(20_012_000)
      const other = track({ title: 'Other Song', sourceAppId: 'Other.exe', isPlaying: true, positionMs: 12_000 })
      gsmtc.currentTrack = other
      gsmtc.emit('trackChanged', placeholder, other)
      await flush()

      expect(started.map((t) => t.title)).toContain('Other Song')
      expect(splitter.phase.phase).toBe('normal')
    })

    it('a title that arrives as a track change in the first seconds is taken as a song change', async () => {
      // The one case told apart from a new song by position alone: within MID_SONG_THRESHOLD_MS the
      // song is recorded from where it is, as a song joined a few seconds in is anywhere in the app.
      const { gsmtc, splitter, started, placeholder } = await placeholderRecording('')
      crash(splitter)

      vi.setSystemTime(20_002_000)
      const titled = track({ title: 'Song A', artist: 'Artist A', isPlaying: true, positionMs: 2_000 })
      gsmtc.currentTrack = titled
      gsmtc.emit('trackChanged', placeholder, titled)
      await flush()

      expect(started.map((t) => t.title)).toContain('Song A')
      expect(splitter.phase.phase).toBe('normal')
    })

    it('metadata from another app is not taken as the lost song', async () => {
      const { gsmtc, splitter } = await placeholderRecording('')
      crash(splitter)

      const other = track({ title: 'Other Song', sourceAppId: 'Other.exe', isPlaying: true, positionMs: 30_000 })
      gsmtc.emit('trackMetadataUpdated', other)
      await flush()

      expect((splitter as unknown as { _flowTrack: GsmtcTrack })._flowTrack.title).toBe('')
    })

    it('a different song reported by a resume before its track change ends the wait, and the window follows', async () => {
      const { gsmtc, splitter, started, phases } = titledRecording()
      crash(splitter)
      expect(splitter.phase.phase).toBe('waiting')

      const songB = track({ artist: 'Artist B', title: 'Song B', isPlaying: true, positionMs: 1_000 })
      gsmtc.currentTrack = songB
      gsmtc.emit('playStateChanged', true)
      await flush()

      expect(started.map((t) => t.title)).toContain('Song B')
      // Not left showing "Waiting for next song" over a recording that is running.
      expect(splitter.phase.phase).toBe('normal')
      expect(phases.at(-1)).toEqual({ phase: 'normal' })
    })

    it('the next song change ends the wait, and that song records as usual', async () => {
      const { gsmtc, splitter, started, phases, placeholder } = await placeholderRecording('')
      crash(splitter)
      expect(splitter.phase.phase).toBe('waiting')

      vi.setSystemTime(20_003_000)
      const songB = track({ artist: 'Artist B', title: 'Song B', positionMs: 0, isPlaying: true })
      gsmtc.currentTrack = songB
      gsmtc.emit('trackChanged', placeholder, songB)
      await flush()

      expect(started.map((t) => t.title)).toContain('Song B')
      expect(splitter.phase.phase).toBe('normal')
      expect(phases.at(-1)).toEqual({ phase: 'normal' })
    })

    it('a recorder that stopped before the title arrived, with no crash, still starts fresh for the song', () => {
      // The rare race the "recorder not running" branch exists for: nothing waiting, nothing running.
      const { gsmtc, splitter, started } = setupSplitter(track({ isPlaying: false, title: '' }))
      splitter.startListening(makeSettings())

      const song = track({ title: 'Song R', artist: 'Artist R', isPlaying: true })
      gsmtc.currentTrack = song
      gsmtc.emit('trackMetadataUpdated', song)

      expect(started.map((t) => t.title)).toEqual(['Song R'])
    })

    // ── #51: the window says capture stopped ─────────────────────────────

    it('tells the window that capture stopped while the session stays armed, with the reason', async () => {
      const { splitter, phases } = titledRecording()
      crash(splitter)

      expect(splitter.phase).toEqual({
        phase: 'waiting',
        note: expect.stringMatching(/recorder stopped.*not saved.*waiting for the next song/i)
      })
      expect(phases.at(-1)).toEqual(splitter.phase)
      expect(splitter.isBusy).toBe(true) // still listening: an update must not quit under it
    })

    it('stopping from the waiting state goes idle and stops listening', async () => {
      const { gsmtc, splitter, phases } = titledRecording()
      crash(splitter)

      await splitter.stopListening()

      expect(splitter.phase.phase).toBe('normal')
      expect(phases.at(-1)).toEqual({ phase: 'normal' })
      expect(gsmtc.listenerCount('trackChanged')).toBe(0)
    })

    it('a crash while "stop after this song" is pending ends the session instead of waiting', async () => {
      const { splitter, phases } = titledRecording()
      const ended = vi.fn()
      splitter.on('sessionEnded', ended)
      await splitter.stopAfterTrack()

      crash(splitter)

      expect(ended).toHaveBeenCalledTimes(1)
      expect(splitter.phase.phase).toBe('normal')
      expect(phases.some((p) => p.phase === 'waiting')).toBe(false)
    })

    it('does not report a stop the app asked for as a lost recorder', async () => {
      const { splitter, finished } = titledRecording()

      await splitter.stopListening()
      await flush()

      expect(splitter.phase.phase).toBe('normal')
      expect(finished.every((r) => r.status !== 'error')).toBe(true)
    })

    // ── a recorder that cannot even start ────────────────────────────────

    it('a recorder that cannot start gives one row and a wait, not a throw, and puts its state back', () => {
      vi.setSystemTime(22_000_000)
      vi.mocked(powerSaveBlocker.stop).mockClear()
      FakeRecorder.failStart = true
      const song = track({ artist: 'Artist F', title: 'Song F', isPlaying: true })
      const { splitter, finished, started } = setupSplitter(song)

      expect(() => splitter.startListening(makeSettings())).not.toThrow()

      expect(finished).toHaveLength(1)
      expect(finished[0]).toMatchObject({ title: 'Song F', status: 'error' })
      expect(finished[0].error).toMatch(/couldn't start.*not saved/i)
      expect(started).toHaveLength(0)
      expect(splitter.phase).toEqual({ phase: 'waiting', note: expect.stringMatching(/couldn't start.*waiting for the next song/i) })
      expect(powerSaveBlocker.stop).toHaveBeenCalledTimes(1) // the blocker taken for it is given back
      expect(splitter.isBusy).toBe(true) // armed for the next song
    })

    it('after a recorder that could not start, the same song is not tried again and the next one is', async () => {
      vi.setSystemTime(22_100_000)
      FakeRecorder.failStart = true
      // No album yet: one that arrives late is the same song (two different albums would not be).
      const song = track({ artist: 'Artist F', title: 'Song F', album: '', isPlaying: true })
      const { gsmtc, splitter, finished, started } = setupSplitter(song)
      splitter.startListening(makeSettings())

      // The same song: a resume and a late album each try to record it again, and are refused.
      gsmtc.currentTrack = { ...song, isPlaying: false }
      gsmtc.emit('playStateChanged', false)
      await flush()
      gsmtc.currentTrack = { ...song, album: 'Late Album', isPlaying: true, positionMs: 9_000 }
      gsmtc.emit('trackMetadataUpdated', gsmtc.currentTrack)
      gsmtc.emit('playStateChanged', true)
      await flush()
      expect(finished).toHaveLength(1)

      // The next song, with the recorder working again.
      FakeRecorder.failStart = false
      vi.setSystemTime(22_103_000)
      const songB = track({ artist: 'Artist B', title: 'Song B', isPlaying: true, positionMs: 0 })
      gsmtc.currentTrack = songB
      gsmtc.emit('trackChanged', song, songB)
      await flush()
      expect(started.map((t) => t.title)).toEqual(['Song B'])
      expect(splitter.phase.phase).toBe('normal')
    })

    it('a recorder that cannot start for a song without a title yet is handled the same way, inside the event handler', async () => {
      vi.setSystemTime(22_200_000)
      // Failing from the start, so the idle (warm) recorder is not running either to be promoted.
      FakeRecorder.failStart = true
      const { gsmtc, splitter, finished } = setupSplitter(track({ isPlaying: false, title: '' }))
      splitter.startListening(makeSettings())

      const placeholder = track({ title: '', artist: '', album: '', isPlaying: true })
      gsmtc.currentTrack = placeholder
      expect(() => gsmtc.emit('trackChanged', track({ isPlaying: false }), placeholder)).not.toThrow()
      await flush()

      expect(finished).toHaveLength(1)
      expect(finished[0]).toMatchObject({ title: 'Current song', status: 'error' })
      expect(splitter.phase.phase).toBe('waiting')
    })
  })

  describe("reported issues: duplicate rows, non-Error failures, entry ids", () => {
    const skippedFor = (rows: RecordingEntry[], title: string) =>
      rows.filter((r) => r.title === title && r.status === "skipped")

    it("reports a song that already exists once, even when its album arrives late and the song then ends", async () => {
      const T0 = 12_000_000
      vi.setSystemTime(T0)
      vi.mocked(resolveOutputPath).mockImplementation(({ outputDir, artist, title, format }) =>
        title === "Existing Song" ? null : `${outputDir}\\${artist} - ${title}.${format}`
      )
      const gsmtc = new FakeGsmtc(track({ isPlaying: true, title: "Existing Song", album: "" }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      const finished: RecordingEntry[] = []
      splitter.on("recordingFinished", (e) => finished.push(e))
      splitter.startListening(makeSettings({ duplicateAction: "skip" }))
      expect(skippedFor(finished, "Existing Song")).toHaveLength(1)

      // Same song, now with its album: not a new song.
      vi.setSystemTime(T0 + 2_000)
      gsmtc.emit("trackChanged", gsmtc.currentTrack, track({ isPlaying: true, title: "Existing Song", album: "Late Album" }))
      await flush()

      // The song ends and the next one starts.
      vi.setSystemTime(T0 + 20_000)
      gsmtc.emit("trackChanged", gsmtc.currentTrack, track({ isPlaying: true, title: "Next Song", artist: "Other" }))
      await flush()

      expect(skippedFor(finished, "Existing Song")).toHaveLength(1)
    })

    it("does not report a skipped song again when it is paused and resumed", async () => {
      vi.setSystemTime(12_050_000)
      vi.mocked(resolveOutputPath).mockImplementation(() => null)
      const gsmtc = new FakeGsmtc(track({ isPlaying: true, title: "Existing Song" }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      const finished: RecordingEntry[] = []
      splitter.on("recordingFinished", (e) => finished.push(e))
      splitter.startListening(makeSettings({ duplicateAction: "skip" }))
      expect(finished).toHaveLength(1)

      gsmtc.emit("playStateChanged", false)
      gsmtc.emit("playStateChanged", true)
      await flush()

      expect(finished).toHaveLength(1)
    })

    it("reports a skipped song again when it comes round after a different song", async () => {
      const T0 = 12_060_000
      vi.setSystemTime(T0)
      vi.mocked(resolveOutputPath).mockImplementation(({ outputDir, artist, title, format }) =>
        title === "Existing Song" ? null : `${outputDir}\\${artist} - ${title}.${format}`
      )
      const gsmtc = new FakeGsmtc(track({ isPlaying: true, title: "Existing Song" }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      const finished: RecordingEntry[] = []
      splitter.on("recordingFinished", (e) => finished.push(e))
      splitter.startListening(makeSettings({ duplicateAction: "skip" }))

      vi.setSystemTime(T0 + 10_000)
      gsmtc.emit("trackChanged", gsmtc.currentTrack, track({ isPlaying: true, title: "Other Song", artist: "Other" }))
      await flush()
      vi.setSystemTime(T0 + 20_000)
      gsmtc.emit("trackChanged", gsmtc.currentTrack, track({ isPlaying: true, title: "Existing Song" }))
      await flush()
      vi.setSystemTime(T0 + 30_000)
      gsmtc.emit("trackChanged", gsmtc.currentTrack, track({ isPlaying: true, title: "Last Song", artist: "Last" }))
      await flush()

      expect(skippedFor(finished, "Existing Song")).toHaveLength(2)
    })

    it("keeps ids increasing when the clock steps backwards", async () => {
      vi.setSystemTime(12_300_000)
      vi.mocked(resolveOutputPath).mockImplementation(() => null)
      const gsmtc = new FakeGsmtc(track({ isPlaying: true, title: "Dup One", artist: "A" }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      const finished: RecordingEntry[] = []
      splitter.on("recordingFinished", (e) => finished.push(e))
      splitter.startListening(makeSettings({ duplicateAction: "skip" }))
      vi.setSystemTime(12_000_000) // the system clock was set back
      gsmtc.emit("trackChanged", gsmtc.currentTrack, track({ isPlaying: true, title: "Dup Two", artist: "B" }))
      await flush()
      vi.setSystemTime(12_010_000)
      gsmtc.emit("trackChanged", gsmtc.currentTrack, track({ isPlaying: true, title: "Dup Three", artist: "C" }))
      await flush()
      vi.setSystemTime(12_020_000) // still earlier than the first row's time
      gsmtc.emit("trackChanged", gsmtc.currentTrack, track({ isPlaying: true, title: "Dup Four", artist: "D" }))
      await flush()

      // Every row, not just the first two: bumping once and then reading the clock again would pass.
      expect(finished.length).toBeGreaterThanOrEqual(3)
      for (let i = 1; i < finished.length; i++) {
        expect(Number(finished[i].id)).toBeGreaterThan(Number(finished[i - 1].id))
      }
    })

    it("gives the error row a message when the recorder fails with something that is not an Error", async () => {
      vi.setSystemTime(12_100_000)
      const gsmtc = new FakeGsmtc(track({ isPlaying: true, title: "Song A" }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      const finished: RecordingEntry[] = []
      splitter.on("recordingFinished", (e) => finished.push(e))
      splitter.on("error", () => {})
      splitter.startListening(makeSettings())
      ;(FakeRecorder.instances[0] as unknown as { stop: () => Promise<string> }).stop = () => Promise.reject("disk full")

      await splitter.stopListening()
      await flush()

      expect(finished).toHaveLength(1)
      expect(finished[0]).toMatchObject({ title: "Song A", status: "error" })
      expect(finished[0].error).toBe("disk full")
    })

    it("reports a song once when it was recorded before being found to exist, then paused and resumed", async () => {
      const T0 = 12_070_000
      vi.setSystemTime(T0)
      vi.mocked(resolveOutputPath).mockImplementation(({ outputDir, artist, title, format }) =>
        title === "Existing Song" ? null : `${outputDir}\\${artist} - ${title}.${format}`
      )
      const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: "" }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      const finished: RecordingEntry[] = []
      splitter.on("recordingFinished", (e) => finished.push(e))
      splitter.startListening(makeSettings({ duplicateAction: "skip" }))

      // A warm recorder is promoted, so the song is only found to exist when it is saved.
      const playing = track({ isPlaying: true, title: "Existing Song" })
      gsmtc.currentTrack = playing
      gsmtc.emit("trackChanged", track({ isPlaying: false }), playing)
      await flush()

      vi.setSystemTime(T0 + 10_000)
      gsmtc.currentTrack = { ...playing, isPlaying: false }
      gsmtc.emit("playStateChanged", false)
      await flush()
      expect(skippedFor(finished, "Existing Song")).toHaveLength(1)

      gsmtc.currentTrack = playing
      gsmtc.emit("playStateChanged", true)
      await flush()
      expect(skippedFor(finished, "Existing Song")).toHaveLength(1)
      expect(finished).toHaveLength(1)
    })

    it("still records the same title and artist when the album is different and so is the file", async () => {
      vi.setSystemTime(12_080_000)
      vi.mocked(resolveOutputPath).mockImplementation(({ outputDir, artist, title, album, format }) =>
        title === "Existing Song" && album === "Album A" ? null : `${outputDir}\\${artist} - ${title}.${format}`
      )
      const gsmtc = new FakeGsmtc(track({ isPlaying: true, title: "Existing Song", album: "Album A" }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      const finished: RecordingEntry[] = []
      const started: GsmtcTrack[] = []
      splitter.on("recordingFinished", (e) => finished.push(e))
      splitter.on("recordingStarted", (t) => started.push(t))
      splitter.startListening(makeSettings({ duplicateAction: "skip" }))
      expect(skippedFor(finished, "Existing Song")).toHaveLength(1)

      gsmtc.emit("trackChanged", gsmtc.currentTrack, track({ isPlaying: true, title: "Existing Song", album: "Album B" }))
      await flush()

      expect(started.map((t) => t.album)).toEqual(["Album B"])
      expect(skippedFor(finished, "Existing Song")).toHaveLength(1)
    })

    it("does not report a song twice when its album arrives while the duplicate's stop is still finishing", async () => {
      const T0 = 12_090_000
      vi.setSystemTime(T0)
      FakeRecorder.manualStop = true
      const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: "" }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      const finished: RecordingEntry[] = []
      splitter.on("recordingFinished", (e) => finished.push(e))
      splitter.startListening(makeSettings({ duplicateAction: "skip" }))

      // Capture starts before the title is known; the title then turns out to be a duplicate.
      gsmtc.emit("trackChanged", track({ isPlaying: false }), track({ title: "", artist: "", isPlaying: true }))
      await flush()
      vi.setSystemTime(T0 + 3_000)
      vi.mocked(resolveOutputPath).mockImplementation(() => null)
      const real = track({ title: "Dup Song", artist: "Dup Artist", album: "", isPlaying: true })
      gsmtc.emit("trackMetadataUpdated", real)
      await flush()

      // The fast stop has not finished (the recorder is still running) when the album arrives.
      gsmtc.emit("trackChanged", real, track({ title: "Dup Song", artist: "Dup Artist", album: "Late Album", isPlaying: true }))
      await flush()
      FakeRecorder.releaseNextStop()
      await flush()

      // The song ends and the next one starts: had the repeat been taken for a new song, it would
      // have been recorded and reported as a duplicate a second time here.
      vi.setSystemTime(T0 + 30_000)
      gsmtc.emit("trackChanged", real, track({ title: "Next Song", artist: "Other", isPlaying: true }))
      await flush()
      FakeRecorder.releaseNextStop()
      await flush()

      expect(skippedFor(finished, "Dup Song")).toHaveLength(1)
      expect(finished).toHaveLength(1)
      expect(finished[0].error).toMatch(/already exists/i)
    })

    it.each([
      ["an Error with no message", new Error("")],
      ["undefined", undefined],
      ["a blank string", "   "]
    ])("gives the error row a reason when the recorder fails with %s", async (_label, reason) => {
      vi.setSystemTime(12_110_000)
      const gsmtc = new FakeGsmtc(track({ isPlaying: true, title: "Song A" }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      const finished: RecordingEntry[] = []
      splitter.on("recordingFinished", (e) => finished.push(e))
      splitter.on("error", () => {})
      splitter.startListening(makeSettings())
      ;(FakeRecorder.instances[0] as unknown as { stop: () => Promise<string> }).stop = () => Promise.reject(reason)

      await splitter.stopListening()
      await flush()

      expect(finished).toHaveLength(1)
      expect(finished[0]).toMatchObject({ title: "Song A", status: "error", error: "Unknown error" })
    })

    it("never gives two rows the same id, even when they are created in the same millisecond", async () => {
      vi.setSystemTime(12_200_000)
      vi.mocked(resolveOutputPath).mockImplementation(() => null)
      const gsmtc = new FakeGsmtc(track({ isPlaying: true, title: "Dup One", artist: "A" }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      const finished: RecordingEntry[] = []
      splitter.on("recordingFinished", (e) => finished.push(e))
      splitter.startListening(makeSettings({ duplicateAction: "skip" }))
      // No time passes: the clock is frozen, as it is for events that land in one millisecond.
      gsmtc.emit("trackChanged", gsmtc.currentTrack, track({ isPlaying: true, title: "Dup Two", artist: "B" }))
      await flush()
      gsmtc.emit("trackChanged", gsmtc.currentTrack, track({ isPlaying: true, title: "Dup Three", artist: "C" }))
      await flush()

      expect(finished.length).toBeGreaterThanOrEqual(2)
      expect(finished.every((r) => r.status === "skipped")).toBe(true)
      expect(new Set(finished.map((r) => r.id)).size).toBe(finished.length)
    })

    it.each([
      ["an Error with no message", new Error("")],
      ["undefined", undefined],
      ["a blank string", "   "]
    ])("gives a song that was being saved at a track change a reason when its stop fails with %s", async (_label, reason) => {
      vi.setSystemTime(12_400_000)
      const gsmtc = new FakeGsmtc(track({ isPlaying: true, title: "Song A" }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      const finished: RecordingEntry[] = []
      splitter.on("recordingFinished", (e) => finished.push(e))
      splitter.on("error", () => {})
      splitter.startListening(makeSettings())
      ;(FakeRecorder.instances[0] as unknown as { stop: () => Promise<string> }).stop = () => Promise.reject(reason)

      // The next song starts: Song A is stopped and saved in the background, and that stop fails.
      vi.setSystemTime(12_420_000)
      gsmtc.emit("trackChanged", gsmtc.currentTrack, track({ isPlaying: true, title: "Song B", artist: "Other" }))
      await flush()

      expect(finished.filter((r) => r.title === "Song A")).toHaveLength(1)
      expect(finished.find((r) => r.title === "Song A")).toMatchObject({ status: "error", error: "Unknown error" })
    })

    describe("checking whether a skipped song still exists", () => {
      const isStillDuplicate = (splitter: TrackSplitter, t: GsmtcTrack): boolean =>
        (splitter as unknown as { _isStillDuplicate(t: GsmtcTrack): boolean })._isStillDuplicate(t)

      it.each(["overwrite", "increment"] as const)(
        "does not look the file up when duplicates are set to %s (a lookup can delete it)",
        (duplicateAction) => {
          vi.setSystemTime(12_500_000)
          const gsmtc = new FakeGsmtc(track({ isPlaying: true, title: "Existing Song" }))
          const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
          splitter.startListening(makeSettings({ duplicateAction }))
          vi.mocked(resolveOutputPath).mockClear()

          expect(isStillDuplicate(splitter, track({ title: "Existing Song" }))).toBe(false)
          expect(resolveOutputPath).not.toHaveBeenCalled()
        }
      )

      it("still says a song exists when duplicates are skipped and its file is there", () => {
        vi.setSystemTime(12_510_000)
        vi.mocked(resolveOutputPath).mockImplementation(() => null)
        const gsmtc = new FakeGsmtc(track({ isPlaying: true, title: "Existing Song" }))
        const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
        splitter.startListening(makeSettings({ duplicateAction: "skip" }))

        expect(isStillDuplicate(splitter, track({ title: "Existing Song" }))).toBe(true)
      })

      it("says a song is not there when duplicates are skipped and no file exists", () => {
        vi.setSystemTime(12_515_000)
        // The default mock returns a free path: nothing by that name is on disk.
        const gsmtc = new FakeGsmtc(track({ isPlaying: true, title: "Existing Song" }))
        const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
        splitter.startListening(makeSettings({ duplicateAction: "skip" }))

        expect(isStillDuplicate(splitter, track({ title: "Existing Song" }))).toBe(false)
      })

      it("treats a folder that cannot be checked as not a duplicate instead of throwing", () => {
        vi.setSystemTime(12_520_000)
        const gsmtc = new FakeGsmtc(track({ isPlaying: true, title: "Existing Song" }))
        const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
        splitter.startListening(makeSettings({ duplicateAction: "skip" }))
        vi.mocked(resolveOutputPath).mockImplementationOnce(() => {
          throw new Error("EACCES: output drive is not available")
        })

        expect(isStillDuplicate(splitter, track({ title: "Existing Song" }))).toBe(false)
      })

      it("keeps handling track changes when the output folder cannot be checked after a skip", async () => {
        const T0 = 12_530_000
        vi.setSystemTime(T0)
        vi.mocked(resolveOutputPath).mockImplementation(({ outputDir, artist, title, format }) =>
          title === "Existing Song" ? null : `${outputDir}\\${artist} - ${title}.${format}`
        )
        const gsmtc = new FakeGsmtc(track({ isPlaying: true, title: "Existing Song", album: "" }))
        const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
        const started: GsmtcTrack[] = []
        splitter.on("recordingStarted", (t) => started.push(t))
        splitter.startListening(makeSettings({ duplicateAction: "skip" }))

        // The song's album arrives late and the check for its file fails (the drive went away).
        vi.mocked(resolveOutputPath).mockImplementationOnce(() => {
          throw new Error("EACCES: output drive is not available")
        })
        vi.setSystemTime(T0 + 2_000)
        expect(() =>
          gsmtc.emit("trackChanged", gsmtc.currentTrack, track({ isPlaying: true, title: "Existing Song", album: "Late Album" }))
        ).not.toThrow()
        await flush()

        // The splitter is still alive: the next song is picked up and recorded.
        vi.setSystemTime(T0 + 20_000)
        gsmtc.emit("trackChanged", gsmtc.currentTrack, track({ isPlaying: true, title: "Next Song", artist: "Other" }))
        await flush()
        expect(started.map((t) => t.title)).toContain("Next Song")
      })
    })

    it("looks for a skipped song's file in the folder of the day it was skipped, not today's", async () => {
      const DAY = 86_400_000
      // One minute before midnight, with a date folder: the file is in day 0's folder only.
      vi.setSystemTime(DAY - 60_000)
      vi.mocked(resolveOutputPath).mockImplementation(({ outputDir, artist, title, format, recordedAt }) =>
        title === "Existing Song" && Math.floor((recordedAt ?? 0) / DAY) === 0
          ? null
          : `${outputDir}\\${artist} - ${title}.${format}`
      )
      const gsmtc = new FakeGsmtc(track({ isPlaying: true, title: "Existing Song", album: "" }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      const started: GsmtcTrack[] = []
      const finished: RecordingEntry[] = []
      splitter.on("recordingStarted", (t) => started.push(t))
      splitter.on("recordingFinished", (e) => finished.push(e))
      splitter.startListening(makeSettings({ duplicateAction: "skip", folderTemplate: "{date}" }))
      expect(skippedFor(finished, "Existing Song")).toHaveLength(1)

      // The song plays on past midnight and its album arrives: still the same, already skipped song.
      vi.setSystemTime(DAY + 60_000)
      gsmtc.emit("trackChanged", gsmtc.currentTrack, track({ isPlaying: true, title: "Existing Song", album: "Late Album" }))
      await flush()

      expect(started).toHaveLength(0)
      expect(finished).toHaveLength(1)
    })

    it("tells the user when the output folder cannot be reached as a recording starts", () => {
      vi.setSystemTime(12_540_000)
      vi.mocked(resolveOutputPath).mockImplementation(() => {
        throw new Error("EACCES: output drive is not available")
      })
      const gsmtc = new FakeGsmtc(track({ isPlaying: true, title: "Song A" }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      const finished: RecordingEntry[] = []
      splitter.on("recordingFinished", (e) => finished.push(e))
      splitter.on("error", () => {})

      expect(() => splitter.startListening(makeSettings())).not.toThrow()

      expect(finished).toHaveLength(1)
      expect(finished[0]).toMatchObject({ title: "Song A", status: "error", filePath: "" })
      expect(finished[0].error).toContain("EACCES")
      // Listening still started, so the next song is not lost too.
      expect(gsmtc.listenerCount("trackChanged")).toBe(1)
    })

    it("reports a song again when the same title and artist comes back under a different album", async () => {
      const T0 = 12_550_000
      vi.setSystemTime(T0)
      // Both albums resolve to the same file (a flat folder), and that file exists.
      vi.mocked(resolveOutputPath).mockImplementation(({ outputDir, artist, title, format }) =>
        title === "Existing Song" ? null : `${outputDir}\\${artist} - ${title}.${format}`
      )
      const gsmtc = new FakeGsmtc(track({ isPlaying: true, title: "Existing Song", album: "Album A" }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      const finished: RecordingEntry[] = []
      splitter.on("recordingFinished", (e) => finished.push(e))
      splitter.startListening(makeSettings({ duplicateAction: "skip" }))
      expect(skippedFor(finished, "Existing Song")).toHaveLength(1)

      // A different release of the song starts: a new track, not the same one with its album filled in.
      vi.setSystemTime(T0 + 10_000)
      gsmtc.emit("trackChanged", gsmtc.currentTrack, track({ isPlaying: true, title: "Existing Song", album: "Album B" }))
      await flush()
      vi.setSystemTime(T0 + 30_000)
      gsmtc.emit("trackChanged", gsmtc.currentTrack, track({ isPlaying: true, title: "Next Song", artist: "Other" }))
      await flush()

      expect(skippedFor(finished, "Existing Song")).toHaveLength(2)
    })
  })

})


// ─── Recording started in the middle of a song ────────────────────────────────
//
// Each test models what the real helper does wrong or late: the stored position of the current
// song is stale (it still says 0:00 while the song is 90 s in), and only a fresh snapshot() knows.
describe('TrackSplitter: recording started mid-song', () => {
  const T0 = 5_000_000
  const SONG = { title: 'Long Song', artist: 'Band', album: 'Album' }

  /** A playing song whose *stored* position is stale (0) while snapshot() says `positionMs`. */
  function setup(opts: {
    positionMs: number
    canSeek?: boolean
    midSongStart?: TrackSplitterSettings['midSongStart']
    settings?: Partial<TrackSplitterSettings>
  }) {
    vi.setSystemTime(T0)
    const gsmtc = new FakeGsmtc(track({ ...SONG, positionMs: 0 }))
    gsmtc.snapshot.mockResolvedValue(
      track({ ...SONG, positionMs: opts.positionMs, durationMs: 240_000, canSeek: opts.canSeek ?? true })
    )
    gsmtc.estimatePositionMs.mockReturnValue(opts.positionMs)
    const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
    const phases: RecorderPhase[] = []
    const started: GsmtcTrack[] = []
    const finished: RecordingEntry[] = []
    const ended = vi.fn()
    splitter.on('phaseChanged', (p) => phases.push(p))
    splitter.on('recordingStarted', (t) => started.push(t))
    splitter.on('recordingFinished', (e) => finished.push(e))
    splitter.on('sessionEnded', ended)
    const begin = (): Promise<void> =>
      splitter.beginRecording(makeSettings({ midSongStart: opts.midSongStart ?? 'ask', ...opts.settings }))
    return { gsmtc, splitter, phases, started, finished, ended, begin }
  }

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.useFakeTimers()
    FakeRecorder.instances.length = 0
    encodeMock.mockClear()
    FakeRecorder.manualStop = false
    vi.mocked(resolveOutputPath).mockReset()
    vi.mocked(resolveOutputPath).mockImplementation(
      ({ outputDir, artist, title, format }) => `${outputDir}\\${artist} - ${title}.${format}`
    )
    vi.mocked(buildEncodeTags).mockClear()
    vi.mocked(unlinkSync).mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.mocked(console.log).mockRestore()
  })

  it('does not ask, and starts at once, in the first seconds of a song', async () => {
    const { gsmtc, splitter, started, begin } = setup({ positionMs: 3_000 })
    await begin()
    expect(splitter.phase.phase).toBe('normal')
    expect(started).toHaveLength(1)
    expect(gsmtc.seekToStart).not.toHaveBeenCalled()
  })

  it('uses a fresh reading, not the stale stored position, to decide a song is mid-song', async () => {
    // The stored position says 0:00, which alone would mean "just started" and silently clip the file.
    const { gsmtc, splitter, started, begin } = setup({ positionMs: 90_000 })
    expect(gsmtc.currentTrack.positionMs).toBe(0)
    await begin()
    expect(splitter.phase).toMatchObject({ phase: 'choosing', prompt: { positionMs: 90_000, canRestart: true } })
    expect(started).toHaveLength(0)
    // Armed and listening, but nothing is saving this song yet: only the warm recorder is capturing.
    expect(FakeRecorder.instances.filter((r) => r.isRunning)).toHaveLength(1)
    expect(splitter.isStopPending).toBe(false)
  })

  it('falls back to the estimate when the helper does not answer, and still asks', async () => {
    const { gsmtc, splitter, begin } = setup({ positionMs: 90_000 })
    gsmtc.snapshot.mockResolvedValue(null)
    await begin()
    expect(splitter.phase).toMatchObject({ phase: 'choosing', prompt: { positionMs: 90_000, canRestart: false } })
  })

  it('records as before when there is no reading at all (unknown position)', async () => {
    const { gsmtc, splitter, started, begin } = setup({ positionMs: 0 })
    gsmtc.snapshot.mockResolvedValue(null)
    gsmtc.estimatePositionMs.mockReturnValue(null)
    await begin()
    expect(splitter.phase.phase).toBe('normal')
    expect(started).toHaveLength(1)
  })

  it('"record from here" keeps the audio from the REC press and marks the song as started late', async () => {
    const { gsmtc, splitter, started, finished, begin } = setup({ positionMs: 90_000 })
    await begin()
    await vi.advanceTimersByTimeAsync(1_000)
    gsmtc.estimatePositionMs.mockReturnValue(91_000)
    expect(splitter.resolveMidSong('here')).toBe('ok')
    expect(splitter.phase.phase).toBe('normal')
    expect(started).toHaveLength(1)
    // The warm recorder that has been capturing since the press became the recording: [0] is the
    // idle recorder that was never started, [1] the promoted warm one, [2] the new warm one.
    expect(FakeRecorder.instances).toHaveLength(3)
    expect(FakeRecorder.instances[0].startCalls).toHaveLength(0)
    expect(FakeRecorder.instances[1].startCalls).toHaveLength(1)
    expect(FakeRecorder.instances[1].isRunning).toBe(true)

    await splitter.stopListening()
    await flush()
    expect(finished).toHaveLength(1)
    expect(finished[0]).toMatchObject({ status: 'ok', startedLateSec: 90 })
  })

  it('does not mark a song that began from its start', async () => {
    const { splitter, finished, begin } = setup({ positionMs: 3_000 })
    await begin()
    await splitter.stopListening()
    await flush()
    expect(finished[0].startedLateSec).toBeUndefined()
  })

  it('"here" as the setting starts without asking, and marks it', async () => {
    const { splitter, started, finished, begin } = setup({ positionMs: 90_000, midSongStart: 'here' })
    await begin()
    expect(splitter.phase.phase).toBe('normal')
    expect(started).toHaveLength(1)
    await splitter.stopListening()
    await flush()
    expect(finished[0].startedLateSec).toBe(90)
  })

  it('an unknown setting value is treated as ask', async () => {
    const { splitter, begin } = setup({
      positionMs: 90_000,
      midSongStart: 'sometimes' as unknown as TrackSplitterSettings['midSongStart']
    })
    await begin()
    expect(splitter.phase.phase).toBe('choosing')
  })

  describe('wait for the next song', () => {
    it('does not save this song, even when it is paused and resumed or learns its album', async () => {
      const { gsmtc, splitter, started, phases, begin } = setup({ positionMs: 90_000 })
      // The source had not reported the album yet when recording was pressed.
      gsmtc.currentTrack = track({ ...SONG, album: '', positionMs: 0 })
      await begin()
      expect(splitter.resolveMidSong('wait')).toBe('ok')
      expect(splitter.phase.phase).toBe('waiting')

      // Paused, then resumed: the same song from the middle must not be recorded.
      gsmtc.emit('playStateChanged', false)
      await flush()
      gsmtc.emit('playStateChanged', true)
      await flush()
      // The album arrives late: same song, far in.
      gsmtc.emit('trackChanged', gsmtc.currentTrack, track({ ...SONG, album: 'Deluxe', positionMs: 95_000 }))
      await flush()
      expect(started).toHaveLength(0)
      expect(splitter.phase.phase).toBe('waiting')
      expect(phases.map((p) => p.phase)).toEqual(['choosing', 'normal', 'waiting'])
    })

    it('records the next song in full and leaves the waiting state', async () => {
      const { gsmtc, splitter, started, begin } = setup({ positionMs: 90_000 })
      await begin()
      splitter.resolveMidSong('wait')
      gsmtc.emit('trackChanged', gsmtc.currentTrack, track({ title: 'Next', artist: 'Band', positionMs: 400 }))
      await flush()
      expect(splitter.phase.phase).toBe('normal')
      expect(started.map((t) => t.title)).toEqual(['Next'])
    })

    it('the song starting over (a repeat) ends the wait and is recorded', async () => {
      const { gsmtc, splitter, started, begin } = setup({ positionMs: 90_000 })
      await begin()
      splitter.resolveMidSong('wait')
      gsmtc.emit('trackChanged', gsmtc.currentTrack, track({ ...SONG, positionMs: 300 }))
      await flush()
      expect(splitter.phase.phase).toBe('normal')
      expect(started).toHaveLength(1)
    })

    it('the stop button ends the session while waiting', async () => {
      const { splitter, begin } = setup({ positionMs: 90_000, midSongStart: 'wait' })
      await begin()
      expect(splitter.phase.phase).toBe('waiting')
      await expect(splitter.stopAfterTrack()).resolves.toBe('stopped')
      expect(splitter.phase.phase).toBe('normal')
    })
  })

  describe('restart this song', () => {
    it('jumps the player back, checks it, and records the whole song from the warm recorder', async () => {
      const { gsmtc, splitter, started, finished, begin } = setup({ positionMs: 90_000 })
      await begin()
      await vi.advanceTimersByTimeAsync(5_000) // the user thinks it over; the warm recorder keeps capturing
      // The player went back: 0.4 s into the song, read right now.
      gsmtc.snapshot.mockResolvedValue(track({ ...SONG, positionMs: 400, canSeek: true }))
      expect(splitter.resolveMidSong('restart')).toBe('ok')
      await flush()

      expect(gsmtc.seekToStart).toHaveBeenCalledTimes(1)
      expect(gsmtc.seekToStart.mock.calls[0]).toEqual([expect.objectContaining({ title: SONG.title })])
      expect(gsmtc.expectRestart).toHaveBeenCalled()
      expect(gsmtc.clearExpectedRestart).toHaveBeenCalled()
      expect(splitter.phase.phase).toBe('normal')
      expect(started).toHaveLength(1)

      await splitter.stopListening()
      await flush()
      // Audio from before the jump is thrown away: 5 s of the warm file, less the 0.4 s of song already
      // played, plus the 0.25 s the sound follows by, less the recorder's 0.34 s start delay.
      const trimSec = encodeMock.mock.calls[0][0].startSec as number
      expect(trimSec).toBeCloseTo(5 - 0.4 + 0.25 - 0.34, 1)
      expect(finished[0].startedLateSec).toBeUndefined()
    })

    it('does not trust "accepted": a player that ignores the jump leaves the song unsaved and says so', async () => {
      const { gsmtc, splitter, started, begin } = setup({ positionMs: 90_000 })
      await begin()
      // seekToStart answers ok, but every reading says the song is still deep in.
      gsmtc.snapshot.mockResolvedValue(track({ ...SONG, positionMs: 95_000, canSeek: true }))
      splitter.resolveMidSong('restart')
      await vi.advanceTimersByTimeAsync(3_000)

      expect(started).toHaveLength(0)
      expect(splitter.phase).toMatchObject({ phase: 'waiting', note: expect.stringContaining("didn't go back") })
      expect(gsmtc.clearExpectedRestart).toHaveBeenCalled()
      // Bounded: one reading per 250 ms at most inside the 2 s window, never an open-ended loop.
      expect(gsmtc.snapshot.mock.calls.length).toBeLessThanOrEqual(12)
      // ...and the song stays unsaved when it carries on playing.
      gsmtc.emit('playStateChanged', true)
      await flush()
      expect(started).toHaveLength(0)
    })

    it('a definite refusal falls back to waiting at once, without polling', async () => {
      const { gsmtc, splitter, started, begin } = setup({ positionMs: 90_000 })
      await begin()
      gsmtc.snapshot.mockClear()
      gsmtc.seekToStart.mockResolvedValue({ ok: false, reason: 'not-seekable', track: null })
      splitter.resolveMidSong('restart')
      await flush()
      expect(splitter.phase).toMatchObject({ phase: 'waiting', note: expect.stringContaining("can't restart") })
      expect(gsmtc.snapshot).not.toHaveBeenCalled()
      expect(started).toHaveLength(0)
    })

    it('a lost reply (timeout) is not a failure: the position decides', async () => {
      const { gsmtc, splitter, started, begin } = setup({ positionMs: 90_000 })
      await begin()
      gsmtc.seekToStart.mockResolvedValue({ ok: false, reason: 'timeout', track: null })
      gsmtc.snapshot.mockResolvedValue(track({ ...SONG, positionMs: 300, canSeek: true }))
      splitter.resolveMidSong('restart')
      await flush()
      expect(started).toHaveLength(1)
    })

    it('a player that briefly reports "paused" while it jumps is not a pause', async () => {
      const { gsmtc, splitter, started, ended, begin } = setup({ positionMs: 90_000 })
      await begin()
      gsmtc.snapshot.mockResolvedValue(track({ ...SONG, positionMs: 200, canSeek: true }))
      splitter.resolveMidSong('restart')
      gsmtc.emit('playStateChanged', false)
      await flush()
      expect(ended).not.toHaveBeenCalled()
      expect(started).toHaveLength(1)
    })

    it('music that stays paused ends the session, like "stop after this song"', async () => {
      const { gsmtc, splitter, started, ended, begin } = setup({ positionMs: 90_000 })
      await begin()
      gsmtc.snapshot.mockResolvedValue(track({ ...SONG, positionMs: 90_000, isPlaying: false, canSeek: true }))
      splitter.resolveMidSong('restart')
      gsmtc.emit('playStateChanged', false)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(ended).toHaveBeenCalledTimes(1)
      expect(splitter.phase.phase).toBe('normal')
      expect(started).toHaveLength(0)
    })

    it('a song change during the restart wins: the new song is recorded and the old flow does nothing', async () => {
      const { gsmtc, splitter, started, begin } = setup({ positionMs: 90_000 })
      await begin()
      let release!: (r: { ok: boolean; reason: string | null; track: GsmtcTrack | null }) => void
      gsmtc.seekToStart.mockImplementationOnce(() => new Promise((res) => { release = res }))
      splitter.resolveMidSong('restart')
      expect(splitter.phase.phase).toBe('restarting')

      gsmtc.emit('trackChanged', gsmtc.currentTrack, track({ title: 'Other', artist: 'Band', positionMs: 200 }))
      await flush()
      expect(started.map((t) => t.title)).toEqual(['Other'])

      gsmtc.snapshot.mockClear()
      release({ ok: true, reason: null, track: null })
      await vi.advanceTimersByTimeAsync(3_000)
      expect(started.map((t) => t.title)).toEqual(['Other']) // not a second recording
      // The old flow's check of "is the song back at the start" (snapshot(500)) must not run. The
      // recording of "Other" reads its own song length with snapshot(1000), which is a different call.
      expect(gsmtc.snapshot).not.toHaveBeenCalledWith(500)
      expect(gsmtc.clearExpectedRestart).toHaveBeenCalled()
    })

    it('stopping during the restart cancels it', async () => {
      const { gsmtc, splitter, started, begin } = setup({ positionMs: 90_000 })
      await begin()
      let release!: (r: { ok: boolean; reason: string | null; track: GsmtcTrack | null }) => void
      gsmtc.seekToStart.mockImplementationOnce(() => new Promise((res) => { release = res }))
      splitter.resolveMidSong('restart')
      await splitter.stopListening()
      release({ ok: true, reason: null, track: null })
      await vi.advanceTimersByTimeAsync(3_000)
      expect(started).toHaveLength(0)
      expect(splitter.phase.phase).toBe('normal')
    })

    it('the setting "restart" on a player that cannot seek waits, with a note, and never touches the player', async () => {
      const { gsmtc, splitter, begin } = setup({ positionMs: 90_000, midSongStart: 'restart', canSeek: false })
      await begin()
      expect(gsmtc.seekToStart).not.toHaveBeenCalled()
      expect(splitter.phase).toMatchObject({ phase: 'waiting', note: expect.stringContaining("can't restart") })
    })

    it('the setting "restart" restarts without asking', async () => {
      const { gsmtc, splitter, started, begin } = setup({ positionMs: 90_000, midSongStart: 'restart' })
      gsmtc.seekToStart.mockImplementation(async () => {
        gsmtc.snapshot.mockResolvedValue(track({ ...SONG, positionMs: 150, canSeek: true }))
        return { ok: true, reason: null, track: null }
      })
      await begin()
      await flush()
      expect(splitter.phase.phase).toBe('normal')
      expect(started).toHaveLength(1)
    })
  })

  describe('what the user is told, and what is believed, when the helper cannot say', () => {
    it('does not call a helper that is down a player that cannot restart', async () => {
      const { gsmtc, splitter, begin } = setup({ positionMs: 90_000 })
      await begin()
      gsmtc.seekToStart.mockResolvedValue({ ok: false, reason: 'helper-unavailable', track: null })
      splitter.resolveMidSong('restart')
      await flush()
      expect(splitter.phase.phase).toBe('waiting')
      expect(splitter.phase.note).toContain("couldn't restart this song")
      expect(splitter.phase.note).not.toContain("can't restart songs")
    })

    it('says it could not check, not "cannot restart", when the reading never came', async () => {
      const { gsmtc, splitter, begin } = setup({ positionMs: 90_000, midSongStart: 'restart' })
      gsmtc.snapshot.mockResolvedValue(null)
      await begin()
      expect(gsmtc.seekToStart).not.toHaveBeenCalled()
      expect(splitter.phase).toMatchObject({ phase: 'waiting', note: expect.stringContaining("couldn't check") })
    })

    it('ignores a reading with no title: it may be of anything, so its position is not used', async () => {
      const { gsmtc, splitter, started, begin } = setup({ positionMs: 0 })
      gsmtc.estimatePositionMs.mockReturnValue(null)
      gsmtc.snapshot.mockResolvedValue(track({ title: '', artist: '', album: '', positionMs: 200_000, canSeek: true }))
      await begin()
      expect(splitter.phase.phase).toBe('normal')
      expect(started).toHaveLength(1)
    })

    it('"record from here" counts the time spent in the prompt when the helper has gone away', async () => {
      const { gsmtc, splitter, finished, begin } = setup({ positionMs: 90_000 })
      await begin()
      gsmtc.estimatePositionMs.mockReturnValue(null) // the helper died while the prompt was open
      await vi.advanceTimersByTimeAsync(20_000)
      expect(splitter.resolveMidSong('here')).toBe('ok')
      await splitter.stopListening()
      await flush()
      // The warm recorder has captured the 20 s in the prompt, so what is missing is the 90 s before
      // the press. Without the elapsed time it would have said 70 s.
      expect(finished[0].startedLateSec).toBe(90)
    })

    it('a cancelled restart cannot end the window of the restart that followed it', async () => {
      const { gsmtc, splitter, begin } = setup({ positionMs: 90_000 })
      gsmtc.expectRestart.mockReturnValueOnce(1).mockReturnValueOnce(2)
      await begin()
      let release!: (r: { ok: boolean; reason: string | null; track: GsmtcTrack | null }) => void
      gsmtc.seekToStart.mockImplementationOnce(() => new Promise((res) => { release = res }))
      splitter.resolveMidSong('restart')
      await splitter.stopListening()
      release({ ok: true, reason: null, track: null })
      await flush()
      // The finishing flow clears only the window it opened.
      expect(gsmtc.clearExpectedRestart).toHaveBeenCalledWith(1)
    })
  })

  describe('restart: timing and unexpected errors', () => {
    it('a slow answer to the jump does not use up the time for checking that it happened', async () => {
      const { gsmtc, splitter, started, begin } = setup({ positionMs: 90_000 })
      await begin()
      // The helper takes 2.5 s to answer. The first reading after that still shows the old position;
      // the player is back at the start by the second.
      gsmtc.seekToStart.mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 2_500))
        return { ok: true, reason: null, track: null }
      })
      gsmtc.snapshot
        .mockResolvedValueOnce(track({ ...SONG, positionMs: 95_000, canSeek: true }))
        .mockResolvedValue(track({ ...SONG, positionMs: 300, canSeek: true }))
      splitter.resolveMidSong('restart')
      await vi.advanceTimersByTimeAsync(3_500)
      expect(splitter.phase.phase).toBe('normal')
      expect(started).toHaveLength(1)
    })

    it('does not stay on "restarting" when something unexpected throws', async () => {
      const { gsmtc, splitter, started, begin } = setup({ positionMs: 90_000 })
      await begin()
      gsmtc.seekToStart.mockRejectedValue(new Error('boom'))
      splitter.resolveMidSong('restart')
      await flush()
      expect(splitter.phase).toMatchObject({ phase: 'waiting', note: expect.stringContaining("couldn't restart") })
      expect(started).toHaveLength(0)
      expect(gsmtc.clearExpectedRestart).toHaveBeenCalled()
    })
  })

  describe('stopping while a choice is open', () => {
    it('the stop button ends the session at once, with nothing to wait for', async () => {
      const { splitter, started, begin } = setup({ positionMs: 90_000 })
      await begin()
      expect(await splitter.stopAfterTrack()).toBe('stopped')
      expect(splitter.phase.phase).toBe('normal')
      expect(started).toHaveLength(0)
      expect(splitter.resolveMidSong('here')).toBe('stale')
    })
  })

  describe('the prompt', () => {
    it('is closed by a different song, which is recorded normally; a late answer then does nothing', async () => {
      const { gsmtc, splitter, started, begin } = setup({ positionMs: 90_000 })
      await begin()
      gsmtc.emit('trackChanged', gsmtc.currentTrack, track({ title: 'Other', artist: 'Band', positionMs: 150 }))
      await flush()
      expect(splitter.phase.phase).toBe('normal')
      expect(started.map((t) => t.title)).toEqual(['Other'])
      expect(splitter.resolveMidSong('here')).toBe('stale')
      expect(started).toHaveLength(1)
    })

    it('the same song with a late album does not close it', async () => {
      const { gsmtc, splitter, begin } = setup({ positionMs: 90_000 })
      gsmtc.currentTrack = track({ ...SONG, album: '', positionMs: 0 })
      await begin()
      gsmtc.emit('trackChanged', gsmtc.currentTrack, track({ ...SONG, album: 'Deluxe', positionMs: 91_000 }))
      await flush()
      expect(splitter.phase.phase).toBe('choosing')
    })

    it('ends the session when the music pauses while it is open', async () => {
      const { gsmtc, splitter, ended, begin } = setup({ positionMs: 90_000 })
      await begin()
      gsmtc.emit('playStateChanged', false)
      await flush()
      expect(ended).toHaveBeenCalledTimes(1)
      expect(splitter.phase.phase).toBe('normal')
    })

    it('ignores answers when there is no prompt, answers twice, or garbage', async () => {
      const { splitter, started, begin } = setup({ positionMs: 90_000 })
      expect(splitter.resolveMidSong('here')).toBe('stale') // not even listening
      await begin()
      expect(splitter.resolveMidSong('later' as never)).toBe('stale')
      expect(splitter.phase.phase).toBe('choosing')
      expect(splitter.resolveMidSong('here')).toBe('ok')
      expect(splitter.resolveMidSong('here')).toBe('stale')
      expect(started).toHaveLength(1)
    })

    it('"restart" for a player that cannot seek is treated as waiting, not sent to the player', async () => {
      const { gsmtc, splitter, begin } = setup({ positionMs: 90_000, canSeek: false })
      await begin()
      expect(splitter.phase.prompt?.canRestart).toBe(false)
      expect(splitter.resolveMidSong('restart')).toBe('ok')
      expect(gsmtc.seekToStart).not.toHaveBeenCalled()
      expect(splitter.phase.phase).toBe('waiting')
    })

    it('never opens for a song that would only be reported as "already exists"', async () => {
      vi.mocked(resolveOutputPath).mockReturnValue(null)
      const { gsmtc, splitter, finished, begin } = setup({
        positionMs: 90_000,
        settings: { duplicateAction: 'skip' }
      })
      await begin()
      expect(splitter.phase.phase).toBe('normal')
      expect(gsmtc.seekToStart).not.toHaveBeenCalled()
      expect(finished).toHaveLength(1)
      expect(finished[0]).toMatchObject({ status: 'skipped' })
    })
  })

  describe('races at the start', () => {
    it('a second call while the reading is awaited does not ask twice', async () => {
      const { gsmtc, splitter, phases, begin } = setup({ positionMs: 90_000 })
      let release!: (t: GsmtcTrack | null) => void
      gsmtc.snapshot.mockImplementationOnce(() => new Promise((res) => { release = res }))
      const first = begin()
      const second = begin()
      release(track({ ...SONG, positionMs: 90_000, canSeek: true }))
      await Promise.all([first, second])
      expect(phases.filter((p) => p.phase === 'choosing')).toHaveLength(1)
      expect(gsmtc.snapshot).toHaveBeenCalledTimes(1)
      expect(splitter.phase.phase).toBe('choosing')
    })

    it('stopping while the reading is awaited leaves nothing behind', async () => {
      const { gsmtc, splitter, started, phases, begin } = setup({ positionMs: 90_000 })
      let release!: (t: GsmtcTrack | null) => void
      gsmtc.snapshot.mockImplementationOnce(() => new Promise((res) => { release = res }))
      const pending = begin()
      await splitter.stopListening()
      release(track({ ...SONG, positionMs: 90_000, canSeek: true }))
      await pending
      expect(phases).toHaveLength(0)
      expect(started).toHaveLength(0)
      expect(gsmtc.listenerCount('trackChanged')).toBe(0)
    })

    it('a song change while the reading is awaited is recorded by the normal path, with no prompt', async () => {
      const { gsmtc, splitter, started, begin } = setup({ positionMs: 90_000 })
      let release!: (t: GsmtcTrack | null) => void
      gsmtc.snapshot.mockImplementationOnce(() => new Promise((res) => { release = res }))
      const pending = begin()
      gsmtc.emit('trackChanged', gsmtc.currentTrack, track({ title: 'Other', artist: 'Band', positionMs: 100 }))
      await flush()
      gsmtc.currentTrack = track({ title: 'Other', artist: 'Band', positionMs: 100 })
      release(track({ title: 'Other', artist: 'Band', positionMs: 150, canSeek: true }))
      await pending
      expect(splitter.phase.phase).toBe('normal')
      expect(started.map((t) => t.title)).toEqual(['Other'])
    })

    it('nothing playing yet: arms and waits, as before', async () => {
      const { gsmtc, splitter, started, begin } = setup({ positionMs: 90_000 })
      gsmtc.currentTrack = track({ ...SONG, isPlaying: false })
      await begin()
      expect(gsmtc.snapshot).not.toHaveBeenCalled()
      expect(started).toHaveLength(0)
      expect(splitter.phase.phase).toBe('normal')
      expect(gsmtc.listenerCount('trackChanged')).toBe(1)
    })
  })
})


// ─── Was the whole song recorded ──────────────────────────────────────────────
//
// Song A is detected 2 s after the warm recorder started, with the player 50 ms in, so the trim is
// 2 - 0.05 - 0.1 = 1.85 s and the recorded length is (end - T0) / 1000 - 1.85. A 240 s song that
// is cut at T0 + 62 s therefore has 60.15 s recorded and 179.85 s missing.
describe('TrackSplitter: was the whole song recorded', () => {
  const T0 = 9_000_000
  const SONG_A = { artist: 'Artist A', title: 'Song A' }

  function setup(opts: { durationMs?: number | null } = {}) {
    vi.setSystemTime(T0)
    const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
    gsmtc.snapshot.mockResolvedValue(
      opts.durationMs === null ? null : track({ ...SONG_A, durationMs: opts.durationMs ?? 240_000 })
    )
    const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
    const finished: RecordingEntry[] = []
    splitter.on('recordingFinished', (e) => finished.push(e))
    splitter.startListening(makeSettings())
    const songA = track({ ...SONG_A, positionMs: 50 })
    const songB = track({ artist: 'Artist B', title: 'Song B', positionMs: 0 })
    /** Song A starts, and three seconds pass: the length is read then. */
    const startA = async (): Promise<void> => {
      vi.setSystemTime(T0 + 2_000)
      gsmtc.currentTrack = songA
      gsmtc.emit('trackChanged', track({ isPlaying: false }), songA)
      await flush()
      await vi.advanceTimersByTimeAsync(3_000)
    }
    const changeToB = async (at: number): Promise<void> => {
      vi.setSystemTime(at)
      gsmtc.currentTrack = songB
      gsmtc.emit('trackChanged', songA, songB)
      await flush()
    }
    return { gsmtc, splitter, finished, songA, songB, startA, changeToB }
  }

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.useFakeTimers()
    FakeRecorder.instances.length = 0
    encodeMock.mockClear()
    FakeRecorder.manualStop = false
    vi.mocked(resolveOutputPath).mockReset()
    vi.mocked(resolveOutputPath).mockImplementation(
      ({ outputDir, artist, title, format }) => `${outputDir}\\${artist} - ${title}.${format}`
    )
    vi.mocked(buildEncodeTags).mockClear()
    vi.mocked(unlinkSync).mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.mocked(console.log).mockRestore()
  })

  it('says a song that played to its end is complete, with the length the player gave', async () => {
    const { finished, startA, changeToB } = setup()
    await startA()
    await changeToB(T0 + 241_000)
    expect(finished).toHaveLength(1)
    expect(finished[0]).toMatchObject({ status: 'ok', songDurationSec: 240 })
    expect(finished[0].endedEarlySec).toBeUndefined()
    expect(finished[0].endedBy).toBeUndefined()
  })

  it('says the player skipped early when the next song came before the end', async () => {
    const { finished, startA, changeToB } = setup()
    await startA()
    await changeToB(T0 + 62_000)
    expect(finished[0]).toMatchObject({ status: 'ok', durationSec: 60, songDurationSec: 240, endedEarlySec: 180, endedBy: 'next-song' })
  })

  it('says it was cut off when recording was stopped before the song ended', async () => {
    const { splitter, finished, startA } = setup()
    await startA()
    vi.setSystemTime(T0 + 62_000)
    await splitter.stopListening()
    await flush()
    expect(finished[0]).toMatchObject({ songDurationSec: 240, endedEarlySec: 180, endedBy: 'stopped' })
  })

  it('says nothing about the end when the player gave no length', async () => {
    for (const durationMs of [0, null]) {
      FakeRecorder.instances.length = 0
      vi.mocked(buildEncodeTags).mockClear()
      const { finished, startA, changeToB } = setup({ durationMs })
      await startA()
      await changeToB(T0 + 62_000)
      expect(finished[0].status).toBe('ok')
      expect(finished[0].songDurationSec).toBeUndefined()
      expect(finished[0].endedEarlySec).toBeUndefined()
    }
  })

  it('does not use a length that belongs to another song', async () => {
    const { gsmtc, finished, startA, changeToB } = setup()
    // The player is still reporting the previous song's timeline.
    gsmtc.snapshot.mockResolvedValue(track({ artist: 'Artist B', title: 'Song B', durationMs: 100_000 }))
    await startA()
    await changeToB(T0 + 62_000)
    expect(finished[0].songDurationSec).toBeUndefined()
    expect(finished[0].endedEarlySec).toBeUndefined()
  })

  it('does not use a length from a stale timeline of the same song, which is already near its end', async () => {
    const { gsmtc, finished, startA, changeToB } = setup()
    // Same title, but the position says 95 s in while only 3 s have been recorded: the timeline was
    // not updated for this play, so its length cannot be trusted either.
    gsmtc.snapshot.mockResolvedValue(track({ ...SONG_A, durationMs: 100_000, positionMs: 95_000 }))
    await startA()
    await changeToB(T0 + 62_000)
    expect(finished[0].status).toBe('ok')
    expect(finished[0].songDurationSec).toBeUndefined()
    expect(finished[0].endedEarlySec).toBeUndefined()
  })

  it('still uses the length when the song was already 90 s in at the start and the position matches', async () => {
    const { gsmtc, finished, songB } = setup()
    // The recording starts with the song 90 s in; the 3 s read then sees it about 93 s in.
    const midSong = track({ ...SONG_A, positionMs: 90_000 })
    gsmtc.snapshot.mockResolvedValue(track({ ...SONG_A, durationMs: 240_000, positionMs: 93_000 }))
    vi.setSystemTime(T0 + 2_000)
    gsmtc.currentTrack = midSong
    gsmtc.emit('trackChanged', track({ isPlaying: false }), midSong)
    await flush()
    await vi.advanceTimersByTimeAsync(3_000)
    vi.setSystemTime(T0 + 62_000)
    gsmtc.currentTrack = songB
    gsmtc.emit('trackChanged', midSong, songB)
    await flush()
    expect(finished[0]).toMatchObject({ status: 'ok', songDurationSec: 240 })
  })

  it('does not cut the end off a song when the next one arrives paused part-way in', async () => {
    const { gsmtc, finished, songA, startA } = setup()
    await startA()
    // A paused song's position is where it was left, not time that has passed since the switch.
    const pausedB = track({ artist: 'Artist B', title: 'Song B', isPlaying: false, positionMs: 30_000 })
    vi.setSystemTime(T0 + 62_000)
    gsmtc.currentTrack = pausedB
    gsmtc.emit('trackChanged', songA, pausedB)
    await flush()
    expect(finished[0]).toMatchObject({ title: 'Song A', status: 'ok', durationSec: 60, songDurationSec: 240, endedEarlySec: 180 })
  })

  it('ignores an answer that arrives after the recording it was asked for has ended', async () => {
    const { gsmtc, splitter, finished, startA, changeToB } = setup({ durationMs: null })
    let release!: (t: GsmtcTrack | null) => void
    gsmtc.snapshot.mockImplementationOnce(() => new Promise((res) => { release = res }))
    await startA() // the read for song A is now waiting for the helper
    await changeToB(T0 + 62_000) // song A is saved and song B is being recorded
    release(track({ ...SONG_A, durationMs: 240_000 }))
    await flush()
    vi.setSystemTime(T0 + 70_000)
    await splitter.stopListening()
    await flush()
    expect(finished).toHaveLength(2)
    // Song A was saved before its length was confirmed, and song B must not inherit A's late answer.
    for (const e of finished) {
      expect(e.songDurationSec).toBeUndefined()
      expect(e.endedEarlySec).toBeUndefined()
    }
  })

  it('does not ask for the length once recording has stopped', async () => {
    const { gsmtc, splitter, songA } = setup()
    vi.setSystemTime(T0 + 2_000)
    gsmtc.currentTrack = songA
    gsmtc.emit('trackChanged', track({ isPlaying: false }), songA)
    await flush()
    gsmtc.snapshot.mockClear()
    await splitter.stopListening()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(gsmtc.snapshot).not.toHaveBeenCalled()
  })

  it('marks the second half of a paused song as started late, and the first half as cut off', async () => {
    const { gsmtc, splitter, finished, songA, startA } = setup()
    await startA()

    // Paused 62 s in: what was recorded so far is saved, and the song's end is missing from it.
    vi.setSystemTime(T0 + 62_000)
    gsmtc.currentTrack = { ...songA, isPlaying: false }
    gsmtc.emit('playStateChanged', false)
    await flush()
    expect(finished).toHaveLength(1)
    expect(finished[0]).toMatchObject({ songDurationSec: 240, endedEarlySec: 180, endedBy: 'stopped' })

    // Resumed at 62 s: the new file is missing the first 62 s, and covers the rest.
    vi.setSystemTime(T0 + 100_000)
    gsmtc.currentTrack = { ...songA, isPlaying: true, positionMs: 62_000 }
    gsmtc.estimatePositionMs.mockReturnValue(62_000)
    gsmtc.emit('playStateChanged', true)
    await flush()
    await vi.advanceTimersByTimeAsync(3_000)
    vi.setSystemTime(T0 + 100_000 + 178_000)
    await splitter.stopListening()
    await flush()

    expect(finished).toHaveLength(2)
    expect(finished[1]).toMatchObject({ status: 'ok', startedLateSec: 62, songDurationSec: 240 })
    // The missing start is accounted for, so the end is not blamed for it.
    expect(finished[1].endedEarlySec).toBeUndefined()
  })

  it('counts a start the warm recorder could not capture, instead of blaming the end for it', async () => {
    // The song is reported 8 s in, but the warm recorder has only been running for 1 s: 7 s of the
    // start were never captured.
    const { gsmtc, finished, songB } = setup()
    const songA = track({ ...SONG_A, positionMs: 8_000 })
    vi.setSystemTime(T0 + 1_000)
    gsmtc.currentTrack = songA
    gsmtc.emit('trackChanged', track({ isPlaying: false }), songA)
    await flush()
    await vi.advanceTimersByTimeAsync(3_000)
    // 7 s missing + 233 s recorded = the whole 240 s song.
    vi.setSystemTime(T0 + 233_000)
    gsmtc.currentTrack = songB
    gsmtc.emit('trackChanged', songA, songB)
    await flush()
    expect(finished[0]).toMatchObject({ status: 'ok', startedLateSec: 7, songDurationSec: 240 })
    expect(finished[0].endedEarlySec).toBeUndefined()
  })

  it('counts the start when there is no warm recorder and the song is reported part-way in', async () => {
    const { gsmtc, finished, songB } = setup()
    // The warm recorder is not running, so this song starts capturing only now.
    FakeRecorder.instances[1].isRunning = false
    const songA = track({ ...SONG_A, positionMs: 8_000 })
    vi.setSystemTime(T0 + 2_000)
    gsmtc.currentTrack = songA
    gsmtc.emit('trackChanged', track({ isPlaying: false }), songA)
    await flush()
    await vi.advanceTimersByTimeAsync(3_000)
    // 8 s missing + 232 s recorded = the whole song.
    vi.setSystemTime(T0 + 2_000 + 232_000)
    gsmtc.currentTrack = songB
    gsmtc.emit('trackChanged', songA, songB)
    await flush()
    expect(finished[0]).toMatchObject({ status: 'ok', startedLateSec: 8, songDurationSec: 240 })
    expect(finished[0].endedEarlySec).toBeUndefined()
  })

  it('counts the start when a song is first reported without its title, part-way in', async () => {
    const { gsmtc, finished, songB } = setup()
    FakeRecorder.instances[1].isRunning = false
    // Position reset detected before the title arrives: capture starts at once under a placeholder.
    const placeholder = track({ title: '', artist: '', album: '', positionMs: 8_000 })
    vi.setSystemTime(T0 + 2_000)
    gsmtc.currentTrack = placeholder
    gsmtc.emit('trackChanged', track({ isPlaying: false }), placeholder)
    await flush()
    const real = track({ ...SONG_A, positionMs: 8_000 })
    gsmtc.currentTrack = real
    gsmtc.emit('trackMetadataUpdated', real)
    await flush()
    await vi.advanceTimersByTimeAsync(3_000)
    vi.setSystemTime(T0 + 2_000 + 232_000)
    gsmtc.currentTrack = songB
    gsmtc.emit('trackChanged', real, songB)
    await flush()
    expect(finished[0]).toMatchObject({ status: 'ok', title: 'Song A', startedLateSec: 8, songDurationSec: 240 })
    expect(finished[0].endedEarlySec).toBeUndefined()
  })
})

// What to do with a song that is missing its start or end. Same timing as the block above: song A
// starts 2 s after T0 (position 50 ms) and its length is read 3 s later; the recorded length is
// (change - T0) / 1000 - 1.85 s.
describe('TrackSplitter: incomplete songs', () => {
  const T0 = 9_500_000
  const SONG_A = { artist: 'Artist A', title: 'Song A' }
  type Kind = 'complete' | 'skipped-early' | 'late-start' | 'unknown-length' | 'late-start-unknown-length'

  function setup(
    partialSongs: TrackSplitterSettings['partialSongs'],
    opts: { format?: 'mp3' | 'wav'; duplicateAction?: TrackSplitterSettings['duplicateAction'] } = {}
  ) {
    vi.setSystemTime(T0)
    const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
    const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
    const finished: RecordingEntry[] = []
    splitter.on('recordingFinished', (e) => finished.push(e))
    splitter.startListening(
      makeSettings({ partialSongs, format: opts.format ?? 'mp3', duplicateAction: opts.duplicateAction ?? 'increment' })
    )
    const songB = track({ artist: 'Artist B', title: 'Song B', positionMs: 0 })
    /** Play song A in one of four ways and change to song B; resolves once A has been saved or dropped. */
    const playSongA = async (kind: Kind): Promise<void> => {
      const length = kind === 'unknown-length' || kind === 'late-start-unknown-length' ? 0 : 240_000
      gsmtc.snapshot.mockResolvedValue(track({ ...SONG_A, durationMs: length }))
      if (kind === 'late-start' || kind === 'late-start-unknown-length') {
        const songA = track({ ...SONG_A, positionMs: 8_000 })
        vi.setSystemTime(T0 + 1_000)
        gsmtc.currentTrack = songA
        gsmtc.emit('trackChanged', track({ isPlaying: false }), songA)
        await flush()
        await vi.advanceTimersByTimeAsync(3_000)
        vi.setSystemTime(T0 + 233_000) // 7 s missing + 233 s recorded = the whole song
        gsmtc.currentTrack = songB
        gsmtc.emit('trackChanged', songA, songB)
        await flush()
        return
      }
      const songA = track({ ...SONG_A, positionMs: 50 })
      vi.setSystemTime(T0 + 2_000)
      gsmtc.currentTrack = songA
      gsmtc.emit('trackChanged', track({ isPlaying: false }), songA)
      await flush()
      await vi.advanceTimersByTimeAsync(3_000)
      vi.setSystemTime(kind === 'complete' ? T0 + 241_000 : T0 + 62_000)
      gsmtc.currentTrack = songB
      gsmtc.emit('trackChanged', songA, songB)
      await flush()
    }
    return { gsmtc, splitter, finished, playSongA }
  }

  const lastResolveArgs = (): { partial?: boolean } | undefined =>
    vi.mocked(resolveOutputPath).mock.calls.at(-1)?.[0] as { partial?: boolean } | undefined

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.useFakeTimers()
    FakeRecorder.instances.length = 0
    encodeMock.mockClear()
    FakeRecorder.manualStop = false
    vi.mocked(resolveOutputPath).mockReset()
    vi.mocked(resolveOutputPath).mockImplementation(
      ({ outputDir, artist, title, format, partial }) =>
        `${outputDir}${partial ? '\\_partial' : ''}\\${artist} - ${title}.${format}`
    )
    vi.mocked(buildEncodeTags).mockClear()
    vi.mocked(unlinkSync).mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.mocked(console.log).mockRestore()
  })

  it('saves an incomplete song like any other when the choice is "keep", and when none is set', async () => {
    for (const choice of ['keep', undefined] as const) {
      FakeRecorder.instances.length = 0
      const { finished, playSongA } = setup(choice)
      await playSongA('skipped-early')
      expect(finished[0], String(choice)).toMatchObject({ status: 'ok', filePath: 'C:\\Music\\Artist A - Song A.mp3', endedEarlySec: 180 })
      expect(lastResolveArgs()?.partial, String(choice)).toBeFalsy()
    }
  })

  it('puts a song the player skipped past in the _partial folder', async () => {
    const { finished, playSongA } = setup('folder')
    await playSongA('skipped-early')
    expect(finished[0]).toMatchObject({ status: 'ok', filePath: 'C:\\Music\\_partial\\Artist A - Song A.mp3', endedEarlySec: 180, endedBy: 'next-song' })
    expect(lastResolveArgs()?.partial).toBe(true)
  })

  it('puts a song that started late in the _partial folder, even when its end is fine', async () => {
    const { finished, playSongA } = setup('folder')
    await playSongA('late-start')
    expect(finished[0]).toMatchObject({ status: 'ok', startedLateSec: 7, filePath: 'C:\\Music\\_partial\\Artist A - Song A.mp3' })
    expect(finished[0].endedEarlySec).toBeUndefined()
  })

  it('puts a song that recording stopped in the middle of in the _partial folder too', async () => {
    const { gsmtc, splitter, finished } = setup('folder')
    gsmtc.snapshot.mockResolvedValue(track({ ...SONG_A, durationMs: 240_000 }))
    const songA = track({ ...SONG_A, positionMs: 50 })
    vi.setSystemTime(T0 + 2_000)
    gsmtc.currentTrack = songA
    gsmtc.emit('trackChanged', track({ isPlaying: false }), songA)
    await flush()
    await vi.advanceTimersByTimeAsync(3_000)
    vi.setSystemTime(T0 + 62_000)
    await splitter.stopListening()
    await flush()
    expect(finished[0]).toMatchObject({
      status: 'ok', endedBy: 'stopped', endedEarlySec: 180, filePath: 'C:\\Music\\_partial\\Artist A - Song A.mp3'
    })
  })

  it('never throws away a recording you ended yourself: "skip" moves it to _partial instead', async () => {
    // Stop and pause end a recording that the user chose to make. Losing the first half of a song
    // to a pause would be data loss from a normal action, so "skip" keeps it aside.
    const { gsmtc, splitter, finished } = setup('skip')
    gsmtc.snapshot.mockResolvedValue(track({ ...SONG_A, durationMs: 240_000 }))
    const songA = track({ ...SONG_A, positionMs: 50 })
    vi.setSystemTime(T0 + 2_000)
    gsmtc.currentTrack = songA
    gsmtc.emit('trackChanged', track({ isPlaying: false }), songA)
    await flush()
    await vi.advanceTimersByTimeAsync(3_000)
    vi.setSystemTime(T0 + 62_000)
    await splitter.stopListening()
    await flush()
    expect(finished).toHaveLength(1)
    expect(finished[0]).toMatchObject({
      status: 'ok', endedBy: 'stopped', endedEarlySec: 180, filePath: 'C:\\Music\\_partial\\Artist A - Song A.mp3'
    })
    expect(lastResolveArgs()?.partial).toBe(true)
    const stopped = FakeRecorder.instances.findIndex((r) => r.stopCalls.length > 0)
    expect(vi.mocked(unlinkSync).mock.calls.map(([p]) => String(p))).not.toContain(`C:\\tmp\\rec-${stopped}.wav`)
  })

  it('also keeps a song that started partway in and was then stopped by the user, under "skip"', async () => {
    // Both the start and the end are missing, but the user ended it: the rule for a user-ended
    // recording wins over the one for a late start, so nothing is deleted.
    const { gsmtc, splitter, finished } = setup('skip')
    gsmtc.snapshot.mockResolvedValue(track({ ...SONG_A, durationMs: 240_000 }))
    const songA = track({ ...SONG_A, positionMs: 8_000 })
    vi.setSystemTime(T0 + 1_000)
    gsmtc.currentTrack = songA
    gsmtc.emit('trackChanged', track({ isPlaying: false }), songA)
    await flush()
    await vi.advanceTimersByTimeAsync(3_000)
    vi.setSystemTime(T0 + 62_000)
    await splitter.stopListening()
    await flush()
    expect(finished).toHaveLength(1)
    expect(finished[0]).toMatchObject({ status: 'ok', endedBy: 'stopped', filePath: 'C:\\Music\\_partial\\Artist A - Song A.mp3' })
    expect(finished[0].startedLateSec).toBeGreaterThan(0)
    expect(finished[0].endedEarlySec).toBeGreaterThan(0)
    expect(lastResolveArgs()?.partial).toBe(true)
  })

  it.each([
    ['stop', async (splitter: TrackSplitter) => { await splitter.stopListening() }],
    ['a pause', async (_splitter: TrackSplitter, gsmtc: FakeGsmtc) => { gsmtc.emit('playStateChanged', false) }]
  ])('keeps a song that started partway in and was ended by %s, also when its length is unknown (#126)', async (_what, end) => {
    const { gsmtc, splitter, finished } = setup('skip')
    gsmtc.snapshot.mockResolvedValue(track({ ...SONG_A, durationMs: 0 }))
    const songA = track({ ...SONG_A, positionMs: 8_000 })
    vi.setSystemTime(T0 + 1_000)
    gsmtc.currentTrack = songA
    gsmtc.emit('trackChanged', track({ isPlaying: false }), songA)
    await flush()
    await vi.advanceTimersByTimeAsync(3_000)
    vi.setSystemTime(T0 + 62_000)
    await end(splitter, gsmtc)
    await flush()
    expect(finished).toHaveLength(1)
    expect(finished[0]).toMatchObject({ status: 'ok', startedLateSec: 7, filePath: 'C:\\Music\\_partial\\Artist A - Song A.mp3' })
    // Nothing is claimed about an end that nobody could check.
    expect(finished[0].endedEarlySec).toBeUndefined()
  })

  it('still drops a song without its start that is known to have played to its end before the stop', async () => {
    const { gsmtc, splitter, finished } = setup('skip')
    gsmtc.snapshot.mockResolvedValue(track({ ...SONG_A, durationMs: 240_000 }))
    const songA = track({ ...SONG_A, positionMs: 8_000 })
    vi.setSystemTime(T0 + 1_000)
    gsmtc.currentTrack = songA
    gsmtc.emit('trackChanged', track({ isPlaying: false }), songA)
    await flush()
    await vi.advanceTimersByTimeAsync(3_000)
    vi.setSystemTime(T0 + 233_000)
    await splitter.stopListening()
    await flush()
    expect(finished[0]).toMatchObject({ status: 'skipped', filePath: '' })
  })

  it('still drops a song the player skipped past under "skip", where nobody stopped it', async () => {
    const { finished, playSongA } = setup('skip')
    await playSongA('skipped-early')
    expect(finished[0]).toMatchObject({ status: 'skipped', filePath: '' })
  })

  it('leaves a whole song where it always went', async () => {
    const { finished, playSongA } = setup('folder')
    await playSongA('complete')
    expect(finished[0]).toMatchObject({ status: 'ok', filePath: 'C:\\Music\\Artist A - Song A.mp3' })
    expect(lastResolveArgs()?.partial).toBeFalsy()
  })

  it('never moves a song whose length is unknown: nothing says it is incomplete', async () => {
    const { finished, playSongA } = setup('folder')
    await playSongA('unknown-length')
    expect(finished[0]).toMatchObject({ status: 'ok', filePath: 'C:\\Music\\Artist A - Song A.mp3' })
    expect(lastResolveArgs()?.partial).toBeFalsy()
  })

  it('does not save an incomplete song when the choice is "skip", and says why', async () => {
    const { finished, playSongA } = setup('skip')
    await playSongA('skipped-early')
    expect(encodeMock).not.toHaveBeenCalled()
    expect(finished).toHaveLength(1)
    expect(finished[0]).toMatchObject({ status: 'skipped', filePath: '', title: 'Song A' })
    expect(finished[0].error).toMatch(/^Not saved: the end of the song is missing/)
    // Only the temporary recording of the song that was stopped is removed, and nothing else.
    const stoppedIndex = FakeRecorder.instances.findIndex((r) => r.stopCalls.length > 0)
    expect(stoppedIndex).toBeGreaterThanOrEqual(0)
    const removed = vi.mocked(unlinkSync).mock.calls.map(([p]) => String(p))
    expect(removed).toEqual([`C:\\tmp\\rec-${stoppedIndex}.wav`])
    expect(vi.mocked(buildEncodeTags)).not.toHaveBeenCalled()
  })

  it('names what is missing when a song is not saved: the start, or both', async () => {
    const late = setup('skip')
    await late.playSongA('late-start')
    expect(late.finished[0].error).toMatch(/^Not saved: the start of the song is missing/)
    FakeRecorder.instances.length = 0
    vi.mocked(resolveOutputPath).mockClear()
    const both = setup('skip')
    // 8 s in at the start, and the song change comes long before its end.
    both.gsmtc.snapshot.mockResolvedValue(track({ ...SONG_A, durationMs: 240_000 }))
    const songA = track({ ...SONG_A, positionMs: 8_000 })
    vi.setSystemTime(T0 + 1_000)
    both.gsmtc.currentTrack = songA
    both.gsmtc.emit('trackChanged', track({ isPlaying: false }), songA)
    await flush()
    await vi.advanceTimersByTimeAsync(3_000)
    vi.setSystemTime(T0 + 62_000)
    both.gsmtc.currentTrack = track({ artist: 'Artist B', title: 'Song B' })
    both.gsmtc.emit('trackChanged', songA, both.gsmtc.currentTrack)
    await flush()
    expect(both.finished[0].error).toMatch(/^Not saved: the start and the end of the song are missing/)
  })

  it('still saves a whole song, and a song of unknown length, when the choice is "skip"', async () => {
    const whole = setup('skip')
    await whole.playSongA('complete')
    expect(whole.finished[0]).toMatchObject({ status: 'ok', filePath: 'C:\\Music\\Artist A - Song A.mp3' })

    FakeRecorder.instances.length = 0
    const unknown = setup('skip')
    await unknown.playSongA('unknown-length')
    expect(unknown.finished[0]).toMatchObject({ status: 'ok', filePath: 'C:\\Music\\Artist A - Song A.mp3' })
  })

  it('treats a value it does not know as "keep": it never deletes on a guess', async () => {
    for (const bad of ['delete', 'SKIP', 'discard', '', 7, null]) {
      FakeRecorder.instances.length = 0
      encodeMock.mockClear()
      const { finished, playSongA } = setup(bad as unknown as TrackSplitterSettings['partialSongs'])
      await playSongA('skipped-early')
      expect(finished[0], String(bad)).toMatchObject({ status: 'ok', filePath: 'C:\\Music\\Artist A - Song A.mp3' })
      expect(encodeMock, String(bad)).toHaveBeenCalledTimes(1)
    }
  })

  it('still judges a song with no known length by its start: a missing start is a fact without a length', async () => {
    const folder = setup('folder')
    await folder.playSongA('late-start-unknown-length')
    expect(folder.finished[0]).toMatchObject({ status: 'ok', startedLateSec: 7, filePath: 'C:\\Music\\_partial\\Artist A - Song A.mp3' })
    expect(folder.finished[0].songDurationSec).toBeUndefined()

    FakeRecorder.instances.length = 0
    const skip = setup('skip')
    await skip.playSongA('late-start-unknown-length')
    expect(skip.finished[0]).toMatchObject({ status: 'skipped', filePath: '' })
    expect(skip.finished[0].error).toMatch(/^Not saved: the start of the song is missing/)
  })

  it.each(['mp3', 'wav'] as const)('saves a new %s song next to an old one that cannot be replaced, and says so (#131)', async (format) => {
    const other = `C:\\Music\\Artist A - Song A (2).${format}`
    vi.mocked(placeSong).mockImplementationOnce((_from, _to, nextFreePath) => { nextFreePath(); return other })
    // The real ones move the finished file with the function they are given.
    encodeMock.mockImplementationOnce(async (req, place) => place?.('song.part', req.output))
    FakeRecorder.trimWav.mockImplementationOnce(async (_in: string, out: string, _s: number, _l: number, place: (a: string, b: string) => void) => place('song.part', out))
    vi.mocked(LosslessSourceCache.register).mockClear()
    const { finished, playSongA } = setup('keep', { duplicateAction: 'overwrite', format })
    await playSongA('complete')
    FakeRecorder.trimWav.mockReset().mockResolvedValue(undefined)
    encodeMock.mockReset().mockResolvedValue(undefined)
    expect(finished).toHaveLength(1)
    expect(finished[0]).toMatchObject({ status: 'ok', filePath: other, oldFileKept: true })
    // The other name is looked for as a numbered copy, in the same folder and under the same rules.
    expect(vi.mocked(resolveOutputPath).mock.calls.at(-1)?.[0]).toMatchObject({ duplicateAction: 'increment', title: 'Song A', format })
    // A later trim reads the lossless original of this file, not of the old one.
    if (format === 'mp3') expect(vi.mocked(LosslessSourceCache.register).mock.calls.at(-1)?.[0]).toBe(other)
  })

  it('says nothing about an old file when the song went where it should', async () => {
    const { finished, playSongA } = setup('keep', { duplicateAction: 'overwrite' })
    await playSongA('complete')
    expect(finished[0]).toMatchObject({ status: 'ok', filePath: 'C:\\Music\\Artist A - Song A.mp3' })
    expect(finished[0]).not.toHaveProperty('oldFileKept')
  })

  it('looks where a partial song goes only at the save, under "overwrite" too', async () => {
    // At the start of a recording nobody knows yet whether it will turn out partial.
    const { finished, playSongA } = setup('folder', { duplicateAction: 'overwrite' })
    // No warm recorder is running, so this song starts capturing (and checking for a duplicate) now.
    FakeRecorder.instances[1].isRunning = false
    await playSongA('skipped-early')
    const calls = vi.mocked(resolveOutputPath).mock.calls.map(([o]) => o as { partial?: boolean })
    expect(calls.length).toBeGreaterThanOrEqual(2)
    expect(calls.slice(0, -1).some((c) => c.partial)).toBe(false)
    expect(calls.at(-1)?.partial).toBe(true)
    expect(finished[0].filePath).toBe('C:\\Music\\_partial\\Artist A - Song A.mp3')
  })

  it('applies to wav files the same way', async () => {
    const folder = setup('folder', { format: 'wav' })
    await folder.playSongA('skipped-early')
    expect(lastResolveArgs()?.partial).toBe(true)

    FakeRecorder.instances.length = 0
    FakeRecorder.trimWav.mockClear()
    const skip = setup('skip', { format: 'wav' })
    await skip.playSongA('skipped-early')
    expect(skip.finished[0]).toMatchObject({ status: 'skipped', filePath: '' })
    expect(FakeRecorder.trimWav).not.toHaveBeenCalled()
  })

  it('does not report a song that was not saved as a duplicate or remember it', async () => {
    const { finished, playSongA } = setup('skip')
    await playSongA('skipped-early')
    expect(finished[0].error).not.toBe('A file with this name already exists (duplicate action: skip)')
  })

  // ── #36: the warm recorder's temp file, its idle time and its replacement ──────────────────────
  describe('the warm recorder: its file, idle time and replacement', () => {
    const removeMock = vi.mocked(removeTempWav)
    const GRACE = TrackSplitter.WARM_IDLE_GRACE_MS
    const MAX_AGE = TrackSplitter.WARM_MAX_AGE_MS
    const OVERLAP = TrackSplitter.WARM_OVERLAP_MS
    const RECHECK = TrackSplitter.WARM_ROTATE_RECHECK_MS
    type Internals = { _warmRecorder: unknown; _warmNext: unknown; _recorder: unknown; _trimSec: number }
    const internals = (s: TrackSplitter): Internals => s as unknown as Internals
    const removedPaths = (): string[] => removeMock.mock.calls.map((c) => c[0])

    beforeEach(() => {
      removeMock.mockReset()
      removeMock.mockResolvedValue('removed')
      FakeRecorder.failStart = false
      vi.setSystemTime(50_000_000)
    })

    afterEach(() => {
      FakeRecorder.failStart = false
    })

    /** Listening with nothing playing. Instance 0 is the idle recorder, instance 1 the warm one. */
    function pausedSplitter() {
      const gsmtc = new FakeGsmtc(track({ isPlaying: false, title: '' }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      splitter.startListening(makeSettings())
      return { gsmtc, splitter }
    }

    /** Listening to a song that is still loading: playing, no title yet, so nothing is recorded. */
    function loadingSplitter() {
      const gsmtc = new FakeGsmtc(track({ isPlaying: true, title: '' }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      splitter.startListening(makeSettings())
      return { gsmtc, splitter }
    }

    /** Listening while a song records. Instance 0 records, instance 1 is the warm recorder. */
    function recordingSplitter() {
      const gsmtc = new FakeGsmtc(track({ isPlaying: true, title: 'Song A', positionMs: 0 }))
      const splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
      splitter.startListening(makeSettings())
      return { gsmtc, splitter }
    }

    async function pause(gsmtc: FakeGsmtc): Promise<void> {
      gsmtc.currentTrack = track({ isPlaying: false, title: '' })
      gsmtc.emit('playStateChanged', false)
      await flush()
    }

    async function play(gsmtc: FakeGsmtc): Promise<void> {
      gsmtc.currentTrack = track({ isPlaying: true, title: '' })
      gsmtc.emit('playStateChanged', true)
      await flush()
    }

    // ── a discarded warm recorder's file is deleted, after the process has stopped ──

    it('deletes the file of the warm recorder when recording is switched off, but only after it has stopped', async () => {
      FakeRecorder.manualStop = true
      const { splitter } = pausedSplitter()
      const warm = FakeRecorder.instances[1]

      void splitter.stopListening()
      await flush()
      expect(warm.stopCalls).toEqual([{ fast: true }])
      // ffmpeg may still hold the file (Windows refuses the delete): nothing is deleted yet.
      expect(removeMock).not.toHaveBeenCalled()

      FakeRecorder.releaseNextStop()
      await flush()
      expect(removedPaths()).toEqual(['C:\\tmp\\rec-1.wav'])
    })

    it('does not delete the file of a warm recorder that was promoted to record a song', async () => {
      const { gsmtc, splitter } = pausedSplitter()
      const warm = FakeRecorder.instances[1]
      const songA = track({ title: 'Song A', positionMs: 400 })
      gsmtc.currentTrack = songA
      gsmtc.emit('trackChanged', track({ isPlaying: false, title: '' }), songA)
      await flush()
      expect(internals(splitter)._recorder).toBe(warm)

      await vi.advanceTimersByTimeAsync(2 * GRACE)

      expect(removedPaths()).not.toContain('C:\\tmp\\rec-1.wav')
      expect(warm.stopCalls).toEqual([])
      expect(warm.isRunning).toBe(true)
    })

    it('deletes the file of a warm recorder that dies on its own, and starts a new one a second later', async () => {
      const { splitter } = loadingSplitter()
      FakeRecorder.instances[1].emit('stopped', 'C:\\tmp\\rec-1.wav')
      await flush()
      expect(removedPaths()).toEqual(['C:\\tmp\\rec-1.wav'])
      expect(internals(splitter)._warmRecorder).toBeNull()

      await vi.advanceTimersByTimeAsync(1_000)

      expect(FakeRecorder.instances).toHaveLength(3)
      expect(FakeRecorder.instances[2].isRunning).toBe(true)
      expect(internals(splitter)._warmRecorder).toBe(FakeRecorder.instances[2])
    })

    it('reports a file it could not delete without throwing, and does not stay busy', async () => {
      removeMock.mockResolvedValue('left')
      const { splitter } = pausedSplitter()
      await splitter.stopListening()
      await flush()
      expect(removeMock).toHaveBeenCalledTimes(1)
      expect(splitter.isBusy).toBe(false)
    })

    it('says so in the log when the remover refuses a file, instead of leaving it with no trace', async () => {
      removeMock.mockResolvedValue('refused')
      const { splitter } = pausedSplitter()
      await splitter.stopListening()
      await flush()
      const logged = vi.mocked(console.log).mock.calls.map((c) => c.join(' '))
      expect(logged.some((line) => /refused to delete C:\\tmp\\rec-1\.wav/.test(line))).toBe(true)
      expect(splitter.isBusy).toBe(false)
    })

    it('survives a delete that rejects', async () => {
      removeMock.mockRejectedValue(new Error('EIO'))
      const { splitter } = pausedSplitter()
      await splitter.stopListening()
      await flush()
      expect(splitter.isBusy).toBe(false)
    })

    // ── the warm recorder stops when nothing plays, but not at the first pause ──

    it('keeps the warm recorder through a pause shorter than the grace period, then stops it and deletes its file', async () => {
      const { gsmtc, splitter } = loadingSplitter()
      const warm = FakeRecorder.instances[1]
      await pause(gsmtc)

      await vi.advanceTimersByTimeAsync(GRACE - 1_000)
      expect(warm.stopCalls).toEqual([])
      expect(warm.isRunning).toBe(true)
      expect(removeMock).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(2_000)
      expect(warm.stopCalls).toEqual([{ fast: true }])
      expect(removedPaths()).toEqual(['C:\\tmp\\rec-1.wav'])
      expect(internals(splitter)._warmRecorder).toBeNull()

      // And it is not restarted behind the user's back while nothing plays.
      const count = FakeRecorder.instances.length
      await vi.advanceTimersByTimeAsync(10 * GRACE)
      expect(FakeRecorder.instances).toHaveLength(count)
    })

    it('keeps the warm recorder when music is playing again inside the grace period', async () => {
      const { gsmtc } = loadingSplitter()
      const warm = FakeRecorder.instances[1]
      await pause(gsmtc)
      await vi.advanceTimersByTimeAsync(20_000)
      await play(gsmtc)

      await vi.advanceTimersByTimeAsync(5 * GRACE)

      expect(warm.stopCalls).toEqual([])
      expect(warm.isRunning).toBe(true)
      expect(removeMock).not.toHaveBeenCalled()
    })

    it('still promotes the warm recorder for a song change right after a brief "paused" report', async () => {
      const { gsmtc, splitter } = loadingSplitter()
      const warm = FakeRecorder.instances[1]
      await pause(gsmtc)
      await vi.advanceTimersByTimeAsync(1_000)
      await play(gsmtc)

      const songA = track({ title: 'Song A', positionMs: 300 })
      gsmtc.currentTrack = songA
      gsmtc.emit('trackChanged', track({ isPlaying: true, title: '' }), songA)
      await flush()

      expect(internals(splitter)._recorder).toBe(warm)
      expect(warm.stopCalls).toEqual([])
    })

    it('starts a fresh warm recorder when music plays after the idle one was stopped', async () => {
      const { gsmtc, splitter } = loadingSplitter()
      await pause(gsmtc)
      await vi.advanceTimersByTimeAsync(GRACE + 1_000)
      expect(internals(splitter)._warmRecorder).toBeNull()

      await play(gsmtc)

      const fresh = internals(splitter)._warmRecorder as { isRunning: boolean } | null
      expect(fresh).not.toBeNull()
      expect(fresh?.isRunning).toBe(true)
      expect(fresh).toBe(FakeRecorder.instances.at(-1))
    })

    it('has a warm recorder ready again after a song that had to start without one (skipped to while paused)', async () => {
      const { gsmtc, splitter } = loadingSplitter()
      await pause(gsmtc)
      await vi.advanceTimersByTimeAsync(GRACE + 1_000)
      expect(internals(splitter)._warmRecorder).toBeNull()

      // The player moves on to the next track and plays it: no playStateChanged, only a track change.
      const songA = track({ title: 'Song A', positionMs: 1_000 })
      gsmtc.currentTrack = songA
      gsmtc.emit('trackChanged', track({ isPlaying: false, title: '' }), songA)
      await flush()

      // The song records (cold, as it has to), and the next song change finds a warm recorder.
      expect((internals(splitter)._recorder as { isRunning: boolean }).isRunning).toBe(true)
      const warm = internals(splitter)._warmRecorder as { isRunning: boolean } | null
      expect(warm?.isRunning).toBe(true)
      expect(warm).not.toBe(internals(splitter)._recorder)
    })

    it('has a warm recorder ready again after a song that started before its title was known', async () => {
      const { gsmtc, splitter } = loadingSplitter()
      await pause(gsmtc)
      await vi.advanceTimersByTimeAsync(GRACE + 1_000)
      expect(internals(splitter)._warmRecorder).toBeNull()

      const loading = track({ title: '', positionMs: 200 })
      gsmtc.currentTrack = loading
      gsmtc.emit('trackChanged', track({ isPlaying: false, title: '' }), loading)
      await flush()

      expect((internals(splitter)._recorder as { isRunning: boolean }).isRunning).toBe(true)
      const warm = internals(splitter)._warmRecorder as { isRunning: boolean } | null
      expect(warm?.isRunning).toBe(true)
    })

    it('a song whose recorder cannot start does not start a warm recorder behind it (title known)', async () => {
      const { gsmtc, splitter } = loadingSplitter()
      await pause(gsmtc)
      await vi.advanceTimersByTimeAsync(GRACE + 1_000) // the warm recorder was stopped for lack of music
      expect(internals(splitter)._warmRecorder).toBeNull()
      const startedBefore = FakeRecorder.instances.filter((r) => r.startCalls.length > 0).length

      FakeRecorder.failNextStart = true // the song's own recorder cannot start; a later start would work
      const songA = track({ title: 'Song A', positionMs: 1_000 })
      gsmtc.currentTrack = songA
      gsmtc.emit('trackChanged', track({ isPlaying: false, title: '' }), songA)
      await flush()

      expect(splitter.phase.phase).toBe('waiting')
      expect(internals(splitter)._warmRecorder).toBeNull()
      expect(FakeRecorder.instances.filter((r) => r.startCalls.length > 0)).toHaveLength(startedBefore)
    })

    it('a song whose recorder cannot start does not start a warm recorder behind it (title not known yet)', async () => {
      const { gsmtc, splitter } = loadingSplitter()
      await pause(gsmtc)
      await vi.advanceTimersByTimeAsync(GRACE + 1_000)
      expect(internals(splitter)._warmRecorder).toBeNull()
      const startedBefore = FakeRecorder.instances.filter((r) => r.startCalls.length > 0).length

      FakeRecorder.failNextStart = true
      const loading = track({ title: '', positionMs: 200 })
      gsmtc.currentTrack = loading
      gsmtc.emit('trackChanged', track({ isPlaying: false, title: '' }), loading)
      await flush()

      expect(splitter.phase.phase).toBe('waiting')
      expect(internals(splitter)._warmRecorder).toBeNull()
      expect(FakeRecorder.instances.filter((r) => r.startCalls.length > 0)).toHaveLength(startedBefore)
    })

    it('stops the warm recorder when recording is switched on with nothing playing and nothing starts', async () => {
      const { splitter } = pausedSplitter()
      const warm = FakeRecorder.instances[1]
      await vi.advanceTimersByTimeAsync(GRACE + 1_000)

      expect(warm.stopCalls).toEqual([{ fast: true }])
      expect(removedPaths()).toEqual(['C:\\tmp\\rec-1.wav'])
      expect(internals(splitter)._warmRecorder).toBeNull()
    })

    it('keeps the warm recorder when music starts inside the grace period after switching on', async () => {
      const { gsmtc } = pausedSplitter()
      const warm = FakeRecorder.instances[1]
      await vi.advanceTimersByTimeAsync(10_000)
      await play(gsmtc)

      await vi.advanceTimersByTimeAsync(3 * GRACE)

      expect(warm.stopCalls).toEqual([])
      expect(warm.isRunning).toBe(true)
    })

    it('leaves the warm recorder alone while the song is still being stopped, and stops it after', async () => {
      FakeRecorder.manualStop = true
      const { gsmtc, splitter } = recordingSplitter()
      const warm = FakeRecorder.instances[1]
      gsmtc.currentTrack = track({ isPlaying: false, title: '' })
      gsmtc.emit('playStateChanged', false)
      await flush()

      await vi.advanceTimersByTimeAsync(GRACE + 1_000)
      expect(warm.stopCalls).toEqual([])

      FakeRecorder.releaseNextStop()
      await vi.advanceTimersByTimeAsync(GRACE + 1_000)
      FakeRecorder.releaseNextStop()
      await flush()
      expect(warm.stopCalls).toEqual([{ fast: true }])
      expect(internals(splitter)._warmRecorder).toBeNull()
    })

    it('does not restart a warm recorder that died just before the idle grace period ended', async () => {
      const { gsmtc, splitter } = loadingSplitter()
      await pause(gsmtc)
      await vi.advanceTimersByTimeAsync(GRACE - 500)
      FakeRecorder.instances[1].emit('stopped', 'C:\\tmp\\rec-1.wav') // its restart is due in 1 s
      await flush()

      await vi.advanceTimersByTimeAsync(5_000)

      expect(FakeRecorder.instances.filter((r) => r.startCalls.length > 0)).toHaveLength(1)
      expect(internals(splitter)._warmRecorder).toBeNull()
    })

    it('has no timer left running once recording is switched off', async () => {
      const { gsmtc, splitter } = loadingSplitter()
      const warm = FakeRecorder.instances[1]
      await pause(gsmtc)
      await splitter.stopListening()
      await flush()
      const count = FakeRecorder.instances.length

      await vi.advanceTimersByTimeAsync(3 * MAX_AGE)

      expect(warm.stopCalls).toHaveLength(1)
      expect(FakeRecorder.instances).toHaveLength(count)
      expect(removeMock).toHaveBeenCalledTimes(1)
    })

    // ── a warm recorder that has run for a long time is replaced, never while a song records ──

    it('replaces an old warm recorder: the new one starts first, then the old one is stopped and its file deleted', async () => {
      const { splitter } = loadingSplitter()
      const [, oldWarm] = FakeRecorder.instances

      await vi.advanceTimersByTimeAsync(MAX_AGE)
      expect(FakeRecorder.instances).toHaveLength(3)
      const replacement = FakeRecorder.instances[2]
      expect(replacement.isRunning).toBe(true)
      // During the overlap the old recorder is still the one a song change would promote.
      expect(internals(splitter)._warmRecorder).toBe(oldWarm)
      expect(oldWarm.stopCalls).toEqual([])

      await vi.advanceTimersByTimeAsync(OVERLAP)
      expect(internals(splitter)._warmRecorder).toBe(replacement)
      expect(oldWarm.stopCalls).toEqual([{ fast: true }])
      expect(removedPaths()).toEqual(['C:\\tmp\\rec-1.wav'])
    })

    it('keeps the pre-roll right after a replacement: it counts from when the new recorder started', async () => {
      const { gsmtc, splitter } = loadingSplitter()
      await vi.advanceTimersByTimeAsync(MAX_AGE + OVERLAP)
      await vi.advanceTimersByTimeAsync(8_000)

      const songA = track({ title: 'Song A', positionMs: 0 })
      gsmtc.currentTrack = songA
      gsmtc.emit('trackChanged', track({ isPlaying: true, title: '' }), songA)
      await flush()

      // Started 10 s ago (OVERLAP + 8 s), plus the 0.25 s the sound follows by, not 310 s as for the old recorder.
      expect(internals(splitter)._trimSec).toBeCloseTo(OVERLAP / 1000 + 8 + 0.25, 2)
    })

    it('promotes the old recorder for a song change during the overlap, and the replacement becomes the next warm one', async () => {
      const { gsmtc, splitter } = loadingSplitter()
      const [, oldWarm] = FakeRecorder.instances
      await vi.advanceTimersByTimeAsync(MAX_AGE)
      const replacement = FakeRecorder.instances[2]

      const songA = track({ title: 'Song A', positionMs: 300 })
      gsmtc.currentTrack = songA
      gsmtc.emit('trackChanged', track({ isPlaying: true, title: '' }), songA)
      await flush()

      expect(internals(splitter)._recorder).toBe(oldWarm)
      expect(internals(splitter)._warmRecorder).toBe(replacement)
      expect(internals(splitter)._warmNext).toBeNull()

      await vi.advanceTimersByTimeAsync(3 * OVERLAP)
      // No third process was started (the extra instance is the idle recorder a song change swaps in,
      // which never starts), and neither recorder was stopped by the rotation.
      expect(FakeRecorder.instances.filter((r) => r.startCalls.length > 0)).toHaveLength(2)
      expect(oldWarm.stopCalls).toEqual([])
      expect(replacement.stopCalls).toEqual([])
    })

    it('drops the replacement when a song starts on its own recorder during the overlap, and keeps the old warm recorder', async () => {
      const { gsmtc, splitter } = loadingSplitter()
      const [, oldWarm] = FakeRecorder.instances
      await vi.advanceTimersByTimeAsync(MAX_AGE)
      const replacement = FakeRecorder.instances[2]
      expect(replacement.isRunning).toBe(true)

      // The music was paused and resumed: a song starts on a recorder of its own, not a promoted one.
      const songA = track({ title: 'Song A', positionMs: 30_000 })
      gsmtc.currentTrack = songA
      gsmtc.emit('playStateChanged', true)
      await flush()
      expect((internals(splitter)._recorder as { isRunning: boolean }).isRunning).toBe(true)

      expect(replacement.stopCalls).toEqual([{ fast: true }])
      expect(removedPaths()).toEqual(['C:\\tmp\\rec-2.wav'])
      expect(internals(splitter)._warmRecorder).toBe(oldWarm)
      expect(oldWarm.stopCalls).toEqual([])
      expect(internals(splitter)._warmNext).toBeNull()

      // Nothing is swapped when the swap timer would have fired.
      await vi.advanceTimersByTimeAsync(3 * OVERLAP)
      expect(oldWarm.stopCalls).toEqual([])
    })

    it('does not replace the warm recorder while a prompt or wait is open', async () => {
      const { splitter } = loadingSplitter()
      ;(splitter as unknown as { _phase: { phase: string } })._phase = { phase: 'choosing' }

      await vi.advanceTimersByTimeAsync(2 * MAX_AGE)

      expect(FakeRecorder.instances).toHaveLength(2)
    })

    it('lets the replacement take over when the old warm recorder dies during the overlap', async () => {
      const { splitter } = loadingSplitter()
      await vi.advanceTimersByTimeAsync(MAX_AGE)
      const replacement = FakeRecorder.instances[2]
      FakeRecorder.instances[1].emit('stopped', 'C:\\tmp\\rec-1.wav')
      await flush()

      await vi.advanceTimersByTimeAsync(2 * OVERLAP)

      expect(internals(splitter)._warmRecorder).toBe(replacement)
      expect(replacement.stopCalls).toEqual([])
      expect(FakeRecorder.instances.filter((r) => r.startCalls.length > 0)).toHaveLength(2)
    })

    it('does not start a second replacement when the age check runs while one is under way', async () => {
      const { splitter } = loadingSplitter()
      await vi.advanceTimersByTimeAsync(MAX_AGE) // a replacement is started; the old recorder is still the warm one
      const started = (): number => FakeRecorder.instances.filter((r) => r.startCalls.length > 0).length
      expect(started()).toBe(2)

      // Nothing arms this timer in that window today; the guard is a defence, so it is called directly.
      ;(splitter as unknown as { _onWarmAgeTimer: () => void })._onWarmAgeTimer()

      expect(started()).toBe(2) // no third ffmpeg
    })

    it('does not replace the warm recorder while a song is being recorded', async () => {
      recordingSplitter()
      expect(FakeRecorder.instances).toHaveLength(2)

      await vi.advanceTimersByTimeAsync(3 * MAX_AGE)

      expect(FakeRecorder.instances).toHaveLength(2)
      expect(FakeRecorder.instances[1].stopCalls).toEqual([])
    })

    it('keeps the old warm recorder when the replacement cannot start, and tries again later', async () => {
      const { splitter } = loadingSplitter()
      const [, oldWarm] = FakeRecorder.instances
      FakeRecorder.failStart = true

      await vi.advanceTimersByTimeAsync(MAX_AGE + 2 * OVERLAP)
      expect(internals(splitter)._warmRecorder).toBe(oldWarm)
      expect(internals(splitter)._warmNext).toBeNull()
      expect(oldWarm.isRunning).toBe(true)
      expect(oldWarm.stopCalls).toEqual([])

      FakeRecorder.failStart = false
      await vi.advanceTimersByTimeAsync(RECHECK + OVERLAP)
      const replacement = FakeRecorder.instances.at(-1)
      expect(replacement?.isRunning).toBe(true)
      expect(internals(splitter)._warmRecorder).toBe(replacement)
    })

    it('keeps the old warm recorder when the replacement dies during the overlap, and deletes its file', async () => {
      const { splitter } = loadingSplitter()
      const [, oldWarm] = FakeRecorder.instances
      await vi.advanceTimersByTimeAsync(MAX_AGE)
      FakeRecorder.instances[2].emit('stopped', 'C:\\tmp\\rec-2.wav')
      await flush()

      await vi.advanceTimersByTimeAsync(2 * OVERLAP)

      expect(internals(splitter)._warmRecorder).toBe(oldWarm)
      expect(oldWarm.stopCalls).toEqual([])
      expect(removedPaths()).toEqual(['C:\\tmp\\rec-2.wav'])
    })

    it('stops both recorders and deletes both files when recording is switched off during the overlap', async () => {
      const { splitter } = loadingSplitter()
      await vi.advanceTimersByTimeAsync(MAX_AGE)

      await splitter.stopListening()
      await flush()

      expect(FakeRecorder.instances[1].stopCalls).toEqual([{ fast: true }])
      expect(FakeRecorder.instances[2].stopCalls).toEqual([{ fast: true }])
      expect(removedPaths().sort()).toEqual(['C:\\tmp\\rec-1.wav', 'C:\\tmp\\rec-2.wav'])
      // And nothing starts again from a timer that was left behind.
      await vi.advanceTimersByTimeAsync(3 * MAX_AGE)
      expect(FakeRecorder.instances).toHaveLength(3)
    })
  })
})

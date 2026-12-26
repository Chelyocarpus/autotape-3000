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
    problem: string | null = null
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
import { AudioRecorder } from '../AudioRecorder'
import { TrackSplitter } from '../TrackSplitter'
import { removeTempWav } from '../TempFileRemoval'
import type { RecorderPhase } from '../../../shared/types'


type FakeAudioRecorderCtor = typeof AudioRecorder & {
  instances: Array<{
    isRunning: boolean
    startCalls: string[]
    stopCalls: Array<{ fast?: boolean } | undefined>
    problem: string | null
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
  listSessions = vi.fn(async (): Promise<Array<{ sourceAppId: string; isPlaying: boolean }>> => [])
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
    deviceId: 'player',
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

const A = 'Player.A'
const B = 'Player.B'
const songOf = (sourceAppId: string, title: string, more: Partial<GsmtcTrack> = {}): GsmtcTrack => track({ sourceAppId, title, ...more })
const nothing = (): GsmtcTrack => track({ title: '', artist: '', isPlaying: false, sourceAppId: '' })

describe('recording the player itself', () => {
  let gsmtc: FakeGsmtc
  let splitter: TrackSplitter
  let finished: RecordingEntry[]
  /** What every recorder that runs now listens to. */
  const running = (): string[] => FakeRecorder.instances.filter((r) => r.isRunning).map((r) => r.startCalls[0])
  const recorderOf = (): (typeof FakeRecorder.instances)[number] =>
    (splitter as unknown as { _recorder: (typeof FakeRecorder.instances)[number] })._recorder

  const change = async (next: GsmtcTrack): Promise<void> => {
    const prev = gsmtc.currentTrack
    gsmtc.currentTrack = next
    gsmtc.emit('trackChanged', prev, next)
    await flush()
  }
  const listen = (now: GsmtcTrack, settings: Partial<TrackSplitterSettings> = {}): void => {
    gsmtc = new FakeGsmtc(now)
    splitter = new TrackSplitter(gsmtc as unknown as GsmtcService)
    finished = []
    splitter.on('recordingFinished', (e) => finished.push(e))
    splitter.on('error', () => {})
    splitter.startListening(makeSettings(settings))
  }

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    FakeRecorder.instances.length = 0
    FakeRecorder.manualStop = false
    vi.mocked(unlinkSync).mockClear()
    vi.mocked(removeTempWav).mockClear()
  })
  afterEach(async () => {
    await splitter.stopListening()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('starts nothing while no player is known, and records the first one that plays', async () => {
    listen(nothing())
    expect(running()).toEqual([])
    await change(songOf(A, 'One'))
    expect(running()).toEqual(['player:player.a', 'player:player.a'])
  })

  it('uses the waiting recorder for the next song of the same player', async () => {
    listen(songOf(A, 'One'))
    const waiting = FakeRecorder.instances.find((r) => r.isRunning && r !== recorderOf())
    await vi.advanceTimersByTimeAsync(20_000)
    await change(songOf(A, 'Two'))
    expect(recorderOf()).toBe(waiting)
  })

  it('follows a switch to another player: new recorders for it, none left on the old one', async () => {
    listen(songOf(A, 'One'))
    await vi.advanceTimersByTimeAsync(20_000)
    await change(songOf(B, 'Two', { positionMs: 60_000 }))
    expect(recorderOf().startCalls).toEqual(['player:player.b'])
    expect(running()).toEqual(['player:player.b', 'player:player.b'])
    expect(finished.map((e) => [e.title, e.status])).toEqual([['One', 'ok']])
    expect(removeTempWav).toHaveBeenCalledTimes(1)
  })

  it('follows the same song from one player to another', async () => {
    listen(songOf(A, 'One'))
    await vi.advanceTimersByTimeAsync(20_000)
    await change(songOf(B, 'One'))
    expect(recorderOf().startCalls).toEqual(['player:player.b'])
  })

  it('follows two switches within a second', async () => {
    listen(songOf(A, 'One'))
    await vi.advanceTimersByTimeAsync(20_000)
    await change(songOf(B, 'Two'))
    await vi.advanceTimersByTimeAsync(300)
    await change(songOf(A, 'One', { positionMs: 20_000 }))
    expect(running()).toEqual(['player:player.a', 'player:player.a'])
  })

  it('waits on the other player when its song is loaded paused, and has its start', async () => {
    listen(songOf(A, 'One'))
    await vi.advanceTimersByTimeAsync(20_000)
    await change(songOf(B, 'Two', { isPlaying: false }))
    expect(running()).toEqual(['player:player.b'])
    const waiting = FakeRecorder.instances.find((r) => r.isRunning)
    await vi.advanceTimersByTimeAsync(5_000)
    gsmtc.currentTrack = songOf(B, 'Two')
    gsmtc.emit('playStateChanged', true)
    await flush()
    expect(recorderOf()).toBe(waiting)
  })

  it('does not wait for ever on another player whose song stays paused', async () => {
    listen(songOf(A, 'One'))
    await change(songOf(B, 'Two', { isPlaying: false }))
    await vi.advanceTimersByTimeAsync(TrackSplitter.WARM_IDLE_GRACE_MS + 100)
    expect(running()).toEqual([])
  })

  it.each(['trackMetadataUpdated', 'trackChanged'])(
    'does not put the title of another player on a recording that waits for its own (%s)',
    async (event) => {
      listen(songOf(A, 'One'))
      await vi.advanceTimersByTimeAsync(20_000)
      await change(songOf(A, '', { artist: '' }))
      expect(recorderOf().startCalls).toEqual(['player:player.a'])
      const other = songOf(B, 'Two')
      const prev = gsmtc.currentTrack
      gsmtc.currentTrack = other
      if (event === 'trackChanged') gsmtc.emit(event, prev, other)
      else gsmtc.emit(event, other)
      await flush()
      expect(recorderOf().startCalls).toEqual(['player:player.b'])
      expect(running()).toEqual(['player:player.b', 'player:player.b'])
    }
  )

  it('still gives a recording the late title of its own player', async () => {
    listen(songOf(A, 'One'))
    await vi.advanceTimersByTimeAsync(20_000)
    await change(songOf(A, '', { artist: '' }))
    const recorder = recorderOf()
    gsmtc.emit('trackMetadataUpdated', songOf(A, 'Two'))
    await flush()
    expect(recorderOf()).toBe(recorder)
  })

  it('records only the player chosen in Settings, and waits on that one', async () => {
    listen(songOf(B, 'Two'), { sessionFilter: A })
    expect(running()).toEqual(['player:player.a'])
    await change(songOf(A, 'One'))
    expect(recorderOf().startCalls).toEqual(['player:player.a'])
  })

  it('drops the waiting recorder when its player is closed, and starts one for the next', async () => {
    listen(songOf(A, 'One'))
    const waiting = FakeRecorder.instances.find((r) => r.isRunning && r !== recorderOf())!
    waiting.emit('player-closed')
    expect(waiting.isRunning).toBe(false)
    expect(recorderOf().isRunning).toBe(true)
    await vi.advanceTimersByTimeAsync(1_100)
    expect(running()).toHaveLength(2)
  })

  it('looks again only after a while when the player was not found', async () => {
    listen(songOf(A, 'One'))
    const waiting = FakeRecorder.instances.find((r) => r.isRunning && r !== recorderOf())!
    waiting.problem = 'Which one?'
    waiting.isRunning = false
    waiting.emit('stopped', 'C:\\tmp\\x.wav')
    await vi.advanceTimersByTimeAsync(TrackSplitter.PLAYER_RETRY_MS - 100)
    expect(running()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(200)
    expect(running()).toHaveLength(2)
  })

  describe('when another player plays while the first is paused', () => {
    const pause = async (): Promise<void> => {
      gsmtc.currentTrack = { ...gsmtc.currentTrack, isPlaying: false }
      gsmtc.emit('playStateChanged', false)
      await flush()
    }
    const plays = (...apps: string[]): void => {
      gsmtc.listSessions.mockResolvedValue([A, B].map((sourceAppId) => ({ sourceAppId, isPlaying: apps.includes(sourceAppId) })))
    }

    it('listens to it before Autotape moves on, so the start of its song is there', async () => {
      listen(songOf(A, 'One'))
      await vi.advanceTimersByTimeAsync(20_000)
      await pause()
      expect(running()).toEqual(['player:player.a'])
      await vi.advanceTimersByTimeAsync(1_900)
      plays(B)
      await vi.advanceTimersByTimeAsync(200)
      expect(running()).toEqual(['player:player.b'])
      const waiting = FakeRecorder.instances.find((r) => r.isRunning)
      await vi.advanceTimersByTimeAsync(3_000)
      await change(songOf(B, 'Two', { positionMs: 3_100 }))
      expect(recorderOf()).toBe(waiting)
      expect(finished.map((e) => e.title)).toEqual(['One'])
    })

    it('goes back to the first player when that one plays on', async () => {
      listen(songOf(A, 'One'))
      await vi.advanceTimersByTimeAsync(20_000)
      plays(B)
      await pause()
      gsmtc.currentTrack = songOf(A, 'One', { positionMs: 20_000 })
      gsmtc.emit('playStateChanged', true)
      await flush()
      expect(running()).toEqual(['player:player.a', 'player:player.a'])
    })

    it('drops an answer that comes after the first player plays on or listening ends', async () => {
      listen(songOf(A, 'One'))
      await vi.advanceTimersByTimeAsync(20_000)
      let answer: (s: Array<{ sourceAppId: string; isPlaying: boolean }>) => void = () => {}
      gsmtc.listSessions.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
      await pause()
      await splitter.stopListening()
      answer([{ sourceAppId: B, isPlaying: true }])
      await vi.advanceTimersByTimeAsync(1_000)
      expect(running()).toEqual([])
    })

    it('follows only a player that plays, and not the paused one from an old list', async () => {
      listen(songOf(A, 'One'))
      await vi.advanceTimersByTimeAsync(20_000)
      plays()
      await pause()
      await vi.advanceTimersByTimeAsync(600)
      expect(running()).toEqual(['player:player.a'])
      plays(A)
      await vi.advanceTimersByTimeAsync(600)
      expect(running()).toEqual(['player:player.a'])
      plays(B)
      await vi.advanceTimersByTimeAsync(600)
      expect(running()).toEqual(['player:player.b'])
    })

    it('keeps the start of a new song when the pause before it was reported late', async () => {
      listen(songOf(A, 'One'))
      await vi.advanceTimersByTimeAsync(60_000)
      await pause()
      await vi.advanceTimersByTimeAsync(200)
      // Began 1 s ago, so 0.8 s before the pause was heard of.
      await change(songOf(A, 'Two', { positionMs: 1_000 }))
      expect((splitter as unknown as { _trimSec: number })._trimSec).toBeCloseTo(59.45, 3)
    })

    it('corrects itself when the first list was an old one', async () => {
      listen(songOf(A, 'One'))
      await vi.advanceTimersByTimeAsync(20_000)
      gsmtc.listSessions.mockResolvedValueOnce([{ sourceAppId: 'Player.C', isPlaying: true }])
      plays(B)
      await pause()
      expect(running()).toEqual(['player:player.c'])
      await vi.advanceTimersByTimeAsync(600)
      expect(running()).toEqual(['player:player.b'])
      const count = FakeRecorder.instances.length
      await vi.advanceTimersByTimeAsync(2_000)
      expect(FakeRecorder.instances).toHaveLength(count)
    })

    it.each([
      ['with a title', 'Two'],
      ['before its title is known', '']
    ])('leaves the paused song out of one joined midway (%s), and says that its start is missing', async (_name, title) => {
      listen(songOf(A, 'One'), { deviceId: 'default' })
      await vi.advanceTimersByTimeAsync(60_000)
      await pause()
      await vi.advanceTimersByTimeAsync(5_000)
      await change(songOf(B, title, { positionMs: 90_000 }))
      const state = splitter as unknown as { _trimSec: number; _startedLateMs: number }
      expect(state._trimSec).toBe(60)
      expect(state._startedLateMs).toBe(85_000)
    })

    it.each([
      ['the first player plays on', () => gsmtc.emit('playStateChanged', true)],
      ['another song comes', () => gsmtc.emit('trackChanged', songOf(A, 'One'), gsmtc.currentTrack)]
    ])('stops looking when %s', async (_name, happen) => {
      listen(songOf(A, 'One'))
      await vi.advanceTimersByTimeAsync(20_000)
      await pause()
      gsmtc.currentTrack = songOf(A, 'Two')
      happen()
      await flush()
      const asked = gsmtc.listSessions.mock.calls.length
      await vi.advanceTimersByTimeAsync(3_000)
      expect(gsmtc.listSessions).toHaveBeenCalledTimes(asked)
    })

    it('stops looking after a while, and does not look for a chosen player or device', async () => {
      listen(songOf(A, 'One'))
      await vi.advanceTimersByTimeAsync(20_000)
      await pause()
      await vi.advanceTimersByTimeAsync(TrackSplitter.NEXT_PLAYER_LOOK_MS + 1_000)
      const asked = gsmtc.listSessions.mock.calls.length
      await vi.advanceTimersByTimeAsync(5_000)
      expect(gsmtc.listSessions).toHaveBeenCalledTimes(asked)
      await splitter.stopListening()
      for (const settings of [{ sessionFilter: A }, { deviceId: 'default' }]) {
        listen(songOf(A, 'One'), settings)
        await pause()
        expect(gsmtc.listSessions).not.toHaveBeenCalled()
        await splitter.stopListening()
      }
    })
  })

  it('tells the user why a song was not recorded', async () => {
    listen(songOf(A, 'One'))
    const phases: RecorderPhase[] = []
    splitter.on('phaseChanged', (p) => phases.push(p))
    const recorder = recorderOf()
    recorder.problem = 'Which one?'
    recorder.isRunning = false
    recorder.emit('stopped', 'C:\\tmp\\x.wav')
    expect(finished).toMatchObject([{ title: 'One', status: 'error', error: 'Which one?' }])
    expect(phases.at(-1)).toMatchObject({ phase: 'waiting', note: 'This song was not saved. Which one?' })
  })

  it('reports a song whose player is not known instead of recording something else', async () => {
    listen(songOf('', 'One'))
    expect(running()).toEqual([])
    expect(finished).toMatchObject([{ title: 'One', status: 'error' }])
  })

  it('takes the next song from a device or player chosen meanwhile', async () => {
    listen(songOf(A, 'One'), { deviceId: 'default' })
    expect(running()).toEqual(['default', 'default'])
    splitter.updateSettings({ deviceId: 'player' })
    expect(running()).toEqual(['default', 'player:player.a'])
    const waiting = FakeRecorder.instances.filter((r) => r.isRunning).at(-1)
    await change(songOf(A, 'Two'))
    expect(recorderOf()).toBe(waiting)
  })

  it('leaves the waiting recorder alone when a setting changes that is not about the sound', () => {
    listen(songOf(A, 'One'))
    const before = FakeRecorder.instances.length
    splitter.updateSettings({ bitrate: 128, deviceId: 'player' })
    expect(FakeRecorder.instances).toHaveLength(before)
  })

  it('does not keep the waiting recorder longer because a setting changes during a pause', async () => {
    listen(songOf(A, 'One'))
    await vi.advanceTimersByTimeAsync(20_000)
    gsmtc.currentTrack = songOf(A, 'One', { isPlaying: false })
    gsmtc.emit('playStateChanged', false)
    await vi.advanceTimersByTimeAsync(TrackSplitter.WARM_IDLE_GRACE_MS - 5_000)
    expect(running()).toHaveLength(1)
    splitter.updateSettings({ bitrate: 128 })
    await vi.advanceTimersByTimeAsync(6_000)
    expect(running()).toEqual([])
  })
})

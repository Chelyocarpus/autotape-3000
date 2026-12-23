import { EventEmitter } from 'events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { isPackaged: false }
}))

const spawnMock = vi.fn()

vi.mock('child_process', () => {
  const spawn = (...args: unknown[]) => spawnMock(...args)
  return { execFile: vi.fn(), spawn, ChildProcess: class {}, default: { execFile: vi.fn(), spawn } }
})

/** Captures the 'line' callback GsmtcService registers for the helper's stdout, so tests
 *  can feed it JSON lines the way the real GsmtcHelper.exe stdout would, without a live
 *  child process. Keyed off the fake stdout/stderr streams' `__stream` tag below so the
 *  two readline interfaces GsmtcService now creates (stdout for track data, stderr for
 *  diagnostic logging) don't clobber each other's captured handler. */
let latestLineHandler: ((line: string) => void) | null = null
let latestStderrLineHandler: ((line: string) => void) | null = null

vi.mock('readline', () => {
  const createInterface = ({ input }: { input?: { __stream?: string } } = {}) => {
    const iface = {
      on: (event: string, cb: (line: string) => void) => {
        if (event === 'line') {
          if (input?.__stream === 'stderr') latestStderrLineHandler = cb
          else latestLineHandler = cb
        }
        return iface
      },
      close: vi.fn()
    }
    return iface
  }
  return { createInterface, default: { createInterface } }
})

import { GsmtcService, isLikelyNextTrack, tracksEqual, type GsmtcTrack } from '../GsmtcService'

/** Fake ChildProcess covering exactly what GsmtcService._spawnLoop() touches. */
class FakeChildProcess extends EventEmitter {
  stdout = Object.assign(new EventEmitter(), { __stream: 'stdout' as const })
  stderr = Object.assign(new EventEmitter(), { __stream: 'stderr' as const })
  /** What the app writes to the helper: one JSON command per line. */
  stdin = Object.assign(new EventEmitter(), {
    destroyed: false,
    writable: true,
    write: vi.fn((_data: string, cb?: (err?: Error | null) => void) => {
      cb?.(null)
      return true
    })
  })
  kill = vi.fn()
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

describe('tracksEqual', () => {
  it('is true when artist/title/album/source all match', () => {
    expect(tracksEqual(track(), track())).toBe(true)
  })

  it('ignores positionMs and isPlaying', () => {
    expect(tracksEqual(track({ positionMs: 50_000, isPlaying: false }), track())).toBe(true)
  })

  it('is false when title differs', () => {
    expect(tracksEqual(track(), track({ title: 'Other' }))).toBe(false)
  })

  it('treats missing sourceAppId as equal to empty string', () => {
    expect(tracksEqual(track({ sourceAppId: undefined }), track({ sourceAppId: '' }))).toBe(true)
  })
})

describe('isLikelyNextTrack', () => {
  it('is false across different sources even if position resets', () => {
    const prev = track({ sourceAppId: 'Spotify.exe', positionMs: 180_000 })
    const next = track({ sourceAppId: 'Chrome.exe', positionMs: 0 })
    expect(isLikelyNextTrack(prev, next)).toBe(false)
  })

  it('is false when playback is paused on either side', () => {
    const prev = track({ positionMs: 180_000, isPlaying: false })
    const next = track({ positionMs: 0, isPlaying: true })
    expect(isLikelyNextTrack(prev, next)).toBe(false)
  })

  it('detects a near-zero position reset after the track had been playing for a while', () => {
    // This is the "song skipped, metadata hasn't arrived yet" case the
    // sentinel/pending-metadata state machine in GsmtcService depends on.
    const prev = track({ positionMs: 4_000 })
    const next = track({ positionMs: 200 })
    expect(isLikelyNextTrack(prev, next)).toBe(true)
  })

  it('does not treat a near-zero position as a reset if the previous track had barely started', () => {
    const prev = track({ positionMs: 1_000 })
    const next = track({ positionMs: 200 })
    expect(isLikelyNextTrack(prev, next)).toBe(false)
  })

  it('detects a large backward jump for a mid-song skip', () => {
    const prev = track({ positionMs: 120_000 })
    const next = track({ positionMs: 30_000 })
    expect(isLikelyNextTrack(prev, next)).toBe(true)
  })

  it('does not flag normal forward playback progress as a new track', () => {
    const prev = track({ positionMs: 30_000 })
    const next = track({ positionMs: 31_000 })
    expect(isLikelyNextTrack(prev, next)).toBe(false)
  })

  it('does not flag a small backward seek (user scrubbing) as a new track', () => {
    const prev = track({ positionMs: 60_000 })
    const next = track({ positionMs: 58_000 })
    expect(isLikelyNextTrack(prev, next)).toBe(false)
  })
})

describe('GsmtcService sentinel position', () => {
  beforeEach(() => {
    spawnMock.mockReset()
    spawnMock.mockImplementation(() => new FakeChildProcess())
    latestLineHandler = null
  })

  /**
   * Reproduces a real bug: the position-reset sentinel emitted while a new
   * track's title is still pending previously hardcoded positionMs to 0
   * (from EMPTY_TRACK) instead of passing through the poll's actual reset
   * position. TrackSplitter uses that value to compute how much
   * warm-recorder pre-roll to trim, so discarding it made every such
   * recording trim a bit too much off the real start of the song.
   */
  it('carries the real reset position through the sentinel trackChanged event, not a hardcoded 0', () => {
    const service = new GsmtcService()
    const trackChanged = vi.fn()
    service.on('trackChanged', trackChanged)
    service.start()

    // First poll: an ordinary, already-playing track establishes _currentTrack.
    latestLineHandler!(JSON.stringify(track({ positionMs: 180_000, isPlaying: true })))

    // Second poll: same (stale) title/artist but position has reset near-zero —
    // the real-world case where GSMTC's position updates before its metadata does.
    latestLineHandler!(JSON.stringify(track({ positionMs: 220, isPlaying: true })))

    expect(trackChanged).toHaveBeenCalledTimes(2)
    const sentinel = trackChanged.mock.calls[1][1] as GsmtcTrack
    expect(sentinel.title).toBe('')
    expect(sentinel.positionMs).toBe(220)
  })
})

describe('GsmtcService display preview while metadata is pending', () => {
  beforeEach(() => {
    spawnMock.mockReset()
    spawnMock.mockImplementation(() => new FakeChildProcess())
    latestLineHandler = null
  })

  function startWithSentinel() {
    const service = new GsmtcService()
    const display = vi.fn()
    const metadata = vi.fn()
    service.on('trackDisplayUpdated', display)
    service.on('trackMetadataUpdated', metadata)
    service.start()
    // Poll 1: a song that has been playing for a while, with cover art already known.
    latestLineHandler!(
      JSON.stringify(track({ positionMs: 180_000, albumArtFile: 'C:\\art\\cover.jpg', albumArtMime: 'image/jpeg' }))
    )
    // Poll 2: position resets, metadata still the same -> sentinel, now waiting.
    latestLineHandler!(JSON.stringify(track({ positionMs: 220 })))
    return { service, display, metadata }
  }

  it('shows a repeated song right away instead of waiting out the timeout', () => {
    const { display, metadata } = startWithSentinel()

    // Poll 3: the same song repeating, so the title never changes.
    latestLineHandler!(JSON.stringify(track({ positionMs: 1_000 })))

    expect(display).toHaveBeenCalledTimes(1)
    expect(display.mock.calls[0][0]).toMatchObject({ title: 'Title', artist: 'Artist', isPlaying: true })
    // The recorder is told nothing yet: it still waits to see whether the metadata changes.
    expect(metadata).not.toHaveBeenCalled()
  })

  it('keeps the cover art of the matching pre-reset track', () => {
    const { display } = startWithSentinel()
    latestLineHandler!(JSON.stringify(track({ positionMs: 1_000 })))
    expect(display.mock.calls[0][0]).toMatchObject({ albumArtFile: 'C:\\art\\cover.jpg', albumArtMime: 'image/jpeg' })
  })

  it('sends the preview once per wait, not on every poll', () => {
    const { display } = startWithSentinel()
    latestLineHandler!(JSON.stringify(track({ positionMs: 1_000 })))
    latestLineHandler!(JSON.stringify(track({ positionMs: 2_000 })))
    latestLineHandler!(JSON.stringify(track({ positionMs: 3_000 })))
    expect(display).toHaveBeenCalledTimes(1)
  })

  it('sends no preview when the poll has no title yet', () => {
    const { display } = startWithSentinel()
    latestLineHandler!(JSON.stringify(track({ title: '', artist: '', album: '', positionMs: 1_000 })))
    expect(display).not.toHaveBeenCalled()
  })

  it('sends no preview when playback has stopped during the wait', () => {
    const { display } = startWithSentinel()
    latestLineHandler!(JSON.stringify(track({ positionMs: 1_000, isPlaying: false })))
    expect(display).not.toHaveBeenCalled()
  })

  it('sends the real metadata, not a preview, when a different song arrives', () => {
    const { display, metadata } = startWithSentinel()
    latestLineHandler!(JSON.stringify(track({ title: 'Next Song', artist: 'Other', positionMs: 1_000 })))
    expect(display).not.toHaveBeenCalled()
    expect(metadata).toHaveBeenCalledTimes(1)
    expect(metadata.mock.calls[0][0]).toMatchObject({ title: 'Next Song' })
  })

  it('sends a preview again for the next wait', () => {
    const { display } = startWithSentinel()
    latestLineHandler!(JSON.stringify(track({ positionMs: 1_000 })))
    // Let the wait end by timeout (30 polls), then play on and reset again.
    for (let i = 0; i < 30; i++) latestLineHandler!(JSON.stringify(track({ positionMs: 2_000 + i * 500 })))
    latestLineHandler!(JSON.stringify(track({ positionMs: 20_000 })))
    latestLineHandler!(JSON.stringify(track({ positionMs: 100 })))
    latestLineHandler!(JSON.stringify(track({ positionMs: 1_000 })))
    expect(display.mock.calls.length).toBeGreaterThanOrEqual(2)
  })
})

describe('GsmtcService helper process spawn', () => {
  beforeEach(() => {
    spawnMock.mockReset()
    spawnMock.mockImplementation(() => new FakeChildProcess())
  })

  /**
   * Locks in the process-spawn contract GsmtcService relies on after the migration from
   * spawning `powershell.exe gsmtc_loop.ps1` to spawning the compiled GsmtcHelper.exe
   * directly. A future change that silently reverts to the old shape (wrong exe, missing
   * the source-filter arg, or dropped process options) would otherwise only surface as a
   * runtime GSMTC failure, not a test failure.
   */
  it('spawns GsmtcHelper.exe with the default source filter and expected process options', () => {
    const service = new GsmtcService()
    service.start()

    expect(spawnMock).toHaveBeenCalledTimes(1)
    const [command, args, options] = spawnMock.mock.calls[0] as [string, string[], Record<string, unknown>]

    expect(command).toContain('GsmtcHelper.exe')
    expect(args).toEqual(['auto'])
    expect(options).toMatchObject({
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
  })

  /**
   * The compiled helper logs its own caught exceptions to stderr rather than swallowing
   * them silently, specifically so real-world "GSMTC stopped updating" reports are
   * diagnosable from the app's own log. That only has value if GsmtcService actually
   * captures and surfaces that stderr instead of discarding it.
   */
  it('forwards the helper stderr output into the app log', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const service = new GsmtcService()
      service.start()

      expect(latestStderrLineHandler).not.toBeNull()
      latestStderrLineHandler!('[GsmtcHelper] ResyncAsync: COMException: The RPC server is unavailable.')

      const logged = logSpy.mock.calls.map((call) => String(call[0])).join('\n')
      expect(logged).toContain('[GsmtcHelper] ResyncAsync: COMException')
    } finally {
      logSpy.mockRestore()
    }
  })

  it('passes the active source filter through to the helper on setSourceFilter()', () => {
    const service = new GsmtcService()
    service.start()
    spawnMock.mockClear()

    service.setSourceFilter('Spotify.exe')

    expect(spawnMock).toHaveBeenCalledTimes(1)
    const [command, args] = spawnMock.mock.calls[0] as [string, string[]]
    expect(command).toContain('GsmtcHelper.exe')
    expect(args).toEqual(['Spotify.exe'])
  })
})

describe('GsmtcService restart backoff', () => {
  beforeEach(() => {
    spawnMock.mockReset()
    spawnMock.mockImplementation(() => new FakeChildProcess())
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  /** Mirrors GsmtcService's own backoff formula. Advancing by exactly this much (rather
   *  than some larger blanket amount) matters: fake timers move Date.now() forward by
   *  the full requested advance regardless of when the pending timer actually fires, so
   *  over-advancing would make the next spawn's run look "healthy" and reset the streak. */
  function backoffDelayForFailureCount(failureCount: number): number {
    return Math.min(1_000 * 2 ** (failureCount - 1), 30_000)
  }

  /** Immediately fails the most recently spawned process (0ms uptime) and advances the
   *  clock by exactly the expected backoff delay so the next spawn happens. */
  function failLatestProcessAndAdvance(failureCount: number): void {
    const latest = spawnMock.mock.results[spawnMock.mock.results.length - 1].value as FakeChildProcess
    latest.emit('exit')
    vi.advanceTimersByTime(backoffDelayForFailureCount(failureCount))
  }

  it('marks isFailed and stops retrying after MAX_CONSECUTIVE_FAILURES immediate-exit restarts', () => {
    const service = new GsmtcService()
    const errorHandler = vi.fn()
    service.on('error', errorHandler)

    service.start()
    expect(spawnMock).toHaveBeenCalledTimes(1)

    // 9 failures back off and respawn; the 10th gives up instead of scheduling another.
    for (let i = 1; i <= 9; i++) {
      failLatestProcessAndAdvance(i)
    }
    expect(spawnMock).toHaveBeenCalledTimes(10)
    expect(service.isFailed).toBe(false)

    const latest = spawnMock.mock.results[spawnMock.mock.results.length - 1].value as FakeChildProcess
    latest.emit('exit')

    expect(service.isFailed).toBe(true)
    expect(errorHandler).toHaveBeenCalledTimes(1)

    // No further spawn should be scheduled once given up.
    vi.advanceTimersByTime(60_000)
    expect(spawnMock).toHaveBeenCalledTimes(10)
  })

  it('clears isFailed when start() is called again after giving up', () => {
    const service = new GsmtcService()
    service.on('error', () => {})
    service.start()
    for (let i = 1; i <= 10; i++) {
      failLatestProcessAndAdvance(i)
    }
    expect(service.isFailed).toBe(true)

    service.start()
    expect(service.isFailed).toBe(false)
    expect(spawnMock).toHaveBeenCalledTimes(11)
  })
})


describe('GsmtcService position estimate', () => {
  beforeEach(() => {
    spawnMock.mockReset()
    spawnMock.mockImplementation(() => new FakeChildProcess())
    latestLineHandler = null
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
  })
  afterEach(() => vi.useRealTimers())

  const line = (t: Partial<GsmtcTrack>): string => JSON.stringify(track(t))

  it('is null before the helper has said anything', () => {
    const svc = new GsmtcService()
    svc.start()
    expect(svc.estimatePositionMs()).toBeNull()
  })

  it('adds the time since the last line while playing, even though currentTrack was never updated', () => {
    const svc = new GsmtcService()
    svc.start()
    latestLineHandler!(line({ positionMs: 0 })) // the song starts
    latestLineHandler!(line({ positionMs: 30_000 })) // a timeline event, same song: currentTrack is not updated
    expect(svc.currentTrack.positionMs).toBe(0)
    vi.advanceTimersByTime(60_000)
    expect(svc.estimatePositionMs()).toBe(90_000)
  })

  it('does not advance while paused', () => {
    const svc = new GsmtcService()
    svc.start()
    latestLineHandler!(line({ positionMs: 42_000, isPlaying: false }))
    vi.advanceTimersByTime(60_000)
    expect(svc.estimatePositionMs()).toBe(42_000)
  })

  it('is held at the song length', () => {
    const svc = new GsmtcService()
    svc.start()
    latestLineHandler!(line({ positionMs: 200_000, durationMs: 240_000 }))
    vi.advanceTimersByTime(600_000)
    expect(svc.estimatePositionMs()).toBe(240_000)
  })

  it('is forgotten when the helper that reported it exits', () => {
    const svc = new GsmtcService()
    svc.start()
    latestLineHandler!(line({ positionMs: 5_000 }))
    const proc = spawnMock.mock.results[0].value as FakeChildProcess
    proc.emit('exit')
    expect(svc.estimatePositionMs()).toBeNull()
    svc.stop()
  })
})

describe('GsmtcService commands to the helper', () => {
  let svc: GsmtcService
  let proc: FakeChildProcess

  beforeEach(() => {
    spawnMock.mockReset()
    spawnMock.mockImplementation(() => new FakeChildProcess())
    latestLineHandler = null
    vi.useFakeTimers()
    svc = new GsmtcService()
    svc.start()
    proc = spawnMock.mock.results[0].value as FakeChildProcess
  })
  afterEach(() => {
    svc.stop()
    vi.useRealTimers()
  })

  const sent = (): Array<Record<string, unknown>> =>
    proc.stdin.write.mock.calls.map((c) => JSON.parse(String(c[0]).trim()))

  it('writes a snapshot command as one JSON line and resolves with the track from its reply', async () => {
    const pending = svc.snapshot()
    expect(proc.stdin.write.mock.calls[0][0]).toMatch(/\n$/)
    const [cmd] = sent()
    expect(cmd).toMatchObject({ cmd: 'snapshot' })
    latestLineHandler!(JSON.stringify({ reply: cmd.id, ok: true, reason: null, track: track({ positionMs: 77_000 }) }))
    await expect(pending).resolves.toMatchObject({ positionMs: 77_000 })
  })

  it('a reply line is never taken for a track', async () => {
    const changed = vi.fn()
    svc.on('trackChanged', changed)
    const pending = svc.snapshot()
    latestLineHandler!(JSON.stringify({ reply: sent()[0].id, ok: true, reason: null, track: track({ title: 'Other' }) }))
    await pending
    expect(changed).not.toHaveBeenCalled()
    expect(svc.currentTrack.title).toBe('')
  })

  it('gives up after the timeout, resolving null instead of waiting forever', async () => {
    const pending = svc.snapshot(1_000)
    await vi.advanceTimersByTimeAsync(1_001)
    await expect(pending).resolves.toBeNull()
  })

  it('a reply after the timeout is ignored, and does not settle a later command', async () => {
    const first = svc.snapshot(500)
    const staleId = sent()[0].id
    await vi.advanceTimersByTimeAsync(600)
    await expect(first).resolves.toBeNull()

    const second = svc.snapshot(5_000)
    const secondId = sent()[1].id
    let settled = false
    void second.then(() => { settled = true })
    latestLineHandler!(JSON.stringify({ reply: staleId, ok: true, reason: null, track: track({ positionMs: 111 }) }))
    await Promise.resolve()
    expect(settled).toBe(false)
    latestLineHandler!(JSON.stringify({ reply: secondId, ok: true, reason: null, track: track({ positionMs: 222 }) }))
    await expect(second).resolves.toMatchObject({ positionMs: 222 })
  })

  it('seekToStart names the song it is meant for and asks for position 0', async () => {
    const pending = svc.seekToStart(track({ title: 'Long Song', artist: 'Band' }))
    expect(sent()[0]).toMatchObject({ cmd: 'seek', positionMs: 0, title: 'Long Song', artist: 'Band' })
    latestLineHandler!(JSON.stringify({ reply: sent()[0].id, ok: false, reason: 'track-changed', track: null }))
    await expect(pending).resolves.toMatchObject({ ok: false, reason: 'track-changed' })
  })

  it('a timeout is reported as "timeout", not as a refusal', async () => {
    const pending = svc.seekToStart(track(), 800)
    await vi.advanceTimersByTimeAsync(900)
    await expect(pending).resolves.toMatchObject({ ok: false, reason: 'timeout' })
  })

  it('settles what is waiting when the helper exits', async () => {
    const pending = svc.snapshot(5_000)
    proc.emit('exit')
    await expect(pending).resolves.toBeNull()
  })

  it('answers "helper-unavailable" with no helper running', async () => {
    svc.stop()
    await expect(svc.seekToStart(track())).resolves.toMatchObject({ ok: false, reason: 'helper-unavailable' })
  })

  it('answers "helper-unavailable" when the write fails', async () => {
    proc.stdin.write.mockImplementationOnce((_d: string, cb?: (err?: Error | null) => void) => {
      cb?.(new Error('EPIPE'))
      return false
    })
    await expect(svc.seekToStart(track())).resolves.toMatchObject({ ok: false, reason: 'helper-unavailable' })
  })

  it('does not let an error on the helper\'s stdin become an uncaught exception', () => {
    expect(proc.stdin.listenerCount('error')).toBeGreaterThan(0)
    expect(() => proc.stdin.emit('error', new Error('EPIPE'))).not.toThrow()
  })

  it('refuses to queue more than eight commands', async () => {
    const waiting = Array.from({ length: 8 }, () => svc.snapshot(5_000))
    await expect(svc.snapshot(5_000)).resolves.toBeNull()
    expect(proc.stdin.write).toHaveBeenCalledTimes(8)
    await vi.advanceTimersByTimeAsync(5_001)
    await Promise.all(waiting)
  })

  it('a new helper process after a source change gets its own commands, unaffected by the old one exiting', async () => {
    svc.setSourceFilter('Other.exe')
    const newProc = spawnMock.mock.results[1].value as FakeChildProcess
    const pending = svc.snapshot(5_000)
    proc.emit('exit') // the old helper's exit arrives late
    expect(newProc.stdin.write).toHaveBeenCalledTimes(1)
    const id = JSON.parse(String(newProc.stdin.write.mock.calls[0][0]).trim()).id
    latestLineHandler!(JSON.stringify({ reply: id, ok: true, reason: null, track: track({ positionMs: 5 }) }))
    await expect(pending).resolves.toMatchObject({ positionMs: 5 })
  })
})

describe('GsmtcService helper replaced by a source change', () => {
  beforeEach(() => {
    spawnMock.mockReset()
    spawnMock.mockImplementation(() => new FakeChildProcess())
    latestLineHandler = null
    vi.useFakeTimers()
  })
  afterEach(() => vi.useRealTimers())

  it('does not start a third helper when the replaced one finally exits', async () => {
    const svc = new GsmtcService()
    svc.start()
    const oldProc = spawnMock.mock.results[0].value as FakeChildProcess
    svc.setSourceFilter('Other.exe')
    expect(spawnMock).toHaveBeenCalledTimes(2)
    oldProc.emit('exit') // the killed helper's exit arrives after the new one is already running
    await vi.advanceTimersByTimeAsync(120_000)
    expect(spawnMock).toHaveBeenCalledTimes(2)
    svc.stop()
  })

  it('ignores what a replaced helper still had buffered', () => {
    const svc = new GsmtcService()
    const changed = vi.fn()
    svc.on('trackChanged', changed)
    svc.start()
    const oldLineHandler = latestLineHandler!
    svc.setSourceFilter('Other.exe')
    oldLineHandler(JSON.stringify(track({ title: 'From the old source', positionMs: 5_000 })))
    expect(changed).not.toHaveBeenCalled()
    expect(svc.currentTrack.title).not.toBe('From the old source')
    expect(svc.estimatePositionMs()).toBeNull()
    // The new helper's lines still count.
    latestLineHandler!(JSON.stringify(track({ title: 'From the new source' })))
    expect(svc.currentTrack.title).toBe('From the new source')
    svc.stop()
  })

  it('still restarts the current helper when it is the one that exits', async () => {
    const svc = new GsmtcService()
    svc.start()
    svc.setSourceFilter('Other.exe')
    const current = spawnMock.mock.results[1].value as FakeChildProcess
    current.emit('exit')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(spawnMock).toHaveBeenCalledTimes(3)
    svc.stop()
  })

  it('a clearExpectedRestart() from an older restart does not end a newer one', () => {
    const svc = new GsmtcService()
    const first = svc.expectRestart(5_000)
    const second = svc.expectRestart(5_000)
    svc.clearExpectedRestart(first)
    expect(svc.isExpectingRestart()).toBe(true)
    svc.clearExpectedRestart(second)
    expect(svc.isExpectingRestart()).toBe(false)
  })
})

describe('GsmtcService jump back to the start that this app asked for', () => {
  beforeEach(() => {
    spawnMock.mockReset()
    spawnMock.mockImplementation(() => new FakeChildProcess())
    latestLineHandler = null
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
  })
  afterEach(() => vi.useRealTimers())

  const line = (t: Partial<GsmtcTrack>): string => JSON.stringify(track(t))

  // The player was already 1:00 in when the app first heard of the song, so a jump back to
  // 0:00 looks like a skip or repeat to the generic position-reset detection.
  function startedMidSong(): { svc: GsmtcService; changed: ReturnType<typeof vi.fn> } {
    const svc = new GsmtcService()
    const changed = vi.fn()
    svc.on('trackChanged', changed)
    svc.start()
    latestLineHandler!(line({ positionMs: 60_000 }))
    changed.mockClear()
    return { svc, changed }
  }

  it('without a heads-up, such a jump is reported as a track change (the sentinel path)', () => {
    const { changed } = startedMidSong()
    latestLineHandler!(line({ positionMs: 100 }))
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('with expectRestart(), the jump is not a track change and the position is updated', () => {
    const { svc, changed } = startedMidSong()
    svc.expectRestart(5_000)
    latestLineHandler!(line({ positionMs: 100 }))
    expect(changed).not.toHaveBeenCalled()
    expect(svc.currentTrack.positionMs).toBe(100)
    // ...and the next ordinary updates carry on as before.
    latestLineHandler!(line({ positionMs: 1_100 }))
    expect(changed).not.toHaveBeenCalled()
  })

  it('the window ends by itself: a real repeat afterwards is reported again', () => {
    const { svc, changed } = startedMidSong()
    svc.expectRestart(5_000)
    vi.advanceTimersByTime(5_001)
    latestLineHandler!(line({ positionMs: 100 }))
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('clearExpectedRestart() ends the window early', () => {
    const { svc, changed } = startedMidSong()
    svc.expectRestart(5_000)
    svc.clearExpectedRestart()
    latestLineHandler!(line({ positionMs: 100 }))
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('caps the window, so a bad value cannot leave real repeats ignored for long', () => {
    const { svc, changed } = startedMidSong()
    svc.expectRestart(Number.MAX_SAFE_INTEGER)
    vi.advanceTimersByTime(10_001)
    latestLineHandler!(line({ positionMs: 100 }))
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('a different song during the window is still a track change', () => {
    const { svc, changed } = startedMidSong()
    svc.expectRestart(5_000)
    latestLineHandler!(line({ title: 'Other', positionMs: 100 }))
    expect(changed).toHaveBeenCalledTimes(1)
  })
})

describe('GsmtcService telling a song that ran out from one changed by hand', () => {
  const LENGTH = 217_160
  const old = (overrides: Partial<GsmtcTrack> = {}): string =>
    JSON.stringify(track({ title: 'Old', durationMs: LENGTH, ...overrides }))
  const next = (overrides: Partial<GsmtcTrack> = {}): string =>
    JSON.stringify(track({ title: 'New', durationMs: 256_986, ...overrides }))

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    spawnMock.mockReset()
    spawnMock.mockImplementation(() => new FakeChildProcess())
    latestLineHandler = null
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.mocked(console.log).mockRestore()
  })

  /** The old song is playing, `leftMs` before its end; returns the `info` of every change from here on. */
  function playing(leftMs: number, overrides: Partial<GsmtcTrack> = {}): { svc: GsmtcService; ranOut: boolean[] } {
    const svc = new GsmtcService()
    svc.start()
    latestLineHandler!(old({ positionMs: LENGTH - leftMs, ...overrides }))
    const ranOut: boolean[] = []
    svc.on('trackChanged', (_old, _new, info) => ranOut.push(info.ranOut))
    return { svc, ranOut }
  }
  /** As the measured player does it: the position goes back first, the new title follows. */
  function changeSong(): void {
    latestLineHandler!(old({ positionMs: 27, durationMs: 256_986 }))
    vi.advanceTimersByTime(53)
    latestLineHandler!(old({ positionMs: 80, durationMs: 256_986 }))
    vi.advanceTimersByTime(79)
    latestLineHandler!(next({ positionMs: 158 }))
  }

  it('a song that reached its end has run out', () => {
    const { ranOut } = playing(4_500)
    vi.advanceTimersByTime(4_450)
    changeSong()
    expect(ranOut).toEqual([true])
  })

  it('so has one that ends 1.3 s short, as after a jump within the song', () => {
    const { ranOut } = playing(4_500)
    vi.advanceTimersByTime(3_200)
    changeSong()
    expect(ranOut).toEqual([true])
  })

  it('a song with minutes left was changed by hand', () => {
    const { ranOut } = playing(150_000)
    vi.advanceTimersByTime(4_000)
    changeSong()
    expect(ranOut).toEqual([false])
  })

  it('"next" pressed 2.5 s before the end is still by hand', () => {
    const { ranOut } = playing(6_500)
    vi.advanceTimersByTime(4_000)
    changeSong()
    expect(ranOut).toEqual([false])
  })

  it('is told apart when title and position change in one line', () => {
    const { ranOut } = playing(1_000)
    vi.advanceTimersByTime(950)
    latestLineHandler!(next({ positionMs: 40 }))
    expect(ranOut).toEqual([true])
  })

  it('claims nothing when the player gives no length', () => {
    const { ranOut } = playing(1_000, { durationMs: 0 })
    vi.advanceTimersByTime(950)
    changeSong()
    expect(ranOut).toEqual([false])
  })

  it('claims nothing when the new title comes while the position is still the old song', () => {
    const { ranOut } = playing(1_000)
    vi.advanceTimersByTime(500)
    latestLineHandler!(next({ positionMs: LENGTH - 500, durationMs: LENGTH }))
    expect(ranOut).toEqual([false])
  })

  it('does not count a paused song as playing on to its end', () => {
    const { ranOut } = playing(60_000, { isPlaying: false })
    vi.advanceTimersByTime(59_000)
    latestLineHandler!(next({ positionMs: 40 }))
    expect(ranOut).toEqual([false])
  })

  it('does not take a jump in one app for the start of a song in another', () => {
    const { svc } = playing(1_000)
    const infos: unknown[] = []
    svc.on('trackChanged', (_old, _new, info) => infos.push(info))
    vi.advanceTimersByTime(950)
    latestLineHandler!(old({ positionMs: 2, isPlaying: false })) // the queue ended
    vi.advanceTimersByTime(3_000)
    latestLineHandler!(next({ positionMs: 100, sourceAppId: 'Other.exe' }))
    expect(infos.at(-1)).toEqual({ ranOut: false, wentBackAt: null })
  })

  it('does not carry over to the next change: "next" right after a song ran out is by hand', () => {
    const { ranOut } = playing(1_000)
    vi.advanceTimersByTime(950)
    changeSong()
    vi.advanceTimersByTime(300)
    latestLineHandler!(JSON.stringify(track({ title: 'Third', positionMs: 20, durationMs: 180_000 })))
    expect(ranOut).toEqual([true, false])
  })

  it('tells when the position first went back, also when the player corrects it before the title', () => {
    const { svc } = playing(150_000)
    const seen: (number | null)[] = []
    svc.on('trackChanged', (_old, _new, info) => seen.push(info.wentBackAt))
    vi.advanceTimersByTime(683)
    const jumpedAt = Date.now() - 2
    // As logged: 2 ms, 63 ms, then corrected to 36 ms, and only then the new title.
    latestLineHandler!(old({ positionMs: 2 }))
    vi.advanceTimersByTime(82)
    latestLineHandler!(old({ positionMs: 63 }))
    vi.advanceTimersByTime(167)
    latestLineHandler!(old({ positionMs: 36 }))
    vi.advanceTimersByTime(242)
    latestLineHandler!(next({ positionMs: 279 }))
    expect(seen).toEqual([jumpedAt])
  })

  it('has no such moment when the position never went back', () => {
    const { svc } = playing(150_000)
    const seen: (number | null)[] = []
    svc.on('trackChanged', (_old, _new, info) => seen.push(info.wentBackAt))
    latestLineHandler!(next({ positionMs: LENGTH - 150_000 }))
    expect(seen).toEqual([null])
  })

  it('forgets a jump to the start that no new title followed', () => {
    const { ranOut } = playing(1_000, { positionMs: 2_500, durationMs: 3_000 })
    latestLineHandler!(old({ positionMs: 0 }))
    vi.advanceTimersByTime(6_000)
    latestLineHandler!(next({ positionMs: 5_900 }))
    expect(ranOut.at(-1)).toBe(false)
  })

  it('sees the position go back in an answer to a question, not only in a line', async () => {
    const { svc, ranOut } = playing(1_000)
    vi.advanceTimersByTime(950)
    const asked = svc.snapshot()
    latestLineHandler!(JSON.stringify({ reply: 1, ok: true, track: JSON.parse(old({ positionMs: 30, durationMs: 256_986 })) }))
    await asked
    latestLineHandler!(next({ positionMs: 40 }))
    expect(ranOut).toEqual([true])
  })

  it('does not mix two apps: a song starting in another player did not end this one', () => {
    const { ranOut } = playing(1_000)
    vi.advanceTimersByTime(500)
    latestLineHandler!(next({ positionMs: 40, sourceAppId: 'Other.exe' }))
    expect(ranOut).toEqual([false])
  })
})

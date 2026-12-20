import { isAbsolute } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { logError, logWarn } from '../log'

const BUNDLED = 'C:\\bundled\\ffmpeg.exe'
const SYSTEM = 'C:\\tools\\ffmpeg.exe'

const spawnSyncMock = vi.fn()
const execFileMock = vi.fn()
const existsSyncMock = vi.fn()

// Node built-ins need a `default` export in the mock too, or vitest's ESM interop throws.
vi.mock('child_process', () => {
  const api = {
    spawnSync: (...args: unknown[]) => spawnSyncMock(...args),
    execFile: (...args: unknown[]) => execFileMock(...args)
  }
  return { ...api, default: api }
})
vi.mock('fs', () => {
  const api = { existsSync: (p: string) => existsSyncMock(p), realpathSync: (p: string) => p }
  return { ...api, default: api }
})
vi.mock('electron', () => ({ app: { isPackaged: false } }))
// The export is mutable so a test can simulate ffmpeg-static returning null (no binary for this platform).
const ffmpegStaticState = vi.hoisted(() => ({ path: 'C:\\bundled\\ffmpeg.exe' as string | null }))
vi.mock('ffmpeg-static', () => ({
  get default() {
    return ffmpegStaticState.path
  }
}))
vi.mock('../log', () => ({ log: vi.fn(), logWarn: vi.fn(), logError: vi.fn(), logDebug: vi.fn() }))

type ExecCb = (err: Error | null, stdout: string, stderr: string) => void

/**
 * Program execFile: each call is answered by `respond(command, args)` after `delayMs`.
 * `killed: true` makes the error look like one from Node's timeout, which kills the child.
 */
function stubExec(
  respond: (cmd: string, args: string[]) => { err?: string; killed?: boolean; stdout?: string },
  delayMs = 0
) {
  execFileMock.mockImplementation((cmd: string, args: string[], _opts: unknown, cb: ExecCb) => {
    const r = respond(String(cmd), args)
    const err = r.err ? Object.assign(new Error(r.err), r.killed ? { killed: true, signal: 'SIGTERM' } : {}) : null
    setTimeout(() => cb(err, r.stdout ?? '', ''), delayMs)
  })
}

async function load() {
  vi.resetModules()
  return await import('../FfmpegResolver')
}

describe('FfmpegResolver', () => {
  beforeEach(() => {
    spawnSyncMock.mockReset()
    execFileMock.mockReset()
    existsSyncMock.mockReset()
    existsSyncMock.mockReturnValue(true)
    ffmpegStaticState.path = BUNDLED
  })

  it('getFfmpegPath never blocks on a process when the bundled binary exists', async () => {
    stubExec(() => ({ stdout: 'ffmpeg version' }))
    const r = await load()

    expect(r.getFfmpegPath()).toBe(BUNDLED)
    // The old version ran a synchronous probe here and could hold the main thread for seconds.
    expect(spawnSyncMock).not.toHaveBeenCalled()
    await r.resolveFfmpegPath() // let the background check settle
  })

  it('verifies the bundled binary in the background and keeps it when it works', async () => {
    stubExec(() => ({ stdout: 'ffmpeg version' }))
    const r = await load()

    await expect(r.resolveFfmpegPath()).resolves.toBe(BUNDLED)
    expect(r.getFfmpegPath()).toBe(BUNDLED)
    expect(spawnSyncMock).not.toHaveBeenCalled()
  })

  it('falls back to a working system ffmpeg when the bundled one cannot run', async () => {
    stubExec((cmd) => {
      if (cmd.includes('bundled')) return { err: 'spawn EFTYPE' }
      if (cmd.includes('where')) return { stdout: `${SYSTEM}\r\nC:\\other\\ffmpeg.exe\r\n` }
      return { stdout: 'ffmpeg version' } // the system candidate's own probe
    })
    const r = await load()

    // Optimistic answer first, then the corrected one once the check finishes.
    expect(r.getFfmpegPath()).toBe(BUNDLED)
    await expect(r.resolveFfmpegPath()).resolves.toBe(SYSTEM)
    expect(r.getFfmpegPath()).toBe(SYSTEM)
  })

  it('resolves to the bundled path (never rejects) when nothing works', async () => {
    stubExec(() => ({ err: 'nope' }))
    const r = await load()
    await expect(r.resolveFfmpegPath()).resolves.toBe(BUNDLED)
  })

  it('shares one in-flight detection between concurrent callers', async () => {
    stubExec(() => ({ stdout: 'ffmpeg version' }), 10)
    const r = await load()

    const results = await Promise.all([r.resolveFfmpegPath(), r.resolveFfmpegPath(), r.resolveFfmpegPath()])
    expect(results).toEqual([BUNDLED, BUNDLED, BUNDLED])
    expect(execFileMock).toHaveBeenCalledTimes(1) // one probe, not three
  })

  it('a user override wins immediately and is never probed', async () => {
    const r = await load()
    r.setFfmpegOverride('D:\\mine\\ffmpeg.exe')

    expect(r.getFfmpegPath()).toBe('D:\\mine\\ffmpeg.exe')
    await expect(r.resolveFfmpegPath()).resolves.toBe('D:\\mine\\ffmpeg.exe')
    expect(execFileMock).not.toHaveBeenCalled()
    expect(spawnSyncMock).not.toHaveBeenCalled()
  })

  it('a detection that finishes after the override changed is discarded, not cached', async () => {
    stubExec(() => ({ stdout: 'ffmpeg version' }), 20)
    const r = await load()

    const pending = r.resolveFfmpegPath() // starts detecting the bundled binary
    r.setFfmpegOverride('D:\\mine\\ffmpeg.exe') // user sets a path while it's in flight
    // The stale result yields to the override ...
    await expect(pending).resolves.toBe('D:\\mine\\ffmpeg.exe')
    expect(r.getFfmpegPath()).toBe('D:\\mine\\ffmpeg.exe')
    // ... and clearing the override re-detects instead of reusing the stale cache.
    r.setFfmpegOverride(null)
    execFileMock.mockClear()
    await expect(r.resolveFfmpegPath()).resolves.toBe(BUNDLED)
    expect(execFileMock).toHaveBeenCalled()
  })

  it('quotes the path when running through the shell so a path with spaces still works', async () => {
    existsSyncMock.mockReturnValue(true)
    stubExec(() => ({ stdout: 'ffmpeg version' }))
    const r = await load()
    await r.resolveFfmpegPath()

    if (process.platform === 'win32') {
      const [cmd, , opts] = execFileMock.mock.calls[0]
      expect(cmd).toBe(`"${BUNDLED}"`)
      expect((opts as { shell: boolean }).shell).toBe(true)
    }
  })

  it('redetectFfmpegPath forces a fresh check', async () => {
    stubExec(() => ({ stdout: 'ffmpeg version' }))
    const r = await load()
    await r.resolveFfmpegPath()
    const callsAfterFirst = execFileMock.mock.calls.length

    await r.redetectFfmpegPath()
    expect(execFileMock.mock.calls.length).toBeGreaterThan(callsAfterFirst)
  })

  it('with no bundled file, searches the system PATH synchronously as a last resort', async () => {
    existsSyncMock.mockImplementation((p: string) => p !== BUNDLED)
    spawnSyncMock.mockImplementation((cmd: string) =>
      String(cmd).includes('where')
        ? { stdout: `${SYSTEM}\r\n`, status: 0 }
        : { status: 0 }
    )
    const r = await load()

    expect(r.getFfmpegPath()).toBe(SYSTEM)
    // Cached: a second call does not search again.
    spawnSyncMock.mockClear()
    expect(r.getFfmpegPath()).toBe(SYSTEM)
    expect(spawnSyncMock).not.toHaveBeenCalled()
  })

  describe('a detection that finds nothing is not an answer (#61)', () => {
    const MINUTE = 60_000

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-12-20T12:00:00Z'))
      vi.mocked(logError).mockClear()
      vi.mocked(logWarn).mockClear()
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    /** An ffmpeg that is missing until `state.installed` is set. */
    function stubInstallable(state: { installed: boolean }) {
      stubExec((cmd) => {
        if (cmd.includes('bundled')) return { err: 'spawn EFTYPE' }
        if (!state.installed) return { err: 'not found' } // where.exe finds nothing
        if (cmd.includes('where')) return { stdout: `${SYSTEM}\r\n` }
        return { stdout: 'ffmpeg version' }
      })
    }

    it('finds an ffmpeg that was installed after a failed detection, without a settings save', async () => {
      const state = { installed: false }
      stubInstallable(state)
      const r = await load()

      await expect(r.resolveFfmpegPath()).resolves.toBe(BUNDLED) // nothing works: the fallback
      state.installed = true
      vi.setSystemTime(Date.now() + 31_000)

      await expect(r.resolveFfmpegPath()).resolves.toBe(SYSTEM)
      expect(r.getFfmpegPath()).toBe(SYSTEM)
    })

    it('does not run detection again inside the retry window, and says what the caller gets', async () => {
      const state = { installed: false }
      stubInstallable(state)
      const r = await load()
      await r.resolveFfmpegPath()
      const calls = execFileMock.mock.calls.length

      state.installed = true
      vi.setSystemTime(Date.now() + 5_000)
      // The fallback (the bundled path), not a cached "found" answer, and no new ffmpeg run.
      await expect(r.resolveFfmpegPath()).resolves.toBe(BUNDLED)
      expect(execFileMock.mock.calls.length).toBe(calls)
    })

    it('a clock that moved backwards does not block detection', async () => {
      const state = { installed: false }
      stubInstallable(state)
      const r = await load()
      await r.resolveFfmpegPath()

      state.installed = true
      vi.setSystemTime(Date.now() - 3 * 60 * MINUTE)
      await expect(r.resolveFfmpegPath()).resolves.toBe(SYSTEM)
    })

    it('saving settings ends the wait even when the ffmpeg path did not change', async () => {
      const state = { installed: false }
      stubInstallable(state)
      const r = await load()
      await r.resolveFfmpegPath()

      state.installed = true
      expect(r.setFfmpegOverride(null)).toBe(false) // the path is the same as before
      await expect(r.resolveFfmpegPath()).resolves.toBe(SYSTEM) // no 30 s wait
    })

    it('saving an unrelated setting keeps a detected path and a detection in flight', async () => {
      stubExec(() => ({ stdout: 'ffmpeg version' }), 10)
      const r = await load()
      const pending = r.resolveFfmpegPath()
      expect(r.setFfmpegOverride(null)).toBe(false)
      await expect(pending).resolves.toBe(BUNDLED)
      const calls = execFileMock.mock.calls.length

      expect(r.setFfmpegOverride('')).toBe(false)
      await expect(r.resolveFfmpegPath()).resolves.toBe(BUNDLED)
      expect(execFileMock.mock.calls.length).toBe(calls) // still cached
      expect(r.setFfmpegOverride('D:\\mine\\ffmpeg.exe')).toBe(true) // a real change says so
    })

    it('the Detect button ends the wait too', async () => {
      const state = { installed: false }
      stubInstallable(state)
      const r = await load()
      await r.resolveFfmpegPath()

      state.installed = true
      await expect(r.redetectFfmpegPath()).resolves.toBe(SYSTEM)
    })

    it('reports a bundled check that only timed out as "could not confirm", and checks it again later', async () => {
      const state = { slow: true }
      stubExec((cmd) => {
        if (cmd.includes('bundled')) return state.slow ? { err: 'timed out', killed: true } : { stdout: 'ffmpeg version' }
        return { err: 'not found' }
      })
      const r = await load()

      await expect(r.resolveFfmpegPath()).resolves.toBe(BUNDLED)
      expect(vi.mocked(logError)).not.toHaveBeenCalledWith(expect.stringMatching(/no working ffmpeg found/))
      expect(vi.mocked(logWarn)).toHaveBeenCalledWith(expect.stringMatching(/could not confirm/))

      state.slow = false // the antivirus scan is over
      vi.setSystemTime(Date.now() + 31_000)
      execFileMock.mockClear()
      await expect(r.resolveFfmpegPath()).resolves.toBe(BUNDLED)
      expect(execFileMock).toHaveBeenCalled() // it was checked again, not remembered as broken
      // Now confirmed and cached: no further run.
      execFileMock.mockClear()
      await r.resolveFfmpegPath()
      expect(execFileMock).not.toHaveBeenCalled()
    })

    it('still reports a bundled check that failed outright as "no working ffmpeg found"', async () => {
      stubExec(() => ({ err: 'spawn EFTYPE' }))
      const r = await load()
      await r.resolveFfmpegPath()
      expect(vi.mocked(logError)).toHaveBeenCalledWith(expect.stringMatching(/no working ffmpeg found/))
    })

    it('the synchronous search (no bundled file) is not cached after a failure and is retried later', async () => {
      existsSyncMock.mockImplementation((p: string) => p !== BUNDLED)
      let installed = false
      spawnSyncMock.mockImplementation((cmd: string) => {
        if (!installed) return { error: new Error('not found'), status: 1 }
        return String(cmd).includes('where') ? { stdout: `${SYSTEM}\r\n`, status: 0 } : { status: 0 }
      })
      const r = await load()

      const fallback = r.getFfmpegPath() // nothing found: the bundled path, uncached
      expect(fallback).toBe(BUNDLED)
      installed = true
      spawnSyncMock.mockClear()
      expect(r.getFfmpegPath()).toBe(BUNDLED) // inside the window: no blocking search
      expect(spawnSyncMock).not.toHaveBeenCalled()

      vi.setSystemTime(Date.now() + 31_000)
      expect(r.getFfmpegPath()).toBe(SYSTEM)
    })

    it('the synchronous search reports a timeout as "could not confirm"', async () => {
      existsSyncMock.mockImplementation((p: string) => p !== BUNDLED)
      // The system ffmpeg is found on PATH, but its check runs out of time.
      spawnSyncMock.mockImplementation((cmd: string) =>
        String(cmd).includes('where')
          ? { stdout: `${SYSTEM}\r\n`, status: 0 }
          : { error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }), status: null }
      )
      const r = await load()
      r.getFfmpegPath()
      expect(vi.mocked(logWarn)).toHaveBeenCalledWith(expect.stringMatching(/could not confirm/))
      expect(vi.mocked(logError)).not.toHaveBeenCalledWith(expect.stringMatching(/no working ffmpeg found/))
    })
  })

  describe('with no bundled binary (ffmpeg-static exports null)', () => {
    beforeEach(() => {
      ffmpegStaticState.path = null
      existsSyncMock.mockReturnValue(false)
      spawnSyncMock.mockReturnValue({ error: new Error('where.exe: not found'), status: 1 })
      stubExec(() => ({ err: 'not found' }))
    })

    /** Every path any mocked check or process was handed, so a test can prove one was never touched. */
    function touchedPaths(): unknown[] {
      return [
        ...existsSyncMock.mock.calls.map((c) => c[0]),
        ...spawnSyncMock.mock.calls.map((c) => c[0]),
        ...execFileMock.mock.calls.map((c) => c[0])
      ]
    }

    it('getFfmpegPath returns an absolute stand-in that cannot exist and is never probed or run', async () => {
      const r = await load()

      const path = r.getFfmpegPath()
      // spawn('') throws synchronously (ERR_INVALID_ARG_VALUE) and would skip every caller's async
      // error handling, so the stand-in must be a real absolute path.
      expect(path).not.toBe('')
      expect(isAbsolute(path)).toBe(true)
      // Windows forbids these characters in a file name, so no executable can be planted there.
      expect(path).toMatch(/[<>]/)
      expect(touchedPaths()).not.toContain(path)
    })

    it('resolveFfmpegPath (async, run first so nothing is cached) never probes or runs the stand-in', async () => {
      const r = await load()

      // Called before getFfmpegPath on a fresh module: getFfmpegPath would otherwise run the
      // synchronous detection and fill the cache, and this async path would never execute.
      const path = await r.resolveFfmpegPath()

      expect(path).not.toBe('')
      expect(isAbsolute(path)).toBe(true)
      expect(path).toMatch(/[<>]/)
      expect(touchedPaths()).not.toContain(path)
      // It did search the system PATH asynchronously, so the async branch really ran.
      expect(execFileMock.mock.calls.some((c) => String(c[0]).includes('where'))).toBe(true)
      expect(spawnSyncMock).not.toHaveBeenCalled()
    })
  })
})

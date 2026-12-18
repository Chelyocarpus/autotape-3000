import { isAbsolute } from 'path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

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

/** Program execFile: each call is answered by `respond(command, args)` after `delayMs`. */
function stubExec(respond: (cmd: string, args: string[]) => { err?: string; stdout?: string }, delayMs = 0) {
  execFileMock.mockImplementation((cmd: string, args: string[], _opts: unknown, cb: ExecCb) => {
    const r = respond(String(cmd), args)
    setTimeout(() => cb(r.err ? new Error(r.err) : null, r.stdout ?? '', ''), delayMs)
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

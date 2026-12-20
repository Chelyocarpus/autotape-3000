import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UpdateInfo } from 'velopack'
import {
  CHECK_INTERVAL_MS,
  CHECK_TIMEOUT_MS,
  INSTALL_WATCHDOG_MS,
  MANUAL_COOLDOWN_MS,
  START_DELAY_MS,
  NOTES_MAX_CHARS,
  cleanReleaseNotes,
  UpdateService,
  type UpdateManagerLike
} from '../UpdateService'
import { setLogLevel } from '../log'
import type { UpdateState } from '../../../shared/types'

const CURRENT = '2.7.2'

function asset(version: string, size: number, type = 'Full') {
  return {
    PackageId: 'autotape3000',
    Version: version,
    Type: type,
    FileName: `autotape3000-${version}-${type.toLowerCase()}.nupkg`,
    SHA1: '',
    SHA256: '',
    Size: size,
    NotesMarkdown: '',
    NotesHtml: ''
  }
}

function info(
  version = '2.8.0',
  opts: { deltaSizes?: number[]; downgrade?: boolean; size?: number; notes?: unknown } = {}
): UpdateInfo {
  const target = asset(version, opts.size ?? 150_000_000)
  if ('notes' in opts) (target as { NotesMarkdown: unknown }).NotesMarkdown = opts.notes
  return {
    TargetFullRelease: target,
    DeltasToTarget: (opts.deltaSizes ?? []).map((s) => asset(version, s, 'Delta')),
    IsDowngrade: opts.downgrade ?? false
  }
}

function makeManager() {
  return {
    isPortable: vi.fn(() => false),
    checkForUpdatesAsync: vi.fn<() => Promise<UpdateInfo | null>>(async () => info()),
    downloadUpdateAsync: vi.fn<(u: UpdateInfo, p?: (n: number) => void) => Promise<void>>(async () => {}),
    waitExitThenApplyUpdate: vi.fn()
  } satisfies UpdateManagerLike
}

function makeStore(initial: string | null = null) {
  let text = initial
  return {
    read: vi.fn(() => text),
    write: vi.fn((t: string) => {
      text = t
    }),
    remove: vi.fn(() => {
      text = null
    }),
    get text() {
      return text
    }
  }
}

function setup(
  over: { manager?: ReturnType<typeof makeManager>; busy?: boolean; store?: ReturnType<typeof makeStore>; createThrows?: boolean } = {}
) {
  const manager = over.manager ?? makeManager()
  const store = over.store ?? makeStore()
  const busy = { value: over.busy ?? false }
  const quit = vi.fn()
  const service = new UpdateService({
    createManager: () => {
      if (over.createThrows) throw new Error('This application is not properly installed')
      return manager
    },
    currentVersion: CURRENT,
    isBusy: () => busy.value,
    quit,
    pending: store
  })
  const states: UpdateState[] = []
  service.onChange((s) => states.push(s))
  return { service, manager, store, busy, quit, states }
}

// The fake clock's start. Anything built outside a test body (an `it.each` table is built when
// the file is collected, before `beforeEach` runs) must use this, not `Date.now()`. Inside a test
// body `Date.now()` is safe: it reads the fake clock.
const NOW = Date.parse('2026-12-19T12:00:00Z')

beforeEach(() => {
  setLogLevel('error')
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a copy that was not installed by Velopack', () => {
  it('is unsupported and every action does nothing', async () => {
    const { service, manager, store, quit } = setup({ createThrows: true })
    expect(service.state.kind).toBe('unsupported')
    expect(service.isPortable).toBeNull()
    await service.check({ manual: true })
    await service.download()
    expect(service.install()).toBe('not-ready')
    service.start(() => true)
    await vi.advanceTimersByTimeAsync(START_DELAY_MS + 1)
    expect(manager.checkForUpdatesAsync).not.toHaveBeenCalled()
    expect(store.write).not.toHaveBeenCalled()
    expect(quit).not.toHaveBeenCalled()
  })
})

describe('check', () => {
  it('reports up to date when nothing newer exists', async () => {
    const { service, manager } = setup()
    manager.checkForUpdatesAsync.mockResolvedValue(null)
    await service.check({ manual: true })
    expect(service.state).toEqual({ kind: 'up-to-date', checkedAt: Date.now() })
  })

  it('offers a newer version and reports the full size when there is no delta', async () => {
    const { service } = setup()
    await service.check({ manual: false })
    expect(service.state).toEqual({ kind: 'available', version: '2.8.0', sizeBytes: 150_000_000 })
  })

  it('reports the size of the deltas, not the full package, when deltas exist', async () => {
    const { service, manager } = setup()
    manager.checkForUpdatesAsync.mockResolvedValue(info('2.8.0', { deltaSizes: [1_000_000, 2_500_000] }))
    await service.check({ manual: false })
    expect(service.state).toEqual({ kind: 'available', version: '2.8.0', sizeBytes: 3_500_000 })
  })

  it('treats the running version and a downgrade as up to date', async () => {
    const { service, manager } = setup()
    manager.checkForUpdatesAsync.mockResolvedValueOnce(info(CURRENT))
    await service.check({ manual: true })
    expect(service.state.kind).toBe('up-to-date')

    vi.advanceTimersByTime(MANUAL_COOLDOWN_MS + 1)
    manager.checkForUpdatesAsync.mockResolvedValueOnce(info('2.6.0', { downgrade: true }))
    await service.check({ manual: true })
    expect(service.state.kind).toBe('up-to-date')
    // ...and nothing was stored to download or install.
    await service.download()
    expect(manager.downloadUpdateAsync).not.toHaveBeenCalled()
  })

  it('stays quiet when a background check fails, but shows a manual failure', async () => {
    const { service, manager } = setup()
    manager.checkForUpdatesAsync.mockRejectedValue(new Error('offline'))
    await service.check({ manual: false })
    expect(service.state).toEqual({ kind: 'idle', lastCheckedAt: null })

    vi.advanceTimersByTime(MANUAL_COOLDOWN_MS + 1)
    await service.check({ manual: true })
    expect(service.state).toMatchObject({ kind: 'error', during: 'check' })
  })

  it('gives up on a check that never answers', async () => {
    const { service, manager } = setup()
    manager.checkForUpdatesAsync.mockReturnValue(new Promise(() => {}))
    const done = service.check({ manual: true })
    expect(service.state.kind).toBe('checking')
    await vi.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS + 1)
    await done
    expect(service.state).toMatchObject({ kind: 'error', during: 'check' })
  })

  it('runs one check when called twice at once', async () => {
    const { service, manager } = setup()
    await Promise.all([service.check({ manual: true }), service.check({ manual: true })])
    expect(manager.checkForUpdatesAsync).toHaveBeenCalledTimes(1)
  })

  it('sends a manual retry right after a failed check, so the button never does nothing', async () => {
    const { service, manager } = setup()
    manager.checkForUpdatesAsync.mockRejectedValueOnce(new Error('offline'))
    await service.check({ manual: true })
    expect(service.state).toMatchObject({ kind: 'error', during: 'check' })
    await service.check({ manual: true })
    expect(manager.checkForUpdatesAsync).toHaveBeenCalledTimes(2)
    expect(service.state.kind).toBe('available')
  })

  it('answers a manual check made right after another without a request', async () => {
    const { service, manager } = setup()
    manager.checkForUpdatesAsync.mockResolvedValue(null)
    await service.check({ manual: true })
    await service.check({ manual: true })
    expect(manager.checkForUpdatesAsync).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(MANUAL_COOLDOWN_MS + 1)
    await service.check({ manual: true })
    expect(manager.checkForUpdatesAsync).toHaveBeenCalledTimes(2)
  })
})

describe('release notes', () => {
  async function checked(notes: unknown) {
    const ctx = setup({ manager: makeManager() })
    ctx.manager.checkForUpdatesAsync.mockResolvedValue(info('2.8.0', { notes }))
    await ctx.service.check({ manual: false })
    return ctx
  }

  it('passes the notes of the new version with the available update, and on to ready', async () => {
    const ctx = await checked('### Added\r\n\r\n- **New** thing.\r\n')
    expect(ctx.service.state).toEqual({ kind: 'available', version: '2.8.0', sizeBytes: 150_000_000, notes: '### Added\n\n- **New** thing.' })
    await ctx.service.download()
    expect(ctx.service.state).toEqual({ kind: 'ready', version: '2.8.0', notes: '### Added\n\n- **New** thing.' })
  })

  it('has no notes key at all when the feed has none, an empty string, spaces or a value that is not text', async () => {
    for (const bad of [undefined, null, '', '  \n ', 42, { text: 'x' }, ['a']]) {
      const ctx = await checked(bad)
      expect(ctx.service.state).toEqual({ kind: 'available', version: '2.8.0', sizeBytes: 150_000_000 })
      expect('notes' in ctx.service.state).toBe(false)
    }
  })

  it('cuts very long notes at a whole line and says they were cut', async () => {
    const line = '- **Item** ' + 'word '.repeat(20).trim()
    const lines = Array.from({ length: 400 }, () => line).join('\n')
    expect(lines.length).toBeGreaterThan(NOTES_MAX_CHARS)
    const ctx = await checked(lines)
    const notes = (ctx.service.state as { notes: string }).notes
    expect(notes.length).toBeLessThanOrEqual(NOTES_MAX_CHARS + 120)
    expect(notes.endsWith('(The rest of the notes is in the changelog on GitHub.)')).toBe(true)
    const body = notes.split('\n\n(The rest')[0]
    expect(body.split('\n').every((l) => l === line)).toBe(true)
  })

  it('cuts one very long line at a space, and never inside an emoji', () => {
    const oneLine = 'word '.repeat(2_000).trim()
    const cut = cleanReleaseNotes(oneLine) as string
    expect(cut.split('\n\n')[0].endsWith('word')).toBe(true)
    expect(cut.length).toBeLessThanOrEqual(NOTES_MAX_CHARS + 120)

    // 4,000 emoji are 8,000 UTF-16 units; one more unit would land between the two halves of one.
    const emoji = 'x' + '😀'.repeat(4_000)
    const out = cleanReleaseNotes(emoji) as string
    expect(out.split('\n\n')[0]).not.toMatch(/[\ud800-\udbff]$/)
    // No lone high surrogate anywhere in the result.
    expect(/[\ud800-\udbff](?![\udc00-\udfff])/.test(out)).toBe(false)
  })

  it('keeps notes that are exactly at the limit whole', () => {
    const exact = 'x'.repeat(NOTES_MAX_CHARS)
    expect(cleanReleaseNotes(exact)).toBe(exact)
    expect(cleanReleaseNotes(exact + 'y')).not.toBe(exact + 'y')
  })
})

describe('download', () => {
  it('does nothing before an update was found', async () => {
    const { service, manager } = setup()
    await service.download()
    expect(manager.downloadUpdateAsync).not.toHaveBeenCalled()
    expect(service.state.kind).toBe('idle')
  })

  it('reports clamped progress that only goes forward, ignoring values that are not numbers, and ends ready', async () => {
    const { service, manager, states } = setup()
    await service.check({ manual: false })
    manager.downloadUpdateAsync.mockImplementation(async (_u, progress) => {
      for (const p of [0, 10.4, 10.2, 55, 140, -5, Number.NaN, 100]) progress?.(p)
    })
    await service.download()
    const percents = states.filter((s) => s.kind === 'downloading').map((s) => (s as { percent: number }).percent)
    // 10.2 repeats 10, -5 would go back, NaN is not a number: none of them reach the window.
    expect(percents).toEqual([0, 10, 55, 100])
    expect(service.state).toEqual({ kind: 'ready', version: '2.8.0' })
  })

  it('starts a retried download from its own progress, not from where the failed attempt stopped', async () => {
    const { service, manager, states } = setup()
    await service.check({ manual: false })
    manager.downloadUpdateAsync.mockImplementationOnce(async (_u, progress) => {
      progress?.(60)
      throw new Error('connection lost')
    })
    await service.download()
    expect(service.state).toMatchObject({ kind: 'error', during: 'download' })

    manager.downloadUpdateAsync.mockImplementationOnce(async (_u, progress) => {
      for (const p of [5, 30]) progress?.(p)
    })
    const before = states.length
    await service.download()
    const retry = states.slice(before).filter((s) => s.kind === 'downloading').map((s) => (s as { percent: number }).percent)
    expect(retry).toEqual([0, 5, 30])
    expect(service.state).toEqual({ kind: 'ready', version: '2.8.0' })
  })

  it('shows a failed download and allows a retry of the same update', async () => {
    const { service, manager } = setup()
    await service.check({ manual: false })
    manager.downloadUpdateAsync.mockRejectedValueOnce(new Error('disk full'))
    await service.download()
    expect(service.state).toMatchObject({ kind: 'error', during: 'download' })
    await service.download()
    expect(manager.downloadUpdateAsync).toHaveBeenCalledTimes(2)
    expect(service.state.kind).toBe('ready')
  })

  it('does not start a second download while one is running', async () => {
    const { service, manager } = setup()
    await service.check({ manual: false })
    let finish!: () => void
    manager.downloadUpdateAsync.mockReturnValue(new Promise<void>((r) => (finish = r)))
    const first = service.download()
    await service.download()
    expect(manager.downloadUpdateAsync).toHaveBeenCalledTimes(1)
    finish()
    await first
    expect(service.state.kind).toBe('ready')
  })

  it('ignores a progress report from an earlier failed attempt once a retry is running', async () => {
    const { service, manager } = setup()
    await service.check({ manual: false })
    let first: ((n: number) => void) | undefined
    manager.downloadUpdateAsync.mockImplementationOnce(async (_u, progress) => {
      first = progress
      throw new Error('boom')
    })
    await service.download()
    expect(service.state).toMatchObject({ kind: 'error', during: 'download' })
    manager.downloadUpdateAsync.mockReturnValueOnce(new Promise<void>(() => {}))
    void service.download()
    expect(service.state).toEqual({ kind: 'downloading', version: '2.8.0', percent: 0 })
    first?.(90)
    expect(service.state).toEqual({ kind: 'downloading', version: '2.8.0', percent: 0 })
  })

  it('ignores a progress report that arrives after the download failed', async () => {
    const { service, manager } = setup()
    await service.check({ manual: false })
    let late: ((n: number) => void) | undefined
    manager.downloadUpdateAsync.mockImplementation(async (_u, progress) => {
      late = progress
      throw new Error('boom')
    })
    await service.download()
    late?.(80)
    expect(service.state).toMatchObject({ kind: 'error', during: 'download' })
  })
})

describe('install', () => {
  async function ready(ctx = setup()) {
    await ctx.service.check({ manual: false })
    await ctx.service.download()
    expect(ctx.service.state.kind).toBe('ready')
    return ctx
  }

  it('refuses before the update is downloaded', async () => {
    const { service, manager, quit } = setup()
    expect(service.install()).toBe('not-ready')
    await service.check({ manual: false })
    expect(service.install()).toBe('not-ready')
    expect(manager.waitExitThenApplyUpdate).not.toHaveBeenCalled()
    expect(quit).not.toHaveBeenCalled()
  })

  it('refuses while a song is being recorded or saved, and changes nothing', async () => {
    const ctx = await ready(setup({ busy: true }))
    expect(ctx.service.install()).toBe('busy')
    expect(ctx.manager.waitExitThenApplyUpdate).not.toHaveBeenCalled()
    expect(ctx.quit).not.toHaveBeenCalled()
    expect(ctx.store.write).not.toHaveBeenCalled()
    expect(ctx.service.state.kind).toBe('ready')
    // The user stops recording; the same update can then go ahead.
    ctx.busy.value = false
    expect(ctx.service.install()).toBe('started')
  })

  it('writes the note, starts the updater silently with a restart, then quits — in that order', async () => {
    const ctx = await ready()
    const order: string[] = []
    ctx.store.write.mockImplementation(() => void order.push('note'))
    ctx.manager.waitExitThenApplyUpdate.mockImplementation(() => void order.push('updater'))
    ctx.quit.mockImplementation(() => void order.push('quit'))
    expect(ctx.service.install()).toBe('started')
    expect(order).toEqual(['note', 'updater', 'quit'])
    expect(ctx.manager.waitExitThenApplyUpdate).toHaveBeenCalledWith(expect.objectContaining({ TargetFullRelease: expect.anything() }), true, true)
    expect(ctx.service.state).toEqual({ kind: 'installing', version: '2.8.0' })
    expect(ctx.service.isInstalling).toBe(true)
  })

  it('never starts a second updater on a repeated call, and answers it as already started', async () => {
    const ctx = await ready()
    expect(ctx.service.install()).toBe('started')
    // A double click reaches here before the window knows the update is installing. The answer
    // must not read as a failure: the window would show "isn't ready" while the app restarts.
    expect(ctx.service.install()).toBe('started')
    expect(ctx.manager.waitExitThenApplyUpdate).toHaveBeenCalledTimes(1)
    expect(ctx.quit).toHaveBeenCalledTimes(1)
    expect(ctx.store.write).toHaveBeenCalledTimes(1)
    expect(ctx.service.state).toEqual({ kind: 'installing', version: '2.8.0' })
  })

  it('stays open, removes the note and shows an error when the updater cannot start', async () => {
    const ctx = await ready()
    ctx.manager.waitExitThenApplyUpdate.mockImplementation(() => {
      throw new Error('Update.exe missing')
    })
    expect(ctx.service.install()).toBe('failed')
    expect(ctx.quit).not.toHaveBeenCalled()
    expect(ctx.store.text).toBeNull()
    expect(ctx.service.state).toMatchObject({ kind: 'error', during: 'install' })
    expect(ctx.service.isInstalling).toBe(false)
  })

  it('can be retried after the updater failed to start, and still refuses while busy', async () => {
    const ctx = await ready()
    ctx.manager.waitExitThenApplyUpdate.mockImplementationOnce(() => {
      throw new Error('Update.exe missing')
    })
    expect(ctx.service.install()).toBe('failed')
    ctx.busy.value = true
    expect(ctx.service.install()).toBe('busy')
    expect(ctx.manager.waitExitThenApplyUpdate).toHaveBeenCalledTimes(1)
    ctx.busy.value = false
    expect(ctx.service.install()).toBe('started')
    expect(ctx.manager.waitExitThenApplyUpdate).toHaveBeenCalledTimes(2)
    expect(ctx.quit).toHaveBeenCalledTimes(1)
    expect(ctx.store.text).not.toBeNull()
    expect(ctx.service.state).toEqual({ kind: 'installing', version: '2.8.0' })
  })

  it('still updates when the note cannot be written', async () => {
    const ctx = await ready()
    ctx.store.write.mockImplementation(() => {
      throw new Error('read-only')
    })
    expect(ctx.service.install()).toBe('started')
    expect(ctx.quit).toHaveBeenCalledTimes(1)
  })

  it('stops waiting when the app is still running long after the updater started', async () => {
    const ctx = await ready()
    ctx.service.install()
    await vi.advanceTimersByTimeAsync(INSTALL_WATCHDOG_MS + 1)
    expect(ctx.service.state).toMatchObject({ kind: 'error', during: 'install' })
    expect(ctx.store.text).toBeNull()
  })
})

describe('what happened to the last update', () => {
  const note = (over: Record<string, unknown> = {}) =>
    JSON.stringify({ from: '2.7.2', to: '2.8.0', at: NOW - 60_000, ...over })

  it('reports an update that did not take effect (still on the old version), once', () => {
    const store = makeStore(note())
    const a = setup({ store }).service
    expect(a.lastOutcome).toEqual({ kind: 'failed', from: '2.7.2', to: '2.8.0' })
    expect(store.remove).toHaveBeenCalled()
    expect(setup({ store }).service.lastOutcome).toBeNull()
  })

  it('reports success only when the running version is the one the note named', () => {
    const { service } = setup({ store: makeStore(note({ from: '2.7.1', to: CURRENT })) })
    expect(service.lastOutcome).toEqual({ kind: 'updated', from: '2.7.1', to: CURRENT })
  })

  it.each([
    ['malformed', 'not json'],
    ['missing fields', JSON.stringify({ to: CURRENT })],
    ['too old', note({ at: NOW - 8 * 24 * 60 * 60 * 1000 })],
    ['from the future', note({ at: NOW + 60_000 })]
  ])('gives no outcome for a note that is %s, and still removes it', (_name, text) => {
    const store = makeStore(text)
    expect(setup({ store }).service.lastOutcome).toBeNull()
    expect(store.remove).toHaveBeenCalled()
  })

  it('gives no outcome when the note cannot be read', () => {
    const store = makeStore()
    store.read.mockImplementation(() => {
      throw new Error('locked')
    })
    expect(setup({ store }).service.lastOutcome).toBeNull()
  })
})

describe('background checks', () => {
  it('first checks after the start delay, then every interval', async () => {
    const { service, manager } = setup()
    manager.checkForUpdatesAsync.mockResolvedValue(null)
    service.start(() => true)
    await vi.advanceTimersByTimeAsync(START_DELAY_MS - 1)
    expect(manager.checkForUpdatesAsync).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2)
    expect(manager.checkForUpdatesAsync).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS)
    expect(manager.checkForUpdatesAsync).toHaveBeenCalledTimes(2)
    service.stop()
  })

  it('does not check while the setting is off, and picks it up when it is switched on', async () => {
    const { service, manager } = setup()
    manager.checkForUpdatesAsync.mockResolvedValue(null)
    let enabled = false
    service.start(() => enabled)
    await vi.advanceTimersByTimeAsync(START_DELAY_MS + 1)
    expect(manager.checkForUpdatesAsync).not.toHaveBeenCalled()
    enabled = true
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS)
    expect(manager.checkForUpdatesAsync).toHaveBeenCalledTimes(1)
    service.stop()
  })

  it('leaves an update that is already waiting for the user alone', async () => {
    const { service, manager } = setup()
    service.start(() => true)
    await vi.advanceTimersByTimeAsync(START_DELAY_MS + 1)
    expect(service.state.kind).toBe('available')
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS * 3)
    expect(manager.checkForUpdatesAsync).toHaveBeenCalledTimes(1)
    service.stop()
  })

  it('does not wipe a failed install or download that is waiting for a retry', async () => {
    const { service, manager } = setup()
    await service.check({ manual: false })
    await service.download()
    manager.waitExitThenApplyUpdate.mockImplementationOnce(() => {
      throw new Error('Update.exe missing')
    })
    expect(service.install()).toBe('failed')
    expect(service.state).toMatchObject({ kind: 'error', during: 'install' })
    service.start(() => true)
    await vi.advanceTimersByTimeAsync(START_DELAY_MS + CHECK_INTERVAL_MS * 2)
    expect(manager.checkForUpdatesAsync).toHaveBeenCalledTimes(1)
    expect(service.state).toMatchObject({ kind: 'error', during: 'install' })
    service.stop()
  })

  it('does check again in the background after a failed check, including one the user asked for', async () => {
    const { service, manager } = setup()
    manager.checkForUpdatesAsync.mockRejectedValueOnce(new Error('offline'))
    await service.check({ manual: true })
    expect(service.state).toMatchObject({ kind: 'error', during: 'check' })
    service.start(() => true)
    await vi.advanceTimersByTimeAsync(START_DELAY_MS + 1)
    expect(manager.checkForUpdatesAsync).toHaveBeenCalledTimes(2)
    expect(service.state.kind).toBe('available')
    service.stop()
  })

  it('stops scheduling after stop()', async () => {
    const { service, manager } = setup()
    manager.checkForUpdatesAsync.mockResolvedValue(null)
    service.start(() => true)
    service.stop()
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS * 2)
    expect(manager.checkForUpdatesAsync).not.toHaveBeenCalled()
  })
})

describe('listeners', () => {
  it('survives a listener that throws', async () => {
    const { service } = setup()
    service.onChange(() => {
      throw new Error('bad listener')
    })
    await expect(service.check({ manual: true })).resolves.toBeUndefined()
    expect(service.state.kind).toBe('available')
  })
})

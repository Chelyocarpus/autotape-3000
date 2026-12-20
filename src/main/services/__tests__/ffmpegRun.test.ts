import { describe, expect, it, vi } from 'vitest'

const execFileMock = vi.fn()
vi.mock('child_process', () => {
  const execFile = (...args: unknown[]) => execFileMock(...args)
  return { execFile, default: { execFile } }
})

import { classifyListing, DEVICE_LIST_TIMEOUT_MS, listDshowDevices } from '../ffmpegRun'

/** What ffmpeg prints last when a device listing has run to its end. */
const END = 'Error opening input: Immediate exit requested'
const timedOut = (): Error => Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' })

describe('classifyListing', () => {
  it('a non-zero exit that printed the end-of-listing line is a complete listing', () => {
    expect(classifyListing(Object.assign(new Error('exit 1'), { code: 1 }), '', `devices\n${END}`)).toBe('complete')
    expect(classifyListing(Object.assign(new Error('exit'), { code: 4294967295 }), `devices\n${END}`, '')).toBe('complete')
  })

  it('a non-zero exit that never printed the end line is a crash part-way through the list: incomplete', () => {
    expect(classifyListing(Object.assign(new Error('crashed'), { code: 3221225477 }), '', 'part of the list')).toBe('incomplete')
    expect(classifyListing(Object.assign(new Error('exit 1'), { code: 1 }), '', 'part of the list')).toBe('incomplete')
  })

  it('an exit code 0 is complete even if a build does not print the end line (the bundled ffmpeg exits 0)', () => {
    expect(classifyListing(null, '', 'devices')).toBe('complete')
  })

  it('a clean exit with output is complete', () => {
    expect(classifyListing(null, 'devices', '')).toBe('complete')
  })

  it('a run killed by the timeout is incomplete, with or without partial output', () => {
    expect(classifyListing(timedOut(), '', 'part of the list')).toBe('incomplete')
    expect(classifyListing(timedOut(), '', '')).toBe('incomplete')
    expect(classifyListing(Object.assign(new Error('x'), { signal: 'SIGKILL' }), 'part', '')).toBe('incomplete')
  })

  it('a run that could not start, or printed nothing, failed', () => {
    expect(classifyListing(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }), '', '')).toBe('failed')
    expect(classifyListing(Object.assign(new Error('exit 1'), { code: 1 }), '', '')).toBe('failed')
    expect(classifyListing(null, '', '')).toBe('failed')
  })
})

describe('listDshowDevices', () => {
  type Cb = (err: Error | null, stdout?: string, stderr?: string) => void

  it('asks ffmpeg for the DirectShow list with a timeout, and reports a timed-out run as incomplete', async () => {
    execFileMock.mockImplementation((_b: string, _a: string[], _o: unknown, cb: Cb) => cb(timedOut(), '', 'part'))
    const listing = await listDshowDevices('C:\\ffmpeg.exe')

    expect(listing).toEqual({ output: '\npart', status: 'incomplete' })
    const [, args, opts] = execFileMock.mock.calls[0]
    expect(args).toEqual(['-hide_banner', '-f', 'dshow', '-list_devices', 'true', '-i', 'dummy'])
    expect((opts as { timeout: number }).timeout).toBe(DEVICE_LIST_TIMEOUT_MS)
  })

  it('reports a finished run as complete and keeps both streams', async () => {
    execFileMock.mockImplementation((_b: string, _a: string[], _o: unknown, cb: Cb) =>
      cb(Object.assign(new Error('exit 1'), { code: 1 }), 'out', `err ${END}`)
    )
    await expect(listDshowDevices('x')).resolves.toEqual({ output: `out\nerr ${END}`, status: 'complete' })
  })

  it('never rejects: a binary that cannot start is "failed"', async () => {
    execFileMock.mockImplementation((_b: string, _a: string[], _o: unknown, cb: Cb) =>
      cb(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }), '', '')
    )
    await expect(listDshowDevices('x')).resolves.toMatchObject({ status: 'failed' })
  })
})

import { describe, expect, it, vi } from 'vitest'

const execFileMock = vi.fn()
vi.mock('child_process', () => {
  const execFile = (...args: unknown[]) => execFileMock(...args)
  return { execFile, default: { execFile } }
})

import { classifyListing, DEVICE_LIST_TIMEOUT_MS, listDshowDevices } from '../ffmpegRun'

const timedOut = (): Error => Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' })

describe('classifyListing', () => {
  it('a normal non-zero exit with output is a complete listing (ffmpeg always exits 1 here)', () => {
    expect(classifyListing(Object.assign(new Error('exit 1'), { code: 1 }), '', 'devices')).toBe('complete')
    expect(classifyListing(Object.assign(new Error('exit'), { code: 4294967295 }), 'devices', '')).toBe('complete')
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
      cb(Object.assign(new Error('exit 1'), { code: 1 }), 'out', 'err')
    )
    await expect(listDshowDevices('x')).resolves.toEqual({ output: 'out\nerr', status: 'complete' })
  })

  it('never rejects: a binary that cannot start is "failed"', async () => {
    execFileMock.mockImplementation((_b: string, _a: string[], _o: unknown, cb: Cb) =>
      cb(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }), '', '')
    )
    await expect(listDshowDevices('x')).resolves.toMatchObject({ status: 'failed' })
  })
})

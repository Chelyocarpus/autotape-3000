import { EventEmitter } from 'events'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../FfmpegResolver', () => ({
  getFfmpegPath: () => 'C:\\fake\\ffmpeg.exe',
  resolveFfmpegPath: async () => 'C:\\fake\\ffmpeg.exe'
}))

const execFileMock = vi.fn()
const spawnMock = vi.fn()

vi.mock('child_process', () => {
  const execFile = (...args: unknown[]) => execFileMock(...args)
  const spawn = (...args: unknown[]) => spawnMock(...args)
  return { execFile, spawn, ChildProcess: class {}, default: { execFile, spawn } }
})

import { AudioRecorder } from '../AudioRecorder'

type ExecFileCallback = (err: Error | null, stdout?: string, stderr?: string) => void

/** Fake ChildProcess covering exactly what AudioRecorder.start()/stop() touch. */
class FakeChildProcess extends EventEmitter {
  stderr = new EventEmitter()
  stdin = { write: vi.fn(), end: vi.fn() }
  kill = vi.fn()
}

describe('AudioRecorder capture args', () => {
  beforeEach(() => {
    spawnMock.mockReset()
    spawnMock.mockImplementation(() => new FakeChildProcess())
  })

  it('does not force a 44.1kHz sample rate — the device native rate is preserved', () => {
    const recorder = new AudioRecorder()
    recorder.start('dshow:audio=Microphone')

    expect(spawnMock).toHaveBeenCalledTimes(1)
    const captureArgs = spawnMock.mock.calls[0][1] as string[]
    expect(captureArgs).not.toContain('-ar')
    expect(captureArgs).not.toContain('44100')
  })

  it('records "Automatic" (default) from a loopback device even when a microphone is listed first', async () => {
    const dshowOut = [
      '[dshow @ 0000] DirectShow audio devices',
      '[dshow @ 0000]  "Microphone (Realtek(R) Audio)"',
      '[dshow @ 0000]  "CABLE Output (VB-Audio Virtual Cable)"'
    ].join('\n')
    execFileMock.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: ExecFileCallback) => {
      cb(new Error('Immediate exit requested'), '', dshowOut)
    })
    AudioRecorder.resetProbe()
    await AudioRecorder.probe()

    new AudioRecorder().start('default')

    const captureArgs = spawnMock.mock.calls[0][1] as string[]
    expect(captureArgs[captureArgs.indexOf('-i') + 1]).toBe('audio=CABLE Output (VB-Audio Virtual Cable)')
    AudioRecorder.resetProbe()
  })

  it('falls back to the first device for "Automatic" when no loopback device is listed', async () => {
    const dshowOut = [
      '[dshow @ 0000] DirectShow audio devices',
      '[dshow @ 0000]  "Microphone (Realtek(R) Audio)"',
      '[dshow @ 0000]  "Line In (Realtek(R) Audio)"'
    ].join('\n')
    execFileMock.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: ExecFileCallback) => {
      cb(new Error('Immediate exit requested'), '', dshowOut)
    })
    AudioRecorder.resetProbe()
    await AudioRecorder.probe()

    new AudioRecorder().start('default')

    const captureArgs = spawnMock.mock.calls[0][1] as string[]
    expect(captureArgs[captureArgs.indexOf('-i') + 1]).toBe('audio=Microphone (Realtek(R) Audio)')
    AudioRecorder.resetProbe()
  })

  it('ignores a probe that finishes after resetProbe() (a new ffmpeg path was saved meanwhile)', async () => {
    const micOnly = ['[dshow @ 0000] DirectShow audio devices', '[dshow @ 0000]  "Microphone (Realtek(R) Audio)"'].join('\n')
    const withCable = [
      '[dshow @ 0000] DirectShow audio devices',
      '[dshow @ 0000]  "Microphone (Realtek(R) Audio)"',
      '[dshow @ 0000]  "CABLE Output (VB-Audio Virtual Cable)"'
    ].join('\n')
    // Hold every ffmpeg call open so the test decides the order in which they finish.
    const pending: ExecFileCallback[] = []
    execFileMock.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: ExecFileCallback) => {
      pending.push(cb)
    })

    AudioRecorder.resetProbe()
    const stale = AudioRecorder.probe()
    await vi.waitFor(() => expect(pending).toHaveLength(1))
    AudioRecorder.resetProbe() // the user saves a different ffmpeg path
    const fresh = AudioRecorder.probe()
    await vi.waitFor(() => expect(pending).toHaveLength(2))

    pending[1](new Error('Immediate exit requested'), '', withCable) // the new binary answers first
    await fresh
    pending[0](new Error('Immediate exit requested'), '', micOnly) // the old binary answers last
    await stale

    new AudioRecorder().start('default')
    const captureArgs = spawnMock.mock.calls[0][1] as string[]
    expect(captureArgs[captureArgs.indexOf('-i') + 1]).toBe('audio=CABLE Output (VB-Audio Virtual Cable)')
    AudioRecorder.resetProbe()
  })

  it('killAll() force-kills every live capture process (e.g. main + pre-warmed recorder)', () => {
    const main = new AudioRecorder()
    main.start('dshow:audio=Microphone')
    const warm = new AudioRecorder()
    warm.start('dshow:audio=Microphone')

    expect(spawnMock).toHaveBeenCalledTimes(2)
    const mainProc = spawnMock.mock.results[0].value as FakeChildProcess
    const warmProc = spawnMock.mock.results[1].value as FakeChildProcess

    AudioRecorder.killAll()

    expect(mainProc.kill).toHaveBeenCalledWith('SIGKILL')
    expect(warmProc.kill).toHaveBeenCalledWith('SIGKILL')
  })

  it('killAll() does not re-kill a process that already closed', () => {
    const recorder = new AudioRecorder()
    recorder.start('dshow:audio=Microphone')
    const proc = spawnMock.mock.results[0].value as FakeChildProcess
    proc.emit('close', 0)

    AudioRecorder.killAll()

    expect(proc.kill).not.toHaveBeenCalled()
  })
})

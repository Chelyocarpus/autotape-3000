import { EventEmitter } from 'events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../PlayerHelper', () => ({ helperPath: () => 'C:\\fake\\GsmtcHelper.exe' }))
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

import { AudioRecorder, type RecorderExit } from '../AudioRecorder'
import { captureLagSec } from '../cutTiming'
import { createLineSplitter, STDERR_LINE_CAP, type LineSplitter } from '../stderrLines'

type ExecFileCallback = (err: Error | null, stdout?: string, stderr?: string) => void

/** Fake ChildProcess covering exactly what AudioRecorder.start()/stop() touch. */
class FakeChildProcess extends EventEmitter {
  stderr = new EventEmitter()
  stdin = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() })
  // true: the signal was delivered, as for a live process.
  kill = vi.fn((_signal?: string) => true)
  // As Node reports a process that never started: no pid. A test sets `pid` for a live one.
  pid: number | undefined = undefined
  exitCode: number | null = null
  signalCode: string | null = null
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

  it('turns off ffmpeg\'s progress line, which ends in a bare \\r', () => {
    new AudioRecorder().start('dshow:audio=Microphone')

    const captureArgs = spawnMock.mock.calls[0][1] as string[]
    expect(captureArgs).toContain('-nostats')
    // A global option: it must come before the input to apply.
    expect(captureArgs.indexOf('-nostats')).toBeLessThan(captureArgs.indexOf('-i'))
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

  describe('"Automatic" device probe: only a finished, successful listing is an answer (#58, #59, #60)', () => {
    const MIC = '[dshow @ 0000]  "Microphone (Realtek(R) Audio)" (audio)'
    const CABLE = '[dshow @ 0000]  "CABLE Output (VB-Audio Virtual Cable)" (audio)'
    // What ffmpeg prints last when a listing has run to its end.
    const END = '[in#0 @ 0000] Error opening input: Immediate exit requested'
    const exited = (): Error => Object.assign(new Error('Immediate exit requested'), { code: 1 })
    const timedOut = (): Error => Object.assign(new Error('Command failed: timed out'), { killed: true, signal: 'SIGTERM' })

    /** What the next listing runs print: `{ err, out }`, one entry per ffmpeg run, the last one repeating. */
    function stubListings(...runs: Array<{ err: Error | null; out: string }>): void {
      let n = 0
      execFileMock.mockReset()
      execFileMock.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: ExecFileCallback) => {
        const run = runs[Math.min(n++, runs.length - 1)]
        // A run that ended by itself printed its end line; a killed or failed one did not.
        const finished = run.err !== null && (run.err as { code?: unknown }).code === 1 && run.out !== ''
        cb(run.err, '', finished ? `${run.out}\n${END}` : run.out)
      })
    }
    const input = (): string => {
      const args = spawnMock.mock.calls.at(-1)?.[1] as string[]
      return args[args.indexOf('-i') + 1]
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-12-20T12:00:00Z'))
      spawnMock.mockReset()
      spawnMock.mockImplementation(() => new FakeChildProcess())
      AudioRecorder.resetProbe()
    })
    afterEach(() => {
      AudioRecorder.resetProbe()
      vi.useRealTimers()
    })

    it('never records from a device called "default": with no probed device the start throws and spawns nothing', async () => {
      stubListings({ err: exited(), out: '' }) // the run printed nothing at all
      await AudioRecorder.probe()

      expect(() => new AudioRecorder().start('default')).toThrow(/could not read the list of audio devices/i)
      expect(spawnMock).not.toHaveBeenCalled()
    })

    it('a probe killed by its timeout is "unknown", not "no device": the message says so and the next call retries', async () => {
      stubListings({ err: timedOut(), out: '' }, { err: exited(), out: `${MIC}\n${CABLE}` })
      await AudioRecorder.probe()
      expect(AudioRecorder.autoDeviceProblem()).toMatch(/could not read the list/i)
      expect(AudioRecorder.autoDeviceProblem()).not.toMatch(/no audio capture device was found/i)

      // Inside the wait nothing runs again ...
      await AudioRecorder.probe()
      expect(execFileMock).toHaveBeenCalledTimes(1)
      // ... after it the probe runs again, with no settings save in between, and the recorder uses what it finds.
      vi.setSystemTime(Date.now() + 31_000)
      await AudioRecorder.probe()
      expect(execFileMock).toHaveBeenCalledTimes(2)
      expect(AudioRecorder.autoDeviceProblem()).toBeNull()
      new AudioRecorder().start('default')
      expect(input()).toBe('audio=CABLE Output (VB-Audio Virtual Cable)')
    })

    it('a listing cut off after a microphone is not trusted: the cable that was never printed is not given up on', async () => {
      stubListings({ err: timedOut(), out: MIC }, { err: exited(), out: `${MIC}\n${CABLE}` })
      await AudioRecorder.probe()

      // The partial list holds a microphone; recording from it would be a guess.
      expect(AudioRecorder.autoDeviceProblem()).not.toBeNull()
      expect(() => new AudioRecorder().start('default')).toThrow(/could not read the list of audio devices/i)
      expect(spawnMock).not.toHaveBeenCalled()

      vi.setSystemTime(Date.now() + 31_000)
      await AudioRecorder.probe()
      new AudioRecorder().start('default')
      expect(input()).toBe('audio=CABLE Output (VB-Audio Virtual Cable)')
    })

    it('ffmpeg that cannot run at all (ENOENT) is "unknown" too', async () => {
      stubListings({ err: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }), out: '' })
      await AudioRecorder.probe()
      expect(AudioRecorder.autoDeviceProblem()).toMatch(/could not read the list/i)
    })

    it('a listing that ran to the end and holds no audio device says so, and is not asked again for 30 s', async () => {
      stubListings({ err: exited(), out: '[dshow @ 0000]  "Integrated Camera" (video)' }, { err: exited(), out: MIC })
      await AudioRecorder.probe()
      expect(AudioRecorder.autoDeviceProblem()).toMatch(/no audio capture device was found/i)
      expect(() => new AudioRecorder().start('default')).toThrow(/no audio capture device was found/i)

      await AudioRecorder.probe()
      expect(execFileMock).toHaveBeenCalledTimes(1)
      vi.setSystemTime(Date.now() + 31_000) // a cable was plugged in meanwhile
      await AudioRecorder.probe()
      expect(AudioRecorder.autoDeviceProblem()).toBeNull()
    })

    it('a clock that moved backwards does not block the retry', async () => {
      stubListings({ err: timedOut(), out: '' }, { err: exited(), out: MIC })
      await AudioRecorder.probe()
      vi.setSystemTime(Date.now() - 3 * 3_600_000)
      await AudioRecorder.probe()
      expect(AudioRecorder.autoDeviceProblem()).toBeNull()
    })

    it('callers that arrive while a probe runs share it: one ffmpeg run', async () => {
      stubListings({ err: exited(), out: MIC })
      await Promise.all([AudioRecorder.probe(), AudioRecorder.probe(), AudioRecorder.probe()])
      expect(execFileMock).toHaveBeenCalledTimes(1)
    })

    it('a device that was found stays after an unrelated settings save, and the song change that follows records from it (#58)', async () => {
      stubListings({ err: exited(), out: `${MIC}\n${CABLE}` })
      await AudioRecorder.probe()

      AudioRecorder.forgetProbeProblem() // what saving a setting that is not the ffmpeg path does
      await AudioRecorder.probe()

      expect(execFileMock).toHaveBeenCalledTimes(1) // not asked again
      new AudioRecorder().start('default')
      expect(input()).toBe('audio=CABLE Output (VB-Audio Virtual Cable)')
      expect(input()).not.toBe('audio=default')
    })

    it('forgetProbeProblem() lets a failed probe run again at once, without waiting the 30 s', async () => {
      stubListings({ err: timedOut(), out: '' }, { err: exited(), out: MIC })
      await AudioRecorder.probe()
      AudioRecorder.forgetProbeProblem()
      await AudioRecorder.probe()
      expect(AudioRecorder.autoDeviceProblem()).toBeNull()
    })

    it('a changed ffmpeg path (resetProbe) drops the device, and the next probe picks it again', async () => {
      stubListings({ err: exited(), out: MIC }, { err: exited(), out: CABLE })
      await AudioRecorder.probe()
      AudioRecorder.resetProbe()
      // Unknown until probed again: this start begins that lookup, and says so.
      expect(() => new AudioRecorder().start('default')).toThrow(/still looking for the audio device/i)

      await AudioRecorder.probe()
      new AudioRecorder().start('default')
      expect(input()).toBe('audio=CABLE Output (VB-Audio Virtual Cable)')
    })

    it('a probe that finishes after resetProbe() does not leave its failure behind', async () => {
      const pending: ExecFileCallback[] = []
      execFileMock.mockReset()
      execFileMock.mockImplementation((_b: string, _a: string[], _o: unknown, cb: ExecFileCallback) => {
        pending.push(cb)
      })
      const stale = AudioRecorder.probe()
      await vi.waitFor(() => expect(pending).toHaveLength(1))
      AudioRecorder.resetProbe()
      const fresh = AudioRecorder.probe()
      await vi.waitFor(() => expect(pending).toHaveLength(2))

      // The new binary finishes its listing and finds no audio device ...
      pending[1](exited(), '', `[dshow @ 0000]  "Integrated Camera" (video)\n${END}`)
      await fresh
      pending[0](timedOut(), '', '') // ... and the old run times out last
      await stale

      // The old run's failure must not replace what the new one found: "none", not "unknown".
      expect(AudioRecorder.autoDeviceProblem()).toMatch(/no audio capture device was found/i)
    })

    it('a named device never needs the probe, and an old raw device id is used as a name', () => {
      stubListings({ err: timedOut(), out: '' })
      new AudioRecorder().start('dshow:audio=Line In')
      expect(input()).toBe('audio=Line In')
      new AudioRecorder().start('Line In (legacy id)')
      expect(input()).toBe('audio=Line In (legacy id)')
      expect(execFileMock).not.toHaveBeenCalled() // no listing was run for either
    })

    it('a song change that finds no device starts the lookup again for the next song, without waiting for a click', async () => {
      stubListings({ err: timedOut(), out: '' }, { err: exited(), out: MIC })
      await AudioRecorder.probe() // failed: nothing known
      vi.setSystemTime(Date.now() + 31_000)

      expect(() => new AudioRecorder().start('default')).toThrow(/still looking for the audio device/i) // this song can't be recorded ...
      await vi.waitFor(() => expect(execFileMock).toHaveBeenCalledTimes(2)) // ... but the lookup runs again
      await AudioRecorder.probe() // joins it
      new AudioRecorder().start('default') // the next song change
      expect(input()).toBe('audio=Microphone (Realtek(R) Audio)')
    })

    it('a song change during a running lookup is told the lookup is still running, not that ffmpeg failed', async () => {
      const pending: ExecFileCallback[] = []
      execFileMock.mockReset()
      execFileMock.mockImplementation((_b: string, _a: string[], _o: unknown, cb: ExecFileCallback) => {
        pending.push(cb)
      })
      const running = AudioRecorder.probe()
      await vi.waitFor(() => expect(pending).toHaveLength(1))

      let message = ''
      try {
        new AudioRecorder().start('default')
      } catch (err) {
        message = (err as Error).message
      }
      expect(message).toMatch(/still looking for the audio device/i)
      expect(message).not.toMatch(/ffmpeg path/i)
      expect(spawnMock).not.toHaveBeenCalled()

      pending[0](exited(), '', `${MIC}\n${END}`)
      await running
      new AudioRecorder().start('default')
      expect(input()).toBe('audio=Microphone (Realtek(R) Audio)')
    })

    describe('pressing record looks again (probe({ refresh: true }))', () => {
      it('notices that the device was unplugged: a finished listing without it drops it', async () => {
        stubListings({ err: exited(), out: CABLE }, { err: exited(), out: '[dshow @ 0000]  "Integrated Camera" (video)' })
        await AudioRecorder.probe()
        expect(AudioRecorder.autoDeviceProblem()).toBeNull()

        await AudioRecorder.probe({ refresh: true })

        expect(AudioRecorder.autoDeviceProblem()).toMatch(/no audio capture device was found/i)
        expect(() => new AudioRecorder().start('default')).toThrow(/no audio capture device was found/i)
        expect(spawnMock).not.toHaveBeenCalled() // not started on the unplugged cable
      })

      it('picks up a different device that is there now', async () => {
        stubListings({ err: exited(), out: MIC }, { err: exited(), out: `${MIC}\n${CABLE}` })
        await AudioRecorder.probe()
        await AudioRecorder.probe({ refresh: true })

        new AudioRecorder().start('default')
        expect(input()).toBe('audio=CABLE Output (VB-Audio Virtual Cable)')
      })

      it('keeps the known device when the new listing times out: unknown is not "gone"', async () => {
        stubListings({ err: exited(), out: CABLE }, { err: timedOut(), out: '' })
        await AudioRecorder.probe()
        await AudioRecorder.probe({ refresh: true })

        expect(AudioRecorder.autoDeviceProblem()).toBeNull()
        new AudioRecorder().start('default')
        expect(input()).toBe('audio=CABLE Output (VB-Audio Virtual Cable)')
      })

      it('keeps the known device when the listing is cut off after a microphone', async () => {
        stubListings({ err: exited(), out: CABLE }, { err: timedOut(), out: MIC })
        await AudioRecorder.probe()
        await AudioRecorder.probe({ refresh: true })

        new AudioRecorder().start('default')
        expect(input()).toBe('audio=CABLE Output (VB-Audio Virtual Cable)')
      })

      it('ignores the 30 s wait after a failure (it is a user action) but shares a lookup that is running', async () => {
        stubListings({ err: timedOut(), out: '' }, { err: exited(), out: MIC })
        await AudioRecorder.probe() // failed: the wait starts
        const a = AudioRecorder.probe({ refresh: true })
        const b = AudioRecorder.probe({ refresh: true })
        await Promise.all([a, b])

        expect(execFileMock).toHaveBeenCalledTimes(2) // one failed run + one shared refresh
        expect(AudioRecorder.autoDeviceProblem()).toBeNull()
      })

      it('a plain probe() still answers at once when a device is known', async () => {
        stubListings({ err: exited(), out: MIC })
        await AudioRecorder.probe()
        await AudioRecorder.probe()
        expect(execFileMock).toHaveBeenCalledTimes(1)
      })
    })

    it('failed song starts inside the 30 s wait do not start more lookups', async () => {
      stubListings({ err: timedOut(), out: '' })
      await AudioRecorder.probe()
      for (let i = 0; i < 5; i++) expect(() => new AudioRecorder().start('default')).toThrow()
      expect(execFileMock).toHaveBeenCalledTimes(1)
    })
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

/** The Nth process spawn() handed out. */
const procAt = (n: number): FakeChildProcess => spawnMock.mock.results[n].value as FakeChildProcess

describe('AudioRecorder stop and exit handling', () => {
  beforeEach(() => {
    spawnMock.mockReset()
    spawnMock.mockImplementation(() => new FakeChildProcess())
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  // ── #52: a close or error belongs to its own process ────────────────────

  it('a late close from a force-killed process leaves the next recording untouched', async () => {
    const recorder = new AudioRecorder()
    const stopped = vi.fn()
    recorder.on('stopped', stopped)
    const pathA = recorder.start('dshow:audio=Mic')

    // The stop gives up after 500 ms and kills the process, which has not exited yet.
    const stopA = recorder.stop()
    await vi.advanceTimersByTimeAsync(500)
    await expect(stopA).resolves.toBe(pathA)
    expect(procAt(0).kill).toHaveBeenCalledWith('SIGKILL')
    expect(recorder.isRunning).toBe(false)

    // A new recording starts on the same object, then the old process finally closes.
    const pathB = recorder.start('dshow:audio=Mic')
    procAt(0).emit('close', null, 'SIGKILL')

    expect(recorder.isRunning).toBe(true)
    expect(stopped).not.toHaveBeenCalled()
    // ...and the new run still stops with its own file.
    const stopB = recorder.stop({ fast: true })
    procAt(1).emit('close', null, 'SIGKILL')
    await expect(stopB).resolves.toBe(pathB)
    expect(stopped).toHaveBeenCalledTimes(1)
    expect(stopped.mock.calls[0][0]).toBe(pathB)
  })

  it('a late error from a superseded process is not reported against the new recording', async () => {
    const recorder = new AudioRecorder()
    const onError = vi.fn()
    recorder.on('error', onError)
    recorder.start('dshow:audio=Mic')
    const stopA = recorder.stop({ fast: true })
    await vi.advanceTimersByTimeAsync(120)
    await stopA
    recorder.start('dshow:audio=Mic')

    procAt(0).emit('error', new Error('kill EPERM'))

    expect(onError).not.toHaveBeenCalled()
    expect(recorder.isRunning).toBe(true)
  })

  it('a late silence line from a superseded process raises no warning for the new recording', async () => {
    const recorder = new AudioRecorder()
    const warn = vi.fn()
    recorder.on('silence-warning', warn)
    recorder.start('dshow:audio=Mic')
    const stopA = recorder.stop({ fast: true })
    await vi.advanceTimersByTimeAsync(120)
    await stopA
    recorder.start('dshow:audio=Mic')

    procAt(0).stderr.emit('data', Buffer.from('[silencedetect @ 0] silence_start: 12.5\n'))

    expect(warn).not.toHaveBeenCalled()
  })

  it('a throwing "stopped" listener still leaves the recorder idle and usable', () => {
    const recorder = new AudioRecorder()
    recorder.on('stopped', () => {
      throw new Error('listener bug')
    })
    recorder.start('dshow:audio=Mic')

    expect(() => procAt(0).emit('close', 0, null)).toThrow('listener bug')

    expect(recorder.isRunning).toBe(false)
    expect(() => recorder.start('dshow:audio=Mic')).not.toThrow()
    expect(spawnMock).toHaveBeenCalledTimes(2)
  })

  it('stop() still settles when a "stopped" listener registered before it throws', async () => {
    const recorder = new AudioRecorder()
    recorder.on('stopped', () => {
      throw new Error('listener bug')
    })
    const path = recorder.start('dshow:audio=Mic')
    const stop = recorder.stop()

    expect(() => procAt(0).emit('close', 0, null)).toThrow('listener bug')
    await vi.advanceTimersByTimeAsync(500)

    await expect(stop).resolves.toBe(path)
    expect(recorder.listenerCount('stopped')).toBe(1) // only the throwing one: stop() removed its own
  })

  it('reports an exit with a non-zero code during a graceful stop as abnormal', async () => {
    const recorder = new AudioRecorder()
    const seen: RecorderExit[] = []
    recorder.on('stopped', (_path, exit) => seen.push(exit))
    const path = recorder.start('dshow:audio=Mic')

    const stop = recorder.stop()
    procAt(0).emit('close', 1, null) // ffmpeg died on its own while finishing the file

    await expect(stop).resolves.toBe(path)
    expect(recorder.lastExit).toEqual({ code: 1, signal: null, killed: false, abnormal: true })
    expect(seen).toEqual([recorder.lastExit])
  })

  it('reports a clean exit after "q" as normal', async () => {
    const recorder = new AudioRecorder()
    recorder.start('dshow:audio=Mic')

    const stop = recorder.stop()
    expect(procAt(0).stdin.write).toHaveBeenCalledWith('q')
    procAt(0).emit('close', 0, null)
    await stop

    expect(recorder.lastExit).toEqual({ code: 0, signal: null, killed: false, abnormal: false })
  })

  it('does not call our own kill abnormal', async () => {
    const recorder = new AudioRecorder()
    recorder.start('dshow:audio=Mic')

    const stop = recorder.stop({ fast: true })
    procAt(0).emit('close', null, 'SIGKILL')
    await stop

    expect(recorder.lastExit).toEqual({ code: null, signal: 'SIGKILL', killed: true, abnormal: false })
  })

  it('does not call a quit-time killAll() abnormal', () => {
    const recorder = new AudioRecorder()
    recorder.start('dshow:audio=Mic')

    AudioRecorder.killAll()
    procAt(0).emit('close', null, 'SIGKILL')

    expect(recorder.lastExit?.abnormal).toBe(false)
  })

  it('treats a process that dies by itself with no code as abnormal', () => {
    const recorder = new AudioRecorder()
    recorder.start('dshow:audio=Mic')

    procAt(0).emit('close', null, 'SIGSEGV')

    expect(recorder.lastExit).toEqual({ code: null, signal: 'SIGSEGV', killed: false, abnormal: true })
  })

  it('stays idle and usable when spawn() throws on the spot', async () => {
    spawnMock.mockImplementationOnce(() => {
      throw new Error('spawn EACCES')
    })
    const recorder = new AudioRecorder()

    expect(() => recorder.start('dshow:audio=Mic')).toThrow('spawn EACCES')
    expect(recorder.isRunning).toBe(false)
    expect(recorder.lastExit).toBeNull()
    await expect(recorder.stop()).rejects.toThrow('Recorder not running')

    expect(() => recorder.start('dshow:audio=Mic')).not.toThrow()
    expect(recorder.isRunning).toBe(true)
  })

  it('does not crash the app on a write to ffmpeg\'s stdin after it exited (EPIPE)', () => {
    const recorder = new AudioRecorder()
    recorder.start('dshow:audio=Mic')

    // An EventEmitter with no 'error' listener throws, as an unhandled stream error would.
    expect(() => procAt(0).stdin.emit('error', new Error('write EPIPE'))).not.toThrow()
  })

  it('an error about a process that is still alive does not end the run, and quit can still kill it', () => {
    const recorder = new AudioRecorder()
    const onError = vi.fn()
    recorder.on('error', onError)
    const path = recorder.start('dshow:audio=Mic')
    procAt(0).pid = 4242 // alive: e.g. kill() failed with EPERM

    procAt(0).emit('error', new Error('kill EPERM'))

    expect(onError).toHaveBeenCalledTimes(1)
    expect(recorder.isRunning).toBe(true) // what TrackSplitter's "ignore an error while ffmpeg is alive" reads
    AudioRecorder.killAll()
    expect(procAt(0).kill).toHaveBeenCalledWith('SIGKILL')

    // When it really exits, 'close' reports the file as usual.
    const stopped = vi.fn()
    recorder.on('stopped', stopped)
    procAt(0).emit('close', null, 'SIGKILL')
    expect(stopped.mock.calls[0][0]).toBe(path)
    expect(recorder.isRunning).toBe(false)
  })

  it('an error from a process that never started ends the run, and its close then clears it', () => {
    const recorder = new AudioRecorder()
    const onError = vi.fn()
    const stopped = vi.fn()
    recorder.on('error', onError)
    recorder.on('stopped', stopped)
    const path = recorder.start('dshow:audio=Mic') // pid stays undefined: spawn ENOENT

    procAt(0).emit('error', new Error('spawn ENOENT'))
    expect(onError).toHaveBeenCalledTimes(1)
    expect(recorder.isRunning).toBe(false)
    procAt(0).emit('close', -2, null) // Node follows a failed spawn with 'close'

    expect(stopped).toHaveBeenCalledWith(path, expect.objectContaining({ code: -2, abnormal: true }))
    expect(() => recorder.start('dshow:audio=Mic')).not.toThrow()
  })

  it('a stop rejects when the process reports an error, and the still-live run stays stoppable', async () => {
    const recorder = new AudioRecorder()
    recorder.on('error', () => {})
    const path = recorder.start('dshow:audio=Mic')
    procAt(0).pid = 4242

    const stop = recorder.stop({ fast: true })
    procAt(0).emit('error', new Error('kill EPERM'))
    await expect(stop).rejects.toThrow('kill EPERM')
    expect(recorder.isRunning).toBe(true)

    const again = recorder.stop({ fast: true })
    procAt(0).emit('close', null, 'SIGKILL')
    await expect(again).resolves.toBe(path)
  })

  it('a kill that failed does not hide that ffmpeg died on its own', async () => {
    const recorder = new AudioRecorder()
    recorder.start('dshow:audio=Mic')
    procAt(0).kill.mockReturnValue(false) // not delivered

    const stop = recorder.stop({ fast: true })
    procAt(0).emit('close', 1, null)
    await stop

    expect(recorder.lastExit).toEqual({ code: 1, signal: null, killed: false, abnormal: true })
  })

  it('a silence line that arrives after a stop gave up on the process raises no warning', async () => {
    const recorder = new AudioRecorder()
    const warn = vi.fn()
    recorder.on('silence-warning', warn)
    recorder.start('dshow:audio=Mic')
    const stop = recorder.stop({ fast: true })
    await vi.advanceTimersByTimeAsync(120) // gave up waiting: isRunning is false, ffmpeg still closing
    await stop

    procAt(0).stderr.emit('data', Buffer.from('[silencedetect @ 0] silence_start: 12.5\n'))

    expect(warn).not.toHaveBeenCalled()
  })

  it('two stops at once both get the same file, and neither leaves a listener or timer behind', async () => {
    const recorder = new AudioRecorder()
    const path = recorder.start('dshow:audio=Mic')

    const first = recorder.stop()
    const second = recorder.stop()
    procAt(0).emit('close', 0, null)

    await expect(first).resolves.toBe(path)
    await expect(second).resolves.toBe(path)
    expect(recorder.listenerCount('stopped')).toBe(0)
    expect(recorder.listenerCount('error')).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(procAt(0).kill).not.toHaveBeenCalled()
  })

  it('killAll() during a pending graceful stop leaves the stop to settle on the close', async () => {
    const recorder = new AudioRecorder()
    const path = recorder.start('dshow:audio=Mic')
    const stop = recorder.stop()

    AudioRecorder.killAll()
    procAt(0).emit('close', null, 'SIGKILL')

    await expect(stop).resolves.toBe(path)
    expect(recorder.lastExit?.abnormal).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a fast stop whose stdin write is never attempted still settles when the process is gone', async () => {
    const recorder = new AudioRecorder()
    const path = recorder.start('dshow:audio=Mic')
    procAt(0).stdin.write.mockImplementation(() => {
      throw new Error('write after end')
    })

    const stop = recorder.stop({ fast: true })
    await vi.advanceTimersByTimeAsync(120)

    await expect(stop).resolves.toBe(path)
    expect(procAt(0).stdin.write).not.toHaveBeenCalled()
  })

  // ── #44: fast stop on Windows ───────────────────────────────────────────

  it('fast stop kills the process once, directly, without a SIGINT step', async () => {
    const recorder = new AudioRecorder()
    const path = recorder.start('dshow:audio=Mic')

    const stop = recorder.stop({ fast: true })
    expect(procAt(0).kill).toHaveBeenCalledTimes(1)
    expect(procAt(0).kill).toHaveBeenCalledWith('SIGKILL')
    expect(procAt(0).stdin.write).not.toHaveBeenCalled()

    procAt(0).emit('close', null, 'SIGKILL') // the file is closed: this is what a caller should wait for
    await expect(stop).resolves.toBe(path)
    await vi.advanceTimersByTimeAsync(1000)
    expect(procAt(0).kill).toHaveBeenCalledTimes(1) // no later escalation
  })

  it('fast stop gives up waiting for the close after 120 ms, with isRunning already false', async () => {
    const recorder = new AudioRecorder()
    const path = recorder.start('dshow:audio=Mic')

    const stop = recorder.stop({ fast: true })
    await vi.advanceTimersByTimeAsync(119)
    expect(recorder.isRunning).toBe(true)
    await vi.advanceTimersByTimeAsync(1)

    await expect(stop).resolves.toBe(path)
    expect(recorder.isRunning).toBe(false)
  })

  it('a stop timer never kills a recording started after it', async () => {
    const recorder = new AudioRecorder()
    recorder.start('dshow:audio=Mic')
    const stopA = recorder.stop() // graceful: its 500 ms timer is armed
    procAt(0).emit('close', 0, null) // ffmpeg finished in time
    await stopA

    recorder.start('dshow:audio=Mic') // the next song
    await vi.advanceTimersByTimeAsync(1000)

    expect(procAt(1).kill).not.toHaveBeenCalled()
    expect(recorder.isRunning).toBe(true)
  })

  it('a stop timer that is still pending when another stop gave up never touches a recording started after that', async () => {
    const recorder = new AudioRecorder()
    const path = recorder.start('dshow:audio=Mic')
    const first = recorder.stop() // graceful: gives up at 500 ms
    await vi.advanceTimersByTimeAsync(300)
    const second = recorder.stop() // a double press: its own timer gives up at 800 ms
    await vi.advanceTimersByTimeAsync(200) // 500 ms: the first stop gives up and kills the old process
    await expect(first).resolves.toBe(path)
    expect(recorder.isRunning).toBe(false)

    recorder.start('dshow:audio=Mic') // the next song starts while the old process is still closing
    await vi.advanceTimersByTimeAsync(400) // 900 ms: the second timer fires

    // It settles with the old file, and leaves the new recording alone.
    await expect(second).resolves.toBe(path)
    expect(recorder.isRunning).toBe(true)
    expect(procAt(1).kill).not.toHaveBeenCalled()
  })

  it('graceful stop writes q, then kills a process that has not finished after 500 ms', async () => {
    const recorder = new AudioRecorder()
    const path = recorder.start('dshow:audio=Mic')

    const stop = recorder.stop()
    expect(procAt(0).stdin.write).toHaveBeenCalledWith('q')
    expect(procAt(0).stdin.end).toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(499)
    expect(procAt(0).kill).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)

    await expect(stop).resolves.toBe(path)
    expect(procAt(0).kill).toHaveBeenCalledWith('SIGKILL')
    expect(recorder.isRunning).toBe(false)
  })

  it('graceful stop kills at once when ffmpeg cannot be asked to quit', async () => {
    const recorder = new AudioRecorder()
    recorder.start('dshow:audio=Mic')
    procAt(0).stdin.write.mockImplementation(() => {
      throw new Error('write after end')
    })

    const stop = recorder.stop()
    procAt(0).emit('close', null, 'SIGKILL')

    await stop
    expect(procAt(0).kill).toHaveBeenCalledWith('SIGKILL')
    expect(recorder.lastExit?.abnormal).toBe(false)
  })

  it('stop() on a recorder that is not running rejects', async () => {
    await expect(new AudioRecorder().stop()).rejects.toThrow('Recorder not running')
  })

  // ── #37: the stderr buffer stays small ──────────────────────────────────

  it('sees silence start and end in \\r-terminated stderr, as ffmpeg writes between progress lines', () => {
    const recorder = new AudioRecorder()
    const warn = vi.fn()
    const detected = vi.fn()
    recorder.on('silence-warning', warn)
    recorder.on('audio-detected', detected)
    recorder.start('dshow:audio=Mic')
    const err = procAt(0).stderr

    err.emit('data', Buffer.from('size=       0kB time=00:00:01.00 bitrate=N/A speed=1x    \r'))
    err.emit('data', Buffer.from('[silencedetect @ 0] silence_start: 12.5\r'))
    expect(warn).toHaveBeenCalledTimes(1)
    err.emit('data', Buffer.from('[silencedetect @ 0] silence_end: 20.1 | silence_duration: 7.6\r\n'))
    expect(detected).toHaveBeenCalledTimes(1)
  })

  it('sees a silence line that arrives split across two chunks', () => {
    const recorder = new AudioRecorder()
    const warn = vi.fn()
    recorder.on('silence-warning', warn)
    recorder.start('dshow:audio=Mic')

    procAt(0).stderr.emit('data', Buffer.from('[silencedetect @ 0] silence_st'))
    expect(warn).not.toHaveBeenCalled()
    procAt(0).stderr.emit('data', Buffer.from('art: 3.0\n'))

    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('createLineSplitter', () => {
  const collect = (max?: number): { lines: string[]; feed: LineSplitter } => {
    const lines: string[] = []
    return { lines, feed: createLineSplitter((l) => lines.push(l), max) }
  }

  it('splits on \\r, \\n and \\r\\n, and skips blank lines', () => {
    const { lines, feed } = collect()
    feed('a\rb\nc\r\nd\r\r\ne\n')
    expect(lines).toEqual(['a', 'b', 'c', 'd', 'e'])
  })

  it('a \\r\\n pair split across two chunks gives one line, not a line and a stray one', () => {
    const { lines, feed } = collect()
    feed('silence_start: 3\r')
    feed('\nsilence_end: 9\r\n')
    expect(lines).toEqual(['silence_start: 3', 'silence_end: 9'])
  })

  it('holds back an unfinished line until the rest arrives', () => {
    const { lines, feed } = collect()
    feed('silence_st')
    expect(lines).toEqual([])
    feed('art\r')
    expect(lines).toEqual(['silence_start'])
  })

  it('passes on each \\r-terminated progress line as it arrives, instead of holding it for a \\n', () => {
    const { lines, feed } = collect()
    // A splitter on \n alone would have passed on none of these and be holding all of them.
    for (let i = 1; i <= 1000; i++) {
      feed('size=       0kB time=00:00:01.00 bitrate=N/A speed=1x    \r')
      expect(lines).toHaveLength(i)
    }
  })

  it('keeps only a bounded part of a line that never ends', () => {
    const { lines, feed } = collect()
    for (let i = 0; i < 100; i++) {
      feed('x'.repeat(10_000)) // 1 MB in all, with no terminator
      // What is held back between chunks, not only what comes out at the end.
      expect(feed.retained).toBeLessThanOrEqual(STDERR_LINE_CAP)
    }
    expect(lines).toEqual([])
    feed('\n')
    expect(feed.retained).toBe(0)
    expect(lines).toHaveLength(1)
    expect(lines[0].length).toBe(STDERR_LINE_CAP)
  })

  it('still passes on a line that was long and then ended, and the line after it is whole', () => {
    const { lines, feed } = collect(16)
    feed('y'.repeat(100) + '\nsilence_end\n')
    expect(lines).toEqual(['y'.repeat(16), 'silence_end'])
  })
})

describe('recording a player', () => {
  class FakeHelper extends FakeChildProcess {
    stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() })
    stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() })
    pid = 7
    say(line: object): void {
      this.stdout.emit('data', JSON.stringify(line) + '\n')
    }
  }
  let helpers: FakeHelper[]
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    helpers = []
    spawnMock.mockReset()
    spawnMock.mockImplementation(() => {
      const helper = new FakeHelper()
      helpers.push(helper)
      return helper
    })
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('starts the helper for that player, not ffmpeg', () => {
    const path = new AudioRecorder().start('player:some.player')
    expect(spawnMock.mock.calls[0].slice(0, 2)).toEqual(['C:\\fake\\GsmtcHelper.exe', ['--capture', 'some.player', path]])
  })

  it('starts nothing when the player is not known, and can be used again', () => {
    const recorder = new AudioRecorder()
    expect(() => recorder.start('player')).toThrow(/no player is known/i)
    expect(spawnMock).not.toHaveBeenCalled()
    expect(recorder.isRunning).toBe(false)
    recorder.start('player:a')
    expect(recorder.isRunning).toBe(true)
  })

  it('passes on when the first sound was, also when the line comes in two parts', () => {
    const launchedAt = Date.now()
    const path = new AudioRecorder().start('player:a')
    const line = JSON.stringify({ capture: 'started', rate: 48000, processId: 1, firstAudioAt: launchedAt + 700 }) + '\n'
    helpers[0].stdout.emit('data', line.slice(0, 20))
    helpers[0].stdout.emit('data', line.slice(20))
    expect(captureLagSec(path, launchedAt)).toBeCloseTo(0.76, 3)
  })

  it('reports silence, sound and a closed player, and records on', () => {
    const recorder = new AudioRecorder()
    const seen: string[] = []
    for (const event of ['silence-warning', 'audio-detected', 'player-closed'] as const) recorder.on(event as 'silence-warning', () => seen.push(event))
    recorder.start('player:a')
    helpers[0].say({ capture: 'silence' })
    helpers[0].stdout.emit('data', 'not json\n')
    helpers[0].say({ capture: 'sound' })
    helpers[0].say({ capture: 'playerClosed' })
    expect(seen).toEqual(['silence-warning', 'audio-detected', 'player-closed'])
    expect(recorder.isRunning).toBe(true)
  })

  it('says why when the player was not found, until the next start', () => {
    const recorder = new AudioRecorder()
    recorder.start('player:a')
    helpers[0].say({ capture: 'stopped', reason: 'notFound', message: 'Which one?' })
    helpers[0].emit('close', 1, null)
    expect(recorder.problem).toBe('Which one?')
    expect(recorder.lastExit?.abnormal).toBe(true)
    recorder.start('player:a')
    expect(recorder.problem).toBeNull()
  })

  it('keeps a technical failure out of what the user reads', () => {
    const recorder = new AudioRecorder()
    recorder.start('player:a')
    helpers[0].say({ capture: 'stopped', reason: 'failed', message: '0x88890004' })
    expect(recorder.problem).toBeNull()
  })

  it('ignores what an earlier helper still says', () => {
    const recorder = new AudioRecorder()
    const onSilence = vi.fn()
    recorder.on('silence-warning', onSilence)
    recorder.start('player:a')
    helpers[0].emit('close', 0, null)
    recorder.start('player:b')
    helpers[0].say({ capture: 'silence' })
    helpers[0].say({ capture: 'stopped', reason: 'notFound', message: 'late' })
    expect(onSilence).not.toHaveBeenCalled()
    expect(recorder.problem).toBeNull()
  })

  it('asks the helper to stop with "q", as it does ffmpeg', async () => {
    const recorder = new AudioRecorder()
    const path = recorder.start('player:a')
    const stopped = recorder.stop()
    expect(helpers[0].stdin.write).toHaveBeenCalledWith('q')
    helpers[0].emit('close', 0, null)
    expect(await stopped).toBe(path)
    expect(recorder.lastExit?.abnormal).toBe(false)
  })
})

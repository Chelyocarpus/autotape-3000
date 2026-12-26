import { ChildProcess, spawn } from 'child_process'
import { EventEmitter } from 'events'
import { tmpdir } from 'os'
import { join } from 'path'
import { randomUUID } from 'crypto'
import { getFfmpegPath, resolveFfmpegPath } from './FfmpegResolver'
import { log, logWarn } from './log'
import { listDshowDevices } from './ffmpegRun'
import { replaceSong, runToTempThenReplace, type PlaceFile } from './AudioEncoder'
import { helperPath } from './PlayerHelper'
import { noteFirstAudio } from './cutTiming'
import { AUTO_DEVICE_ID, PLAYER_DEVICE_ID, PLAYER_PREFIX, parseDshowAudioNames, pickAutoDevice } from '../../shared/audioDevice'
import { createLineSplitter } from './stderrLines'

/** How the capture process ended. */
export interface RecorderExit {
  code: number | null
  signal: NodeJS.Signals | null
  /** True when this app force-killed the process (fast stop, a stop that timed out, quit), so its exit code says nothing. */
  killed: boolean
  /** The process ended on its own with a non-zero code or a signal: the file may be cut short or damaged. */
  abnormal: boolean
}

/** Longest a fast stop waits for ffmpeg to be gone after killing it before it reports the file anyway. */
const FAST_STOP_WAIT_MS = 120
/** Longest a graceful stop waits for ffmpeg to finish the file after `q` before it kills it. */
const GRACEFUL_STOP_WAIT_MS = 500
/**
 * After a device probe that found nothing or could not finish, how long the next call to probe()
 * answers from that result instead of running ffmpeg again. It stops a machine with no device (or a
 * stuck ffmpeg) from paying the probe's wait at every song change. Saving a setting, the Detect
 * button and a path change all end it early.
 */
const PROBE_RETRY_AFTER_MS = 30_000

/** A line the helper prints while it records (see native/gsmtc-helper/PlayerCapture.cs). */
interface CaptureLine {
  capture?: string
  reason?: string
  message?: string
  firstAudioAt?: number
  lostFrames?: number
  processId?: number
  rate?: number
}

/** Why "Automatic" has no device to record from. */
type AutoDeviceProblem = { kind: 'none' | 'unknown'; at: number }

export declare interface AudioRecorder {
  on(event: 'started', listener: () => void): this
  on(event: 'stopped', listener: (filePath: string, exit: RecorderExit) => void): this
  on(event: 'error', listener: (err: Error) => void): this
  on(event: 'silence-warning', listener: () => void): this
  on(event: 'audio-detected', listener: () => void): this
  /** The program being recorded was closed. The recording runs on, but nothing more will be heard in it. */
  on(event: 'player-closed', listener: () => void): this
}

export class AudioRecorder extends EventEmitter {
  /**
   * What the "Automatic" device (AUTO_DEVICE_ID) records from: a loopback device if one exists, else
   * the first device. Only ever set from a device listing that ran to the end and found a device;
   * `undefined` means "not known", never "there is none" (that is _autoProblem).
   */
  private static _autoDshowInput: string | undefined = undefined
  /** The last probe that found no device or could not finish, kept apart from the success above and only until PROBE_RETRY_AFTER_MS has passed. */
  private static _autoProblem: AutoDeviceProblem | null = null
  /** The probe in flight; cleared when it ends, so a probe is only shared while it is running. */
  private static _probePromise: Promise<void> | null = null
  /** Bumped by resetProbe(); a probe only records its result while its own number is still current. */
  private static _probeGeneration = 0

  // Every currently-spawned capture process (main + pre-warmed recorder), tracked so
  // the app can force-kill them on quit instead of leaving dshow capture running.
  private static _liveProcesses = new Set<ChildProcess>()
  // Processes this app killed on purpose, so their exit is not mistaken for a crash.
  private static _forceKilled = new WeakSet<ChildProcess>()

  /**
   * Force-kill a capture process. It counts as "killed by us" only when the signal was delivered
   * (kill() returns false when it failed, or when the process had already exited): a failed kill
   * must not hide a process that died on its own.
   */
  private static _forceKill(proc: ChildProcess): void {
    if (proc.kill('SIGKILL')) AudioRecorder._forceKilled.add(proc)
  }

  /**
   * Force-kill every tracked capture process. Call from app quit handlers.
   *
   * Robustness / pitfalls guarded against:
   * - Indefinite orphaned capture: unlike the transcode/retrim ffmpeg calls (which
   *   are short, self-terminating execFile invocations), a capture process never
   *   stops on its own — it keeps writing to its temp WAV and holding the dshow
   *   device open for as long as the OS lets it run, so quit paths must reap it
   *   explicitly rather than assuming process exit will clean it up.
   * - Double-kill / already-exited process: `kill()` on an already-dead process is
   *   a documented no-op in Node, so no live-check is needed before calling it.
   * - Only reachable on a graceful quit (window close, app.quit(), OS logoff) —
   *   a hard kill of the Electron process itself (Task Manager "End task", crash)
   *   terminates this code before it can run; that gap needs an OS-level fix
   *   (e.g. a Windows Job Object) which is out of scope for pure Node/Electron.
   */
  static killAll(): void {
    for (const proc of AudioRecorder._liveProcesses) {
      AudioRecorder._forceKill(proc)
    }
    AudioRecorder._liveProcesses.clear()
  }

  /**
   * Look up the device "Automatic" records from, off the main thread, so the first recording start
   * never blocks the event loop. Safe to await concurrently: callers share the probe that is running.
   * Resolves once the probe has ended, whatever it found: read the outcome with autoDeviceProblem().
   *
   * `refresh: true` is for a user action (pressing record): it looks again even when a device is
   * already known, so a device that was unplugged since is noticed. It ignores the wait after a
   * failure and shares a lookup that is already running. The known device is replaced only by a
   * finished listing: a listing that could not finish leaves it in place (see _doProbe).
   *
   * Robustness / pitfalls guarded against:
   * - A failure remembered as the answer: only a listing that ran to the end and found a device is
   *   kept. A timeout, a failed run, a cut-off list or an empty list is "unknown" or "none" and is
   *   kept separately (_autoProblem) for PROBE_RETRY_AFTER_MS, then the next call tries again.
   * - Retry storms: at most one ffmpeg run per PROBE_RETRY_AFTER_MS while it keeps failing, unless a
   *   user action (forgetProbeProblem, resetProbe, refresh) ends the wait early, and never two at
   *   once (the in-flight probe is shared). A clock that moved backwards gives a negative wait,
   *   which counts as over, so a wrong clock can't block the probe for hours.
   * - A device that is gone: a stored device is dropped only by a finished listing that holds no audio
   *   device, never by a timeout or a failed run (unknown is not "gone").
   */
  static probe(options?: { refresh?: boolean }): Promise<void> {
    const refresh = options?.refresh === true
    if (!refresh && AudioRecorder._autoDshowInput !== undefined) return Promise.resolve()
    if (AudioRecorder._probePromise) return AudioRecorder._probePromise
    const problem = AudioRecorder._autoProblem
    if (problem && !refresh) {
      const waited = Date.now() - problem.at
      if (waited >= 0 && waited < PROBE_RETRY_AFTER_MS) return Promise.resolve()
    }
    const generation = AudioRecorder._probeGeneration
    const run: Promise<void> = AudioRecorder._doProbe(generation).finally(() => {
      if (AudioRecorder._probePromise === run) AudioRecorder._probePromise = null
    })
    AudioRecorder._probePromise = run
    return run
  }

  /**
   * Forget everything the probe knows, so the next call to probe() runs again. Call this when the
   * ffmpeg path changes: a different binary may list different devices. A late result from the probe
   * that was running is dropped.
   */
  static resetProbe(): void {
    AudioRecorder._probeGeneration++
    AudioRecorder._probePromise = null
    AudioRecorder._autoDshowInput = undefined
    AudioRecorder._autoProblem = null
  }

  /**
   * Let the next call to probe() run again without throwing away a device that was found. For a user
   * action that proves nothing changed about ffmpeg (saving an unrelated setting) but may follow a
   * fix, such as plugging in a cable.
   */
  static forgetProbeProblem(): void {
    AudioRecorder._autoProblem = null
  }

  /**
   * Why "Automatic" can't record right now, as a sentence for the user, or null when it can. Reads the
   * state only: call after `await AudioRecorder.probe()`.
   *
   * A lookup that is still running is said to be running: its outcome is not known yet, so it must not
   * be blamed on ffmpeg or its path.
   */
  static autoDeviceProblem(): string | null {
    if (AudioRecorder._autoDshowInput !== undefined) return null
    if (AudioRecorder._autoProblem?.kind === 'none') {
      return 'No audio capture device was found. Plug in or enable one (a virtual audio cable or Stereo Mix), or choose a device in Settings.'
    }
    if (AudioRecorder._probePromise) {
      return 'Autotape is still looking for the audio device. Try again in a moment.'
    }
    return 'Autotape could not read the list of audio devices from ffmpeg. Try again in a moment, check the ffmpeg path in Settings, or choose a device there.'
  }

  /**
   * Robustness / pitfalls guarded against:
   * - A late result from a superseded probe: the user can save a new ffmpeg path while the first
   *   probe (old binary) is still listing devices. resetProbe() bumps the generation, so the old
   *   probe's result, or its failure, is dropped instead of overwriting what the new binary found.
   *   Without this, "Automatic" could record from a device only the old ffmpeg listed.
   * - A failed or cut-off probe taken for "no device": a listing killed by its timeout, a run that
   *   printed nothing, or a throw is recorded as 'unknown'. Only a listing that ran to the end with
   *   no audio device is 'none'. Neither is ever stored as a device.
   */
  private static async _doProbe(generation: number): Promise<void> {
    const isCurrent = (): boolean => generation === AudioRecorder._probeGeneration
    try {
      // Wait for the verified path (off the main thread) rather than guessing: this probe
      // is the one caller that must know the ffmpeg it runs actually works.
      const binary = await resolveFfmpegPath()
      const listing = await listDshowDevices(binary)
      if (!isCurrent()) return
      if (listing.status !== 'complete') {
        logWarn(`[AudioRecorder] device listing was ${listing.status}`)
        // A device found earlier stays: a listing that could not finish says nothing about it.
        if (AudioRecorder._autoDshowInput === undefined) {
          AudioRecorder._autoProblem = { kind: 'unknown', at: Date.now() }
        }
        return
      }
      // Same parsing and same pick as the device list shown in the UI, so the "Automatic" entry
      // and what actually records can't disagree.
      const auto = pickAutoDevice(parseDshowAudioNames(listing.output).map((name) => ({ name })))
      if (!auto) {
        // A finished listing with no audio device: a device found earlier is gone.
        AudioRecorder._autoDshowInput = undefined
        AudioRecorder._autoProblem = { kind: 'none', at: Date.now() }
        log('[AudioRecorder] no audio capture device found')
        return
      }
      AudioRecorder._autoDshowInput = `audio=${auto.name}`
      AudioRecorder._autoProblem = null
      log(`[AudioRecorder] automatic dshow audio input: ${AudioRecorder._autoDshowInput}`)
    } catch (err) {
      logWarn('[AudioRecorder] probe failed', err)
      if (isCurrent() && AudioRecorder._autoDshowInput === undefined) {
        AudioRecorder._autoProblem = { kind: 'unknown', at: Date.now() }
      }
    }
  }

  private _proc: ChildProcess | null = null
  private _tmpPath: string | null = null
  private _running = false
  private _lastExit: RecorderExit | null = null
  private _problem: string | null = null

  get isRunning(): boolean {
    return this._running
  }

  /** The file being recorded to, or null when nothing is. */
  get filePath(): string | null {
    return this._running ? this._tmpPath : null
  }

  /**
   * How the most recent capture process ended; null until one has ended. Set before 'stopped' is
   * emitted, so a caller that has just awaited stop() can read it. `abnormal` means ffmpeg ended on
   * its own with a non-zero code or a signal, so the file it left may be cut short.
   */
  get lastExit(): RecorderExit | null {
    return this._lastExit
  }

  /** Why the most recent recording could not be made, in words for the user, or null when that isn't known. */
  get problem(): string | null {
    return this._problem
  }

  /**
   * Start recording from the given DirectShow device, or from a player (see captureSource in shared/audioDevice.ts).
   * Returns the temp WAV file path where audio is being written.
   *
   * Robustness / pitfalls guarded against:
   * - A late event from an earlier process: this object is reused, and a process that stop() gave up
   *   on can still exit after the next recording has started. Every handler below is tied to the
   *   process it was registered for and ignores events once that process is no longer `_proc`, so a
   *   late `close`, `error` or silence line can't clear the new run's state, end it, or be reported as
   *   its own.
   * - A throwing listener: the state (`_running`, `_proc`, `_tmpPath`) is cleared before 'stopped' is
   *   emitted, so a listener that throws still leaves the recorder idle and usable.
   * - A spawn that throws on the spot: nothing on this object changes until spawn() has returned a
   *   process, so the recorder stays idle and the next start() works. The error is rethrown.
   * - Recording from a device that doesn't exist: "Automatic" (`default`) with no probed device throws
   *   before anything is spawned or changed, so the caller reports why instead of ffmpeg failing on
   *   `audio=default`. A device found earlier stays in use until the ffmpeg path changes.
   * - Silent partial files: the exit code and signal are kept in `lastExit`, with `killed` telling
   *   our own kills from ffmpeg dying by itself, so a stop that ends abnormally can be shown.
   * - An 'error' about a process that is still alive (a failed kill, say): the run is not ended and the
   *   process stays in the live set, so TrackSplitter's "ignore an error while ffmpeg is alive" check
   *   holds, the temp file is deleted when the process really exits, and quit can still kill it. Only a
   *   process that never started or has exited ends the run on 'error'.
   * - A silence line after a stop gave up on the process (`_running` already false): ignored, so no
   *   warning appears for a recording that has ended.
   * - A write to ffmpeg's stdin after it has exited (EPIPE) would be an unhandled 'error' event on the
   *   stream and crash the app: the stream's errors are swallowed, since the exit is reported by 'close'.
   * - Recording something else than the player: the helper looks the player up by its app id and ends with
   *   a reason (`problem`) when it can't tell which program that is. It never falls back to a device.
   * - Cuts in the wrong place: the helper reports when the first sound in the file was heard, which is
   *   kept for the cuts (noteFirstAudio). It is taken from any process, since it is about its own file.
   * - A line from the helper that is not JSON: logged and skipped.
   * - The stderr buffer growing for the whole song: lines are split on `\r` and `\n` and only one
   *   bounded partial line is kept (see createLineSplitter). `-nostats` also stops the progress lines.
   */
  start(deviceId: string): string {
    if (this._running) {
      throw new Error('Recorder already running')
    }

    const tmp = join(tmpdir(), `autotape_${randomUUID()}.wav`)
    const player = deviceId.startsWith(PLAYER_PREFIX) ? deviceId.slice(PLAYER_PREFIX.length) : null
    const binary = player !== null ? helperPath() : getFfmpegPath()
    const args = player !== null ? ['--capture', player, tmp] : this._buildCaptureArgs(deviceId, tmp)

    // Throws before any state is touched when the process can't be created.
    const proc = spawn(binary, args, { windowsHide: true })
    this._proc = proc
    this._tmpPath = tmp
    this._lastExit = null
    this._problem = null
    this._running = true
    AudioRecorder._liveProcesses.add(proc)

    proc.stdin?.on('error', () => {})

    // Lines from the silencedetect filter. A process that is no longer the current one is ignored,
    // so a late silence line can't raise a warning against the next recording.
    const onLine = createLineSplitter((line) => {
      // Not the current process, or a stop already gave up on it (`_running` is false while it is
      // still closing): nothing is being recorded, so a silence line says nothing about the song.
      if (this._proc !== proc || !this._running) return
      if (line.includes('silence_start')) {
        this.emit('silence-warning')
      } else if (line.includes('silence_end')) {
        this.emit('audio-detected')
      }
    })
    if (player === null) {
      proc.stderr?.on('data', (chunk: Buffer) => onLine(chunk.toString()))
    } else {
      proc.stdout?.setEncoding('utf8')
      proc.stdout?.on('data', createLineSplitter((line) => this._onCaptureLine(proc, tmp, line)))
      proc.stderr?.setEncoding('utf8')
      proc.stderr?.on('data', createLineSplitter((line) => logWarn(`[AudioRecorder] ${line}`)))
    }

    proc.on('error', (err) => {
      // 'error' also reports a kill() or a stdin write that failed on a process that is still
      // running. Only a process that is gone (it never started, or has exited) leaves the live set
      // and ends the run; one that is still alive stays tracked, so quit can still kill it, and the
      // 'close' that follows when it really exits does the clean-up.
      const gone = proc.pid === undefined || proc.exitCode !== null || proc.signalCode !== null
      if (gone) AudioRecorder._liveProcesses.delete(proc)
      if (this._proc !== proc) return
      if (gone) this._running = false
      this.emit('error', err)
    })

    proc.on('close', (code, signal) => {
      AudioRecorder._liveProcesses.delete(proc)
      // A superseded process: whoever stopped it already got its path from stop(), and the state
      // below now belongs to a newer run.
      if (this._proc !== proc) return
      const killed = AudioRecorder._forceKilled.has(proc)
      const exit: RecorderExit = { code, signal, killed, abnormal: !killed && code !== 0 }
      this._running = false
      this._proc = null
      this._tmpPath = null
      this._lastExit = exit
      this.emit('stopped', tmp, exit)
    })

    this.emit('started')
    return tmp
  }

  private _onCaptureLine(proc: ChildProcess, wavPath: string, line: string): void {
    let event: CaptureLine
    try {
      event = JSON.parse(line) as CaptureLine
    } catch {
      logWarn(`[AudioRecorder] unexpected line from the helper: ${line}`)
      return
    }
    if (event.capture === 'started') {
      log(`[AudioRecorder] recording process ${event.processId} at ${event.rate} Hz`)
      if (typeof event.firstAudioAt === 'number') noteFirstAudio(wavPath, event.firstAudioAt)
      return
    }
    if (event.capture === 'stopped') {
      // Also when the player closes one stream and opens the next, so by itself it is no fault.
      if (event.lostFrames) log(`[AudioRecorder] Windows sent no sound for ${event.lostFrames} frames: filled with silence`)
      if (event.reason !== 'asked') logWarn(`[AudioRecorder] the player's recorder ended: ${event.reason}: ${event.message}`)
      if (event.reason === 'notFound' && event.message && this._proc === proc) this._problem = event.message
      return
    }
    // As for ffmpeg above: only while this process is the one recording.
    if (this._proc !== proc || !this._running) return
    if (event.capture === 'silence') this.emit('silence-warning')
    else if (event.capture === 'sound') this.emit('audio-detected')
    else if (event.capture === 'playerClosed') this.emit('player-closed')
  }

  private _buildCaptureArgs(deviceId: string, outputPath: string): string[] {
    // dshow device IDs are stored as: dshow:audio=Device Name
    // 'default' (Automatic) records from the probed device. It is never passed to ffmpeg as a
    // device name: there is no device called "default", so without a probed device the start fails
    // with a message (start() throws before anything is spawned) instead of recording nothing.
    // Any other id that is not a dshow id is a legacy raw device name and is used as one.
    if (deviceId === PLAYER_DEVICE_ID) throw new Error('No player is known to record from.')
    let input: string
    if (deviceId.startsWith('dshow:')) {
      input = deviceId.slice('dshow:'.length)
    } else if (deviceId === AUTO_DEVICE_ID) {
      const auto = AudioRecorder._autoDshowInput
      if (auto === undefined) {
        // This song can't be recorded, but a song change never calls probe() itself, so start the
        // lookup (rate-limited, shared when one is running) for the next one. Without this a failed
        // lookup would last until the user stops and starts again.
        void AudioRecorder.probe()
        throw new Error(AudioRecorder.autoDeviceProblem() ?? 'No audio capture device was found.')
      }
      input = auto
    } else {
      input = `audio=${deviceId}`
    }

    return [
      '-y',
      // No periodic "size=… time=…" progress line: it ends in a bare \r and is never read.
      '-nostats',
      '-f', 'dshow',
      // Reduce DirectShow capture buffer from default ~500ms to 50ms for snappier endings
      '-audio_buffer_size', '50',
      '-thread_queue_size', '512',
      '-i', input,
      '-vn', '-ac', '2',
      '-af', 'silencedetect=noise=-60dB:d=5',
      '-fflags', '+nobuffer',
      '-flush_packets', '1',
      outputPath
    ]
  }

  /**
   * Stop the recording. Resolves with the WAV file path.
   *
   * Graceful (default): `q` is written to ffmpeg's stdin so it can flush and finish the file; if it is
   * still running after 500 ms it is killed. Fast (`{ fast: true }`, used at a song change): the process
   * is killed at once. Node has no real signals on Windows: `kill()` with any signal, `SIGINT` included,
   * ends the process abruptly, so there is no gentle first step to try. The WAV header is then not
   * finalised, which ffmpeg's later steps (trim, encode) read fine: they take the length from the file.
   *
   * Robustness / pitfalls guarded against:
   * - A stop that never settles: a single timer per call settles the promise even when the state was
   *   already cleared (a listener threw, or the process closed meanwhile), so a caller is never left
   *   waiting on a recorder that has nothing left to report.
   * - Killing a newer run: the timer holds this call's process and only kills it while it is still the
   *   current one; a new start() on this object in between is never touched.
   * - Settling twice: one `settled` flag, set with the listener removal, makes the 'stopped', 'error' and
   *   timer paths settle once, and the timer is cleared as soon as one of them wins.
   * - Not waiting forever on a kill: after a fast kill the promise settles on 'stopped', or after 120 ms
   *   if that has not arrived, with `isRunning` already false. The file may still be closing then, so
   *   a caller that deletes it should retry for a moment (a real device let go of the file about 20 ms
   *   after the kill). It should not wait for 'stopped': if start() runs on this object before the old
   *   process has closed, that close is ignored and no 'stopped' follows for this file.
   * - Telling our kill from a crash: the process is recorded as force-killed before the signal is sent,
   *   so `lastExit.abnormal` is false for our own kills and true only when ffmpeg died by itself.
   * - A broken stdin (the process already gone): the write is guarded, and the process is killed if it
   *   can't be asked to quit.
   */
  stop(options?: { fast?: boolean }): Promise<string> {
    return new Promise((resolve, reject) => {
      const proc = this._proc
      if (!this._running || !proc) {
        reject(new Error('Recorder not running'))
        return
      }

      const filePath = this._tmpPath!
      const fast = options?.fast === true

      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      // Named handlers so each can remove the other, preventing listener leaks.
      const finish = (): boolean => {
        if (settled) return false
        settled = true
        clearTimeout(timer)
        this.removeListener('stopped', onStopped)
        this.removeListener('error', onError)
        return true
      }
      const onStopped = (path: string): void => {
        if (finish()) resolve(path)
      }
      const onError = (err: Error): void => {
        if (finish()) reject(err)
      }
      this.once('stopped', onStopped)
      this.once('error', onError)

      const onTimeout = (): void => {
        if (settled) return
        // Only the process this call was made for, and only while it is still the current one.
        if (this._proc === proc) {
          AudioRecorder._forceKill(proc)
          // False before resolve() returns; the 'close' event still clears _proc and _tmpPath.
          this._running = false
        }
        if (finish()) resolve(filePath)
      }

      if (fast) {
        // A track change prefers cutting capture at once over a clean file end.
        AudioRecorder._forceKill(proc)
        timer = setTimeout(onTimeout, FAST_STOP_WAIT_MS)
        return
      }

      // Ask ffmpeg to quit so it finishes the file.
      let asked = false
      try {
        if (proc.stdin) {
          proc.stdin.write('q')
          proc.stdin.end()
          asked = true
        }
      } catch {
        // fall through to the kill below
      }
      if (!asked) AudioRecorder._forceKill(proc)
      timer = setTimeout(onTimeout, GRACEFUL_STOP_WAIT_MS)
    })
  }

  /**
   * Copy a WAV file, skipping the first `trimSec` seconds of audio. An existing file at `outputPath` is
   * replaced only by a finished copy (see runToTempThenReplace), so a failed one leaves it as it was.
   */
  static async trimWav(
    inputPath: string,
    outputPath: string,
    trimSec: number,
    maxDurationSec?: number,
    place: PlaceFile = replaceSong
  ): Promise<void> {
    const durationArgs = maxDurationSec !== undefined ? ['-t', maxDurationSec.toFixed(3)] : []
    const tmpPath = `${outputPath}.part`
    const args = ['-y', '-ss', trimSec.toFixed(3), ...durationArgs, '-i', inputPath, '-c', 'copy', '-f', 'wav', tmpPath]
    await runToTempThenReplace(getFfmpegPath(), args, tmpPath, outputPath, place)
  }
}

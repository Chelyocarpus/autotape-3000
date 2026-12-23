import { EventEmitter } from 'events'
import { execFile, spawn, ChildProcess } from 'child_process'
import { createInterface } from 'readline'
import { join } from 'path'
import { app } from 'electron'
import { log, logDebug } from './log'
import { RAN_OUT_MAX_LEFT_MS } from './cutTiming'
import type { GsmtcTrack, SourceSessionOption } from '../../shared/types'

export type { GsmtcTrack, SourceSessionOption } from '../../shared/types'

/** One reply from the helper to a command written to its stdin (see native/gsmtc-helper/Program.cs). */
export interface HelperReply {
  ok: boolean
  /** Why it was not ok: the helper's reason, or one made here ('timeout', 'helper-unavailable', ...). */
  reason: string | null
  track: GsmtcTrack | null
}

interface HelperReplyLine extends HelperReply {
  reply: number
}

const EMPTY_TRACK: GsmtcTrack = {
  artist: '',
  title: '',
  album: '',
  albumArtFile: '',
  albumArtMime: '',
  sourceAppId: '',
  positionMs: 0,
  isPlaying: false
}

/** Exported for unit testing — pure identity comparison, no I/O. */
export function tracksEqual(a: GsmtcTrack, b: GsmtcTrack): boolean {
  return (
    a.artist === b.artist &&
    a.title === b.title &&
    a.album === b.album &&
    (a.sourceAppId ?? '') === (b.sourceAppId ?? '')
  )
}

/** Exported for unit testing — pure heuristic, no I/O. */
export function isLikelyNextTrack(prev: GsmtcTrack, next: GsmtcTrack): boolean {
  const prevPos = prev.positionMs ?? 0
  const nextPos = next.positionMs ?? 0
  const sameSource = (prev.sourceAppId ?? '') === (next.sourceAppId ?? '')

  if (!sameSource || !prev.isPlaying || !next.isPlaying) return false

  // Position reset to near-zero arrives in GSMTC before the metadata fields update.
  // Treat it as a strong early signal of a new track even when prevPos < 15 s
  // (e.g. song skipped shortly after it started).
  if (nextPos <= 500 && prevPos >= 3_000) return true

  // Large backward position jump also indicates a track skip when the new track
  // starts a few seconds in and the near-zero check does not apply.
  return prevPos >= 15_000 && nextPos + 2_500 < prevPos
}

/** How a song change came about, sent along with 'trackChanged'. */
export interface TrackChangeInfo {
  /**
   * The old song had played to its end. False when it was changed by hand, and also when that can't
   * be told (the player gave no song length, or its position did not go back to the start).
   */
  ranOut: boolean
  /**
   * When the position first went back to the start (epoch ms, at 0:00). A player can correct its
   * position a moment later, before or after it sends the new title, so the position that comes with
   * the title doesn't always count from the same moment; this does. Null when no such jump was seen.
   */
  wentBackAt: number | null
}

export declare interface GsmtcService {
  on(event: 'trackChanged', listener: (oldTrack: GsmtcTrack, newTrack: GsmtcTrack, info: TrackChangeInfo) => void): this
  on(event: 'trackMetadataUpdated', listener: (track: GsmtcTrack) => void): this
  on(event: 'trackDisplayUpdated', listener: (track: GsmtcTrack) => void): this
  on(event: 'artworkUpdated', listener: (track: GsmtcTrack) => void): this
  on(event: 'playStateChanged', listener: (isPlaying: boolean) => void): this
  on(event: 'error', listener: (err: Error) => void): this
  emit(event: 'trackChanged', oldTrack: GsmtcTrack, newTrack: GsmtcTrack, info: TrackChangeInfo): boolean
  emit(event: 'trackMetadataUpdated', track: GsmtcTrack): boolean
  emit(event: 'trackDisplayUpdated', track: GsmtcTrack): boolean
  emit(event: 'artworkUpdated', track: GsmtcTrack): boolean
  emit(event: 'playStateChanged', isPlaying: boolean): boolean
  emit(event: 'error', err: Error): boolean
}

export class GsmtcService extends EventEmitter {
  private static readonly MAX_PENDING_POLLS = 30
  /** Commands to the helper that may be waiting for a reply at once. */
  private static readonly MAX_PENDING_COMMANDS = 8
  /** Consecutive immediate-exit restarts tolerated before giving up on the loop entirely. */
  private static readonly MAX_CONSECUTIVE_FAILURES = 10
  /** A process that stays up at least this long is treated as a working run, resetting backoff. */
  private static readonly HEALTHY_RUN_MS = 3_000
  private static readonly BASE_RESTART_DELAY_MS = 1_000
  private static readonly MAX_RESTART_DELAY_MS = 30_000
  /** A position this close to 0:00 can be the beginning of a new song. */
  private static readonly SONG_START_MAX_MS = 3_000
  /** How far the position must fall behind where it should be to count as going back. */
  private static readonly WENT_BACK_MIN_MS = 1_000
  /** How long after the position went back a new title still belongs to that same change. */
  private static readonly WENT_BACK_VALID_MS = 5_000

  private _currentTrack: GsmtcTrack = EMPTY_TRACK
  private _scriptPath: string
  private _helperPath: string
  private _process: ChildProcess | null = null
  private _readline: ReturnType<typeof createInterface> | null = null
  private _stderrReadline: ReturnType<typeof createInterface> | null = null
  private _restartTimer: ReturnType<typeof setTimeout> | null = null
  private _stopped = false
  private _sourceFilter = 'auto'
  private _metadataPending = false
  private _metadataPendingPollCount = 0
  private _prevTrackBeforeReset: GsmtcTrack = { ...EMPTY_TRACK }
  /** True once the display-only preview for the current pending wait has been sent (at most one per wait). */
  private _pendingPreviewSent = false
  private _consecutiveFailures = 0
  private _failed = false
  // Commands written to the helper that are still waiting for their reply line.
  private _pendingCommands = new Map<
    number,
    { proc: ChildProcess; resolve: (r: HelperReply) => void; timer: ReturnType<typeof setTimeout> }
  >()
  private _nextCommandId = 1
  // The newest line the helper wrote and when it arrived. `_currentTrack` only changes on song and
  // play-state changes, so it can be minutes old; this is what the position estimate is based on.
  private _latest: { track: GsmtcTrack; at: number } | null = null
  // The last time the position went back to the start, and how much of the old song was left then
  // (null = unknown length). Players report this a moment before the new title.
  private _wentBack: { leftMs: number | null; at: number; startedAt: number; sourceAppId: string } | null = null
  // While set (an epoch ms deadline), a jump back to the start of the same song is something this
  // app asked for, not a repeat or a skip, and must not be reported as a track change.
  private _expectRestartUntil = 0
  private _expectRestartToken = 0

  get currentTrack(): GsmtcTrack {
    return this._currentTrack
  }

  /** True once the loop has given up after MAX_CONSECUTIVE_FAILURES — distinguishes a
   *  permanent failure from an explicit stop() or an in-progress backoff retry. Cleared by start(). */
  get isFailed(): boolean {
    return this._failed
  }

  /**
   * Where the player is now, in ms: the helper's last reported position plus the time since that
   * line arrived while the song is playing. The helper only writes a line when the player says
   * something, so without the addition a song 90 s in can still read as it did at its start.
   * Returns null when nothing has been reported. Held at the song length when that is known.
   */
  estimatePositionMs(now: number = Date.now()): number | null {
    const latest = this._latest
    if (!latest) return null
    const base = Math.max(0, latest.track.positionMs ?? 0)
    const sinceMs = latest.track.isPlaying ? Math.max(0, now - latest.at) : 0
    const pos = base + sinceMs
    const dur = latest.track.durationMs ?? 0
    return dur > 0 ? Math.min(pos, dur) : pos
  }

  /**
   * Remember the newest reading, and when it shows the position going back to the start, how much of
   * the old song was left. Must see every reading (lines and snapshots), or a jump is missed.
   */
  private _noteReading(track: GsmtcTrack): void {
    const at = Date.now()
    const last = this._latest
    const expectedMs = this.estimatePositionMs(at)
    if (last && expectedMs !== null && (last.track.sourceAppId ?? '') === (track.sourceAppId ?? '')) {
      const pos = track.positionMs ?? 0
      if (pos <= GsmtcService.SONG_START_MAX_MS && pos + GsmtcService.WENT_BACK_MIN_MS < expectedMs) {
        const lengthMs = last.track.durationMs ?? 0
        this._wentBack = { leftMs: lengthMs > 0 ? Math.max(0, lengthMs - expectedMs) : null, at, startedAt: at - pos, sourceAppId: track.sourceAppId ?? '' }
      }
    }
    this._latest = { track, at }
  }

  /** How the change to `next` came about. Answers once per change. A jump in another app says nothing about it. */
  private _takeChangeInfo(next: GsmtcTrack): TrackChangeInfo {
    const back = this._wentBack
    this._wentBack = null
    const ageMs = back ? Date.now() - back.at : -1
    const sameApp = back !== null && back.sourceAppId === (next.sourceAppId ?? '')
    const current = sameApp && ageMs >= 0 && ageMs <= GsmtcService.WENT_BACK_VALID_MS
    return {
      ranOut: current && back.leftMs !== null && back.leftMs <= RAN_OUT_MAX_LEFT_MS,
      wentBackAt: current ? back.startedAt : null
    }
  }

  /**
   * Ask the helper for the player's state right now, instead of the last line it happened to send.
   * Resolves to null if the helper doesn't answer in time or has no session; never rejects.
   */
  async snapshot(timeoutMs = 1_000): Promise<GsmtcTrack | null> {
    const reply = await this._sendCommand({ cmd: 'snapshot' }, timeoutMs)
    if (!reply.ok || !reply.track) return null
    this._noteReading(reply.track)
    return reply.track
  }

  /**
   * Ask the player to jump back to the start of `track`. `ok` means only that the player accepted
   * the request, not that the position moved: callers check with snapshot() afterwards.
   *
   * Robustness / pitfalls guarded against:
   * - Seeking a song other than the one the caller decided about: the helper compares title and
   *   artist with the player's right before it acts and refuses ('track-changed') on a mismatch.
   * - A player that can't jump (live radio, some browsers): refused by the helper ('not-seekable').
   * - A helper that is down, stuck or answers late: the result is ok=false with a reason
   *   ('helper-unavailable', 'timeout') after at most `timeoutMs`. A timeout is not a failure
   *   report: the seek may still have happened, so callers verify by position.
   * - The jump being mistaken for a skip or repeat: see expectRestart().
   */
  async seekToStart(track: GsmtcTrack, timeoutMs = 3_000): Promise<HelperReply> {
    return this._sendCommand({ cmd: 'seek', positionMs: 0, title: track.title, artist: track.artist }, timeoutMs)
  }

  /**
   * Tell the service that a jump back to the start of the current song is coming from this app, for
   * the next `forMs` ms (clamped to 10 s). The jump is then not treated as a new track. The window
   * ends by itself, so a restart that never happens can't leave real repeats ignored.
   */
  expectRestart(forMs: number): number {
    const bounded = Math.min(10_000, Math.max(0, Math.floor(forMs)))
    this._expectRestartUntil = Date.now() + bounded
    return ++this._expectRestartToken
  }

  /**
   * End the window opened by expectRestart() early. With the token that call returned, only that
   * window is ended: a restart that was cancelled and has since been followed by a new one can't
   * end the new one's window.
   */
  clearExpectedRestart(token?: number): void {
    if (token !== undefined && token !== this._expectRestartToken) return
    this._expectRestartUntil = 0
  }

  /** True while a window opened by expectRestart() is still running. */
  isExpectingRestart(): boolean {
    return this._expectRestartUntil > Date.now()
  }

  /**
   * Write one command to the helper and wait for its reply line.
   *
   * Robustness / pitfalls guarded against:
   * - Never rejects and never waits forever: no helper, a write error, an exit while waiting and a
   *   late reply all resolve to ok=false with a reason, within `timeoutMs` (clamped to 1 ms..10 s).
   * - Unbounded growth: at most MAX_PENDING_COMMANDS wait at once; more get 'busy'.
   * - A reply arriving after its timeout: the entry is gone, so it is ignored.
   * - A process that is replaced (restart, filter change): replies go to the entry by id, and the
   *   old process's exit resolves everything still waiting.
   */
  private _sendCommand(command: Record<string, unknown>, timeoutMs: number): Promise<HelperReply> {
    const proc = this._process
    const stdin = proc?.stdin
    if (!proc || !stdin || stdin.destroyed || !stdin.writable) {
      return Promise.resolve({ ok: false, reason: 'helper-unavailable', track: null })
    }
    if (this._pendingCommands.size >= GsmtcService.MAX_PENDING_COMMANDS) {
      return Promise.resolve({ ok: false, reason: 'busy', track: null })
    }
    const id = this._nextCommandId++
    const wait = Math.min(10_000, Math.max(1, Math.floor(timeoutMs)))
    return new Promise<HelperReply>((resolve) => {
      const timer = setTimeout(() => {
        this._pendingCommands.delete(id)
        resolve({ ok: false, reason: 'timeout', track: null })
      }, wait)
      this._pendingCommands.set(id, { proc, resolve, timer })
      try {
        stdin.write(`${JSON.stringify({ id, ...command })}\n`, (err) => {
          if (err) this._settleCommand(id, { ok: false, reason: 'helper-unavailable', track: null })
        })
      } catch {
        this._settleCommand(id, { ok: false, reason: 'helper-unavailable', track: null })
      }
    })
  }

  private _settleCommand(id: number, reply: HelperReply): void {
    const entry = this._pendingCommands.get(id)
    if (!entry) return
    this._pendingCommands.delete(id)
    clearTimeout(entry.timer)
    entry.resolve(reply)
  }

  /** Settle what is waiting on `proc` (a process that exited), or on every process when omitted. */
  private _settleAllCommands(reason: string, proc?: ChildProcess): void {
    for (const [id, entry] of [...this._pendingCommands]) {
      if (proc && entry.proc !== proc) continue
      this._settleCommand(id, { ok: false, reason, track: null })
    }
  }

  setSourceFilter(sourceFilter: string): void {
    const next = sourceFilter?.trim() || 'auto'
    if (next === this._sourceFilter) return
    this._sourceFilter = next
    this._wentBack = null
    // Restart the persistent process so it picks up the new source filter
    if (this._process) {
      this._process.kill()
      this._process = null
    }
    if (!this._stopped) {
      this._consecutiveFailures = 0
      this._clearRestartTimer()
      this._spawnLoop()
    }
  }

  /** Trigger an artwork fetch for the currently-reported track (e.g. on startup). */
  fetchArtworkForCurrentTrack(): void {
    const track = this._currentTrack
    if (track.title) void this._fetchArtworkForTrack(track)
  }

  async listSessions(): Promise<SourceSessionOption[]> {
    const listRaw = await this._runScript(['-List'])
    if (!listRaw) return []

    try {
      const parsed = JSON.parse(listRaw) as GsmtcTrack[] | GsmtcTrack
      const items = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : [])

      const byApp = new Map<string, SourceSessionOption>()
      for (const track of items) {
        const sourceAppId = (track.sourceAppId ?? '').trim()
        if (!sourceAppId) continue

        const candidate: SourceSessionOption = {
          sourceAppId,
          title: track.title ?? '',
          artist: track.artist ?? '',
          isPlaying: !!track.isPlaying,
          hasArtwork: !!track.albumArtFile
        }

        const existing = byApp.get(sourceAppId)
        if (!existing) {
          byApp.set(sourceAppId, candidate)
          continue
        }

        const existingScore = Number(existing.isPlaying) * 2 + Number(existing.hasArtwork)
        const candidateScore = Number(candidate.isPlaying) * 2 + Number(candidate.hasArtwork)
        if (candidateScore > existingScore) {
          byApp.set(sourceAppId, candidate)
        }
      }

      return Array.from(byApp.values()).sort((a, b) => {
        const scoreA = Number(a.isPlaying) * 2 + Number(a.hasArtwork)
        const scoreB = Number(b.isPlaying) * 2 + Number(b.hasArtwork)
        if (scoreA !== scoreB) return scoreB - scoreA
        return a.sourceAppId.localeCompare(b.sourceAppId)
      })
    } catch {
      return []
    }
  }

  constructor() {
    super()
    const scriptsDir = app.isPackaged
      ? join(process.resourcesPath, 'scripts')
      : join(__dirname, '..', '..', 'scripts')
    this._scriptPath = join(scriptsDir, 'gsmtc.ps1')
    this._helperPath = app.isPackaged
      ? join(process.resourcesPath, 'gsmtc-helper', 'GsmtcHelper.exe')
      : join(__dirname, '..', '..', 'resources', 'gsmtc-helper', 'GsmtcHelper.exe')
  }

  start(): void {
    if (this._process || this._stopped === false && this._restartTimer) return
    this._stopped = false
    this._failed = false
    this._consecutiveFailures = 0
    this._spawnLoop()
  }

  stop(): void {
    this._stopped = true
    this._clearRestartTimer()
    this._settleAllCommands('helper-unavailable')
    if (this._readline) {
      this._readline.close()
      this._readline = null
    }
    if (this._stderrReadline) {
      this._stderrReadline.close()
      this._stderrReadline = null
    }
    if (this._process) {
      this._process.kill()
      this._process = null
    }
  }

  private _spawnLoop(): void {
    const proc = spawn(this._helperPath, [this._sourceFilter || 'auto'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })

    this._process = proc
    const startedAt = Date.now()

    const rl = createInterface({ input: proc.stdout!, crlfDelay: Infinity })
    this._readline = rl
    rl.on('line', (raw) => {
      // A helper that was replaced (source filter change) can still have output buffered: that is
      // not about the player the app is following now.
      if (this._process !== proc) return
      const line = raw.trim()
      if (!line) return
      try {
        const parsed = JSON.parse(line) as GsmtcTrack | HelperReplyLine
        // A reply to a command has a numeric "reply" id; a track line never does.
        if (typeof (parsed as HelperReplyLine).reply === 'number') {
          const r = parsed as HelperReplyLine
          this._settleCommand(r.reply, { ok: r.ok === true, reason: r.reason ?? null, track: r.track ?? null })
          return
        }
        this._handleTrack(parsed as GsmtcTrack)
      } catch (parseErr) {
        const msg = parseErr instanceof Error ? parseErr.message : 'Unknown parse error'
        this.emit('error', new Error(`Failed to parse GSMTC loop output: ${msg}. Output: ${line.slice(0, 200)}`))
      }
    })

    // The helper logs its own caught exceptions to stderr (context + exception type/message,
    // not full stack traces) so a real-world "GSMTC stopped updating" report is diagnosable
    // from the app's own log instead of only reproducible by manually running the exe.
    const stderrRl = createInterface({ input: proc.stderr!, crlfDelay: Infinity })
    this._stderrReadline = stderrRl
    stderrRl.on('line', (raw) => {
      const line = raw.trim()
      if (line) log(`[GsmtcHelper] ${line}`)
    })

    // Writing to a helper that has just died raises EPIPE on stdin; the exit handler below
    // settles whatever was waiting, so this only has to keep it from becoming an uncaught error.
    proc.stdin?.on('error', () => {})

    proc.on('exit', () => {
      // A helper that was replaced on purpose (the source filter changed) exits after its successor
      // is already running: it must not schedule a restart of its own, or a third helper starts and
      // the second one is left running with nothing tracking it.
      const superseded = this._process !== proc
      this._settleAllCommands('helper-exited', proc)
      // The last line came from this process: once it is gone it says nothing about where the
      // player is now.
      if (this._process === proc) {
        this._latest = null
        this._wentBack = null
      }
      if (this._readline === rl) {
        this._readline.close()
        this._readline = null
      }
      if (this._stderrReadline === stderrRl) {
        this._stderrReadline.close()
        this._stderrReadline = null
      }
      if (this._process === proc) this._process = null
      if (this._stopped || superseded) return

      // A process that ran for a while before exiting was working; treat it as
      // healthy and reset backoff instead of penalizing an unrelated later failure.
      if (Date.now() - startedAt >= GsmtcService.HEALTHY_RUN_MS) {
        this._consecutiveFailures = 0
      } else {
        this._consecutiveFailures++
      }

      if (this._consecutiveFailures >= GsmtcService.MAX_CONSECUTIVE_FAILURES) {
        // Mark stopped/failed *before* emitting so a listener that calls isFailed()
        // synchronously sees the final state, and so no further restart can be
        // triggered by another code path (e.g. setSourceFilter) racing this emit.
        this._stopped = true
        this._failed = true
        this.emit(
          'error',
          new Error(
            `GSMTC helper process failed to start ${GsmtcService.MAX_CONSECUTIVE_FAILURES} times in a row — giving up. ` +
              'Check that GsmtcHelper.exe is present and allowed to run (antivirus) on this machine.'
          )
        )
        return
      }

      const delay = Math.min(
        GsmtcService.BASE_RESTART_DELAY_MS * 2 ** (this._consecutiveFailures - 1),
        GsmtcService.MAX_RESTART_DELAY_MS
      )
      this._restartTimer = setTimeout(() => {
        this._restartTimer = null
        this._spawnLoop()
      }, delay)
    })

    proc.on('error', (err) => this.emit('error', err))
  }

  private _clearRestartTimer(): void {
    if (this._restartTimer) {
      clearTimeout(this._restartTimer)
      this._restartTimer = null
    }
  }

  private async _fetchArtworkForTrack(forTrack: GsmtcTrack): Promise<void> {
    try {
      const line = await this._runScript(['-SourceAppId', forTrack.sourceAppId || 'auto'])
      if (!line) return
      const full = JSON.parse(line) as GsmtcTrack
      if (!full.albumArtFile) return
      if (!tracksEqual(this._currentTrack, forTrack)) return
      this._currentTrack = { ...this._currentTrack, albumArtFile: full.albumArtFile, albumArtMime: full.albumArtMime }
      this.emit('artworkUpdated', this._currentTrack)
    } catch {
      // Artwork fetch failures are non-fatal
    }
  }

  private _runScript(extraScriptArgs: string[] = []): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(
        'powershell.exe',
        [
          '-NoProfile',
          '-STA',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          this._scriptPath,
          ...extraScriptArgs
        ],
        { timeout: 4000, windowsHide: true },
        (err, stdout) => {
          if (err) {
            reject(err)
            return
          }
          resolve(stdout.trim())
        }
      )
    })
  }

  private _handleTrack(track: GsmtcTrack): void {
    const prev = this._currentTrack
    const pos = (track.positionMs ?? 0)
    this._noteReading(track)
    logDebug(`[GSMTC] update pos=${pos}ms isPlaying=${track.isPlaying} title="${track.title}" artist="${track.artist}" pending=${this._metadataPending}`)

    // Waiting for real metadata after a position-reset early-stop sentinel.
    if (this._metadataPending) {
      this._metadataPendingPollCount++

      if (!track.isPlaying) {
        log('[GSMTC] pending-metadata: playback stopped — clearing pending state')
        this._metadataPending = false
        this._metadataPendingPollCount = 0
        this._prevTrackBeforeReset = { ...EMPTY_TRACK }
        this._currentTrack = { ...EMPTY_TRACK }
        this.emit('playStateChanged', false)
        return
      }

      const metadataArrived = !tracksEqual(track, this._prevTrackBeforeReset) && !!track.title
      const timedOut = this._metadataPendingPollCount >= GsmtcService.MAX_PENDING_POLLS
      log(`[GSMTC] pending-metadata: poll#${this._metadataPendingPollCount} metadataArrived=${metadataArrived} timedOut=${timedOut}`)

      if (metadataArrived || timedOut) {
        this._metadataPending = false
        this._metadataPendingPollCount = 0
        this._prevTrackBeforeReset = { ...EMPTY_TRACK }
        this._currentTrack = track

        if (timedOut && !track.title) {
          // Timed out but metadata still hasn't arrived — emit nothing.
          // The recorder keeps running; the real title will arrive via trackChanged
          // which TrackSplitter will apply in-place (pendingMetadataUpdate stays true).
          log(`[GSMTC] pending-metadata: timed out with no title — staying silent, recorder continues`)
        } else {
          log(`[GSMTC] trackMetadataUpdated → "${track.title}" by "${track.artist}" (timedOut=${timedOut})`)
          this.emit('trackMetadataUpdated', track)
          void this._fetchArtworkForTrack(track)
        }
      } else if (track.title && !this._pendingPreviewSent) {
        // The poll has a title but it matches the track before the reset: either the same song
        // repeating (its metadata never changes, so we would wait out the full timeout) or a
        // source whose metadata lags behind its position. The recorder keeps waiting, but the
        // window should not stay blank meanwhile, so send the title for display only. It carries
        // the cover art of the matching pre-reset track and is sent once per wait.
        this._pendingPreviewSent = true
        this.emit('trackDisplayUpdated', {
          ...track,
          albumArtFile: this._prevTrackBeforeReset.albumArtFile,
          albumArtMime: this._prevTrackBeforeReset.albumArtMime
        })
      }
      return
    }

    // A jump back to the start that this app asked for (restart of the song being recorded). The
    // song is the same and still playing, so it is not a new track: just note the new position.
    if (this._expectRestartUntil > Date.now() && tracksEqual(prev, track) && isLikelyNextTrack(prev, track)) {
      log(`[GSMTC] position reset to ${pos}ms is the restart this app asked for — not a track change`)
      this._wentBack = null
      this._currentTrack = {
        ...prev,
        positionMs: track.positionMs,
        durationMs: track.durationMs,
        canSeek: track.canSeek,
        isPlaying: track.isPlaying
      }
      return
    }

    if (!tracksEqual(prev, track) || isLikelyNextTrack(prev, track)) {
      if (tracksEqual(prev, track) && isLikelyNextTrack(prev, track)) {
        // Position has reset to near-zero but metadata hasn't updated yet.
        // Emit trackChanged with a sentinel so the recorder stops and immediately
        // starts capturing the new song's audio. The real metadata arrives via
        // trackMetadataUpdated on the next poll without restarting the recorder.
        log(`[GSMTC] position reset detected: prevPos=${prev.positionMs ?? 0}ms → ${pos}ms — emitting sentinel trackChanged`)
        const sentinel: GsmtcTrack = {
          ...EMPTY_TRACK,
          sourceAppId: track.sourceAppId,
          isPlaying: track.isPlaying,
          // Carry the real reset position through (not the EMPTY_TRACK default of 0) —
          // TrackSplitter uses this to compute how much warm-recorder pre-roll to trim,
          // and treating an already-nonzero reset position as 0 over-trims into the
          // start of the new track's real audio.
          positionMs: track.positionMs
        }
        this._prevTrackBeforeReset = { ...prev }
        this._metadataPending = true
        this._metadataPendingPollCount = 0
        this._pendingPreviewSent = false
        this._currentTrack = sentinel
        this.emit('trackChanged', prev, sentinel, this._takeChangeInfo(sentinel))
      } else {
        log(`[GSMTC] trackChanged: "${prev.title}" → "${track.title}" by "${track.artist}"`)
        this._currentTrack = track
        this.emit('trackChanged', prev, track, this._takeChangeInfo(track))
        // Fetch artwork for real track changes (including initial empty→track detection on startup)
        if (track.title) void this._fetchArtworkForTrack(track)
      }
    } else if (prev.isPlaying !== track.isPlaying) {
      log(`[GSMTC] playStateChanged → ${track.isPlaying}`)
      this._currentTrack = track
      this.emit('playStateChanged', track.isPlaying)
    }
  }
}

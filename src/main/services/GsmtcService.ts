import { EventEmitter } from 'events'
import { spawn, ChildProcess } from 'child_process'
import { createInterface } from 'readline'
import { join } from 'path'
import { app } from 'electron'
import { log, logDebug } from './log'
import { MAX_JUMP_CORRECTION_MS, RAN_OUT_MAX_LEFT_MS } from './cutTiming'
import type { GsmtcTrack, SourceSessionOption } from '../../shared/types'

export type { GsmtcTrack, SourceSessionOption } from '../../shared/types'

/** One reply from the helper to a command written to its stdin (see native/gsmtc-helper/Program.cs). */
export interface HelperReply {
  ok: boolean
  /** Why it was not ok: the helper's reason, or one made here ('timeout', 'helper-unavailable', ...). */
  reason: string | null
  track: GsmtcTrack | null
  /** Every open player, only in the answer to `list`. */
  sessions?: (GsmtcTrack & { hasArtwork?: boolean })[]
}

interface HelperReplyLine extends HelperReply {
  reply: number
}

/** A song's cover, sent by the helper in a line of its own. An empty path means it has none after all. */
type CoverArt = Pick<GsmtcTrack, 'artist' | 'title' | 'album' | 'sourceAppId' | 'albumArtFile' | 'albumArtMime'>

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

/** A song that seems to have started over: when (epoch ms), and whether it had played to its end. */
interface NewStart {
  startedAt: number
  ranOut: boolean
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
  /**
   * The position that came with the new title only carries on from the old song's: the player has not
   * said yet where the new one is. It is no time that has passed since the change.
   */
  oldPosition?: true
  /**
   * Set when the same song started over: when that was (epoch ms), some seconds before this event
   * (see _confirmRepeat). The title is the same as the old song's.
   */
  repeatedAt?: number
}

export declare interface GsmtcService {
  on(event: 'trackChanged', listener: (oldTrack: GsmtcTrack, newTrack: GsmtcTrack, info: TrackChangeInfo) => void): this
  /**
   * The song that began a moment ago was first reported at a wrong position; this is the right one.
   * `info` replaces what 'trackChanged' said, or is null when the song had only been resumed.
   */
  on(event: 'startCorrected', listener: (track: GsmtcTrack, info: TrackChangeInfo | null) => void): this
  on(event: 'trackMetadataUpdated', listener: (track: GsmtcTrack) => void): this
  on(event: 'trackDisplayUpdated', listener: (track: GsmtcTrack) => void): this
  on(event: 'artworkUpdated', listener: (track: GsmtcTrack) => void): this
  on(event: 'playStateChanged', listener: (isPlaying: boolean) => void): this
  on(event: 'error', listener: (err: Error) => void): this
  emit(event: 'trackChanged', oldTrack: GsmtcTrack, newTrack: GsmtcTrack, info: TrackChangeInfo): boolean
  emit(event: 'startCorrected', track: GsmtcTrack, info: TrackChangeInfo | null): boolean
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
  /** A song must have come this far before a jump to its start can be a repeat. */
  private static readonly REPEAT_MIN_FROM_MS = 3_000
  /** A jump this close to 0:00 is a new start, also when the song had not run out. */
  private static readonly REPEAT_START_MAX_MS = 500
  /** How far the positions of a repeat may be off from what the clock says. */
  private static readonly REPEAT_SLACK_MS = 2_000

  private _currentTrack: GsmtcTrack = EMPTY_TRACK
  private _helperPath: string
  private _process: ChildProcess | null = null
  private _readline: ReturnType<typeof createInterface> | null = null
  private _stderrReadline: ReturnType<typeof createInterface> | null = null
  private _restartTimer: ReturnType<typeof setTimeout> | null = null
  private _stopped = false
  private _sourceFilter = 'auto'
  /** The app that last played a song, so a restarted helper goes back to it instead of choosing anew. */
  private _lastPlayingApp = ''
  /** The newest cover the helper sent, and the song it is for. */
  private _cover: CoverArt | null = null
  /** The last answer to `list`, shown while the helper can't give a new one. */
  private _sessions: SourceSessionOption[] = []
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
  // The current song jumped back to its start and may be playing again (see _confirmRepeat).
  // `seen` is the reading that showed the jump.
  private _repeat: (NewStart & { song: GsmtcTrack; seen: object | null; timer: ReturnType<typeof setTimeout> }) | null = null
  // Whether the newest reading's position is where the song before it would have been by then.
  private _carriedOn = false
  // Since when the current song has been playing, and whether it was new then or only resumed. Null
  // when that isn't known (the first song seen, another app's) and while nothing plays.
  private _playing: { since: number; isNew: boolean } | null = null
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

  /** The song length in the newest reading, in ms; 0 when the player doesn't say. */
  get latestDurationMs(): number {
    const ms = this._latest?.track.durationMs ?? 0
    return Number.isFinite(ms) && ms > 0 ? ms : 0
  }

  /**
   * Remember the newest reading, and when it shows the position going back to the start, how much of
   * the old song was left. Must see every reading (lines and snapshots), or a jump is missed.
   * Returns when the song started over, if this reading looks like it did.
   */
  private _noteReading(track: GsmtcTrack): NewStart | null {
    let newStart: NewStart | null = null
    const at = Date.now()
    const last = this._latest
    const expectedMs = this.estimatePositionMs(at)
    this._carriedOn = false
    if (last && expectedMs !== null && (last.track.sourceAppId ?? '') === (track.sourceAppId ?? '')) {
      const pos = track.positionMs ?? 0
      // Not for the first second: two changes that quick look the same, and a wrong guess costs more.
      this._carriedOn = pos >= GsmtcService.WENT_BACK_MIN_MS && Math.abs(pos - expectedMs) < GsmtcService.WENT_BACK_MIN_MS
      if (pos + GsmtcService.WENT_BACK_MIN_MS < expectedMs) {
        const lengthMs = last.track.durationMs ?? 0
        const leftMs = lengthMs > 0 ? Math.max(0, lengthMs - expectedMs) : null
        const startedAt = at - pos
        const nearStart = pos <= GsmtcService.SONG_START_MAX_MS
        if (nearStart) this._wentBack = { leftMs, at, startedAt, sourceAppId: track.sourceAppId ?? '' }
        if (expectedMs >= GsmtcService.REPEAT_MIN_FROM_MS) {
          const ranOut = leftMs !== null && leftMs <= RAN_OUT_MAX_LEFT_MS
          // Some players report only every few seconds (measured: 6 s), so a song that ran out can be
          // far in again by then. It is a new start when that was the moment the old one ended.
          const endedAt = last.at + lengthMs - (last.track.positionMs ?? 0)
          const inTime = Math.abs(startedAt - endedAt) <= GsmtcService.REPEAT_SLACK_MS
          if (ranOut ? nearStart || inTime : pos <= GsmtcService.REPEAT_START_MAX_MS) newStart = { startedAt, ranOut }
        }
      }
    }
    this._latest = { track, at }
    return newStart
  }

  /**
   * The current song jumped back to its start. Look again once a new title can no longer be on its
   * way; only then is it the same song playing again.
   */
  private _awaitRepeat(song: GsmtcTrack, newStart: NewStart | null): void {
    if (!newStart || this.isExpectingRestart()) return
    this._clearRepeat()
    const timer = setTimeout(() => void this._confirmRepeat(), GsmtcService.WENT_BACK_VALID_MS)
    this._repeat = { song, ...newStart, seen: this._latest, timer }
  }

  private _clearRepeat(): void {
    if (this._repeat) clearTimeout(this._repeat.timer)
    this._repeat = null
  }

  /**
   * Report the song as a new one if it really started over WENT_BACK_VALID_MS ago.
   *
   * Robustness / pitfalls guarded against:
   * - A next song whose title comes late: a new title within that time is an ordinary song change and
   *   ends this. So do a pause, a stop, another player and a restart that this app asked for.
   * - A player that reports 0:00 for a moment, or always: the player is asked again, and the song must
   *   be as far in as the time since the jump. Otherwise nothing is reported. When it doesn't answer and
   *   has said nothing since the jump, only a song that had run out counts: that the jump came just then
   *   is a second sign, and in the middle of a song there is none.
   * - The song changing while the player is asked: `_repeat` is compared again after the wait.
   * - Cutting late because of the wait: `repeatedAt` says when the song started over, and the recorder
   *   for the next song has been running since before then.
   * - A jump that was already reported without a title (the last event came late in the song): the wait
   *   for its title ends here, or the title of the next song would be taken for it.
   */
  private async _confirmRepeat(): Promise<void> {
    const repeat = this._repeat
    if (!repeat) return
    // In the middle of a song the answer decides, so a slow player gets the 2 s the helper gives it.
    const answer = await this.snapshot(repeat.ranOut ? 1_000 : 2_500)
    if (this._repeat !== repeat) return
    this._clearRepeat()
    if (!answer && this._latest === repeat.seen && !repeat.ranOut) {
      log(`[GSMTC] "${repeat.song.title}" went back to its start, but the player says no more about it — not taken for a repeat`)
      return
    }
    const positionMs = this.estimatePositionMs()
    const reading = answer ?? this._latest?.track
    if (!reading || positionMs === null || !reading.isPlaying || !tracksEqual(reading, repeat.song)) return
    if (Math.abs(positionMs - (Date.now() - repeat.startedAt)) > GsmtcService.REPEAT_SLACK_MS) {
      log(`[GSMTC] "${reading.title}" is at ${positionMs}ms — it did not start over`)
      return
    }
    log(`[GSMTC] "${reading.title}" started over ${Date.now() - repeat.startedAt}ms ago`)
    const track = this._withCover({ ...reading, positionMs })
    const prev = this._currentTrack
    // Kept as of its start, like any song: the next jump back is then looked at in the same way.
    this._currentTrack = { ...track, positionMs: 0 }
    if (this._metadataPending) {
      this._metadataPending = false
      this._metadataPendingPollCount = 0
      this._prevTrackBeforeReset = { ...EMPTY_TRACK }
      this.emit('trackMetadataUpdated', track)
      return
    }
    this._wentBack = null
    this._playing = null
    this.emit('trackChanged', prev, track, { ranOut: repeat.ranOut, wentBackAt: repeat.startedAt, repeatedAt: repeat.startedAt })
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
      wentBackAt: current ? back.startedAt : null,
      ...(this._carriedOn ? { oldPosition: true as const } : {})
    }
  }

  /**
   * Whether a jump back to the start is the player correcting itself: the song has only just begun to
   * play, so it can't have been played from the position before. Players send a new title while they
   * still hold the old song's position, and a position that ran on while the song was paused.
   *
   * The right position can also come much later (measured: 2 s). It is a correction then too when it
   * says that the song began with its title.
   */
  private _isStartCorrection(positionMs: number): boolean {
    if (!this._playing) return false
    const now = Date.now()
    const ageMs = now - this._playing.since
    if (ageMs >= 0 && ageMs <= MAX_JUMP_CORRECTION_MS) return true
    return this._playing.isNew && Math.abs(now - positionMs - this._playing.since) <= MAX_JUMP_CORRECTION_MS
  }

  /**
   * Whether a start is the new song's own, heard of late, and not the song starting over: for that it
   * must have played for a while first. Taken for a repeat, it would end "stop after this song" with
   * nothing saved.
   */
  private _isOwnStart(start: NewStart): boolean {
    return this._playing?.isNew === true && start.startedAt < this._playing.since + GsmtcService.REPEAT_MIN_FROM_MS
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
    this._clearRepeat()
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
    this._clearRepeat()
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

  /** Announce the current song's cover again, for a listener that has only just started. */
  fetchArtworkForCurrentTrack(): void {
    if (this._currentTrack.title && this._currentTrack.albumArtFile) this.emit('artworkUpdated', this._currentTrack)
  }

  /**
   * The helper found a song's cover, or takes one back. It comes after the line with the song, and
   * says which song it is for: by then another one can be playing, which must not get this cover.
   */
  private _handleCover(cover: CoverArt): void {
    this._cover = cover
    const current = this._currentTrack
    if (!tracksEqual(current, { ...current, ...cover })) return
    this._currentTrack = { ...current, albumArtFile: cover.albumArtFile, albumArtMime: cover.albumArtMime }
    this.emit('artworkUpdated', this._currentTrack)
  }

  /** The track with its cover, when that is known. The helper's song lines never have one. */
  private _withCover(track: GsmtcTrack): GsmtcTrack {
    const cover = this._cover
    if (!cover || !tracksEqual(track, { ...track, ...cover })) return track
    return { ...track, albumArtFile: cover.albumArtFile, albumArtMime: cover.albumArtMime }
  }

  /**
   * The open players, one entry per app, from the running helper. While it can't answer (it is being
   * restarted, or still busy with the last list) this is what it said before.
   */
  async listSessions(): Promise<SourceSessionOption[]> {
    const reply = await this._sendCommand({ cmd: 'list' }, 2_500)
    if (!reply.ok || !Array.isArray(reply.sessions)) return this._failed ? [] : this._sessions
    // Already in the order in which they would be picked, so the first of an app is its best.
    const byApp = new Map<string, SourceSessionOption>()
    for (const s of reply.sessions) {
      const sourceAppId = (s.sourceAppId ?? '').trim()
      if (!sourceAppId || byApp.has(sourceAppId)) continue
      byApp.set(sourceAppId, {
        sourceAppId,
        title: s.title ?? '',
        artist: s.artist ?? '',
        isPlaying: !!s.isPlaying,
        hasArtwork: !!s.hasArtwork
      })
    }
    this._sessions = Array.from(byApp.values())
    return this._sessions
  }

  constructor() {
    super()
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
    this._clearRepeat()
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
    const args = [this._sourceFilter || 'auto']
    if (this._lastPlayingApp) args.push(this._lastPlayingApp)
    const proc = spawn(this._helperPath, args, {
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
        const parsed = JSON.parse(line) as GsmtcTrack | HelperReplyLine | { art: CoverArt }
        // A reply to a command has a numeric "reply" id and a cover has "art"; a track line has neither.
        if (typeof (parsed as HelperReplyLine).reply === 'number') {
          const r = parsed as HelperReplyLine
          this._settleCommand(r.reply, { ok: r.ok === true, reason: r.reason ?? null, track: r.track ?? null, sessions: r.sessions })
          return
        }
        if ('art' in parsed) {
          this._handleCover(parsed.art)
          return
        }
        const track = parsed as GsmtcTrack
        if (track.isPlaying && track.title && track.sourceAppId) this._lastPlayingApp = track.sourceAppId
        this._handleTrack(track)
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

  private _handleTrack(line: GsmtcTrack): void {
    const track = this._withCover(line)
    const prev = this._currentTrack
    const pos = (track.positionMs ?? 0)
    const newStart = this._noteReading(track)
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
        this._clearRepeat()
        this.emit('playStateChanged', false)
        return
      }

      const metadataArrived = !tracksEqual(track, this._prevTrackBeforeReset) && !!track.title
      const timedOut = this._metadataPendingPollCount >= GsmtcService.MAX_PENDING_POLLS
      log(`[GSMTC] pending-metadata: poll#${this._metadataPendingPollCount} metadataArrived=${metadataArrived} timedOut=${timedOut}`)

      if (metadataArrived || timedOut) {
        this._clearRepeat()
        this._metadataPending = false
        this._metadataPendingPollCount = 0
        this._prevTrackBeforeReset = { ...EMPTY_TRACK }
        this._currentTrack = track
        // The title can come with the old song's position, which is then corrected like after any change.
        if (metadataArrived) this._playing = { since: Date.now(), isNew: true }

        if (timedOut && !track.title) {
          // Timed out but metadata still hasn't arrived — emit nothing.
          // The recorder keeps running; the real title will arrive via trackChanged
          // which TrackSplitter will apply in-place (pendingMetadataUpdate stays true).
          log(`[GSMTC] pending-metadata: timed out with no title — staying silent, recorder continues`)
        } else {
          log(`[GSMTC] trackMetadataUpdated → "${track.title}" by "${track.artist}" (timedOut=${timedOut})`)
          this.emit('trackMetadataUpdated', track)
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
      if (tracksEqual(prev, track) && this._isStartCorrection(pos)) {
        const isNew = this._playing?.isNew === true
        log(`[GSMTC] position ${prev.positionMs ?? 0}ms → ${pos}ms right after "${track.title}" ${isNew ? 'began' : 'was resumed'} — a correction, not a track change`)
        this._currentTrack = track
        // The jump is used up only when it was this song's own beginning. After a resume it can also
        // be the next song, whose title is still to come and needs it.
        this.emit('startCorrected', track, isNew ? this._takeChangeInfo(track) : null)
        return
      }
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
        this._playing = null
        this._awaitRepeat(track, newStart)
        this.emit('trackChanged', prev, sentinel, this._takeChangeInfo(sentinel))
      } else {
        log(`[GSMTC] trackChanged: "${prev.title}" → "${track.title}" by "${track.artist}"`)
        this._currentTrack = track
        this._clearRepeat()
        const sameApp = (prev.sourceAppId ?? '') === (track.sourceAppId ?? '')
        if (!track.isPlaying || !sameApp) {
          // Another app's song, or the first one seen: it can have been playing for any time.
          this._playing = null
        } else if (prev.title !== track.title || prev.artist !== track.artist) {
          this._playing = { since: Date.now(), isNew: true }
        } else if (!prev.isPlaying) {
          this._playing = { since: Date.now(), isNew: false }
        } // else only its album arrived late: playing since before
        this.emit('trackChanged', prev, track, this._takeChangeInfo(track))
      }
    } else if (prev.isPlaying !== track.isPlaying) {
      log(`[GSMTC] playStateChanged → ${track.isPlaying}`)
      this._currentTrack = track
      this._playing = track.isPlaying ? { since: Date.now(), isNew: false } : null
      this._clearRepeat()
      this.emit('playStateChanged', track.isPlaying)
    } else if (newStart && this._isOwnStart(newStart)) {
      log(`[GSMTC] "${track.title}" is at ${pos}ms: the start it had with its title, not a repeat`)
      this._wentBack = null // it was this song's, so it says nothing about the next change
    } else if (!this._isStartCorrection(pos)) {
      this._awaitRepeat(track, newStart)
    }
  }
}

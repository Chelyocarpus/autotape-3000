import { EventEmitter } from 'events'
import { unlinkSync } from 'fs'
import { powerSaveBlocker } from 'electron'
import type { GsmtcService, GsmtcTrack, TrackChangeInfo } from './GsmtcService'
import { AudioRecorder } from './AudioRecorder'
import { LosslessSourceCache } from './LosslessSourceCache'
import { ensureParentDir, resolveOutputPath, swapExtension, type DuplicateAction, type MediaFormat } from './FileManager'
import { buildEncodeTags } from './MetadataTagger'
import { encodeRecording, moveIntoPlace, placeSong, placeUncut } from './AudioEncoder'
import { SongFiles } from './SongFiles'
import { saveProblem } from './UnsavedRecordings'
import { removeTempWav } from './TempFileRemoval'
import type { SongSwitch } from './CutClips'
import { CUT_TAIL_MARGIN_MS, CUT_TAIL_MAX_MS, LOADING_PAUSE_MS, MAX_JUMP_CORRECTION_MS, MIN_PIECE_SEC, NEXT_AFTER_PAUSE_MS, captureLagSec, cutAfterSwitchSec, positionIsElapsed, songBeganAt } from './cutTiming'
import { PLAYER_DEVICE_ID, captureSource } from '../../shared/audioDevice'
import { getAudioFormat } from '../../shared/audioFormats'
import { log, logError } from './log'
import { describeError } from '../../shared/errors'
import { assessEnd, type EndedBy } from '../../shared/completeness'
import type { MidSongChoice, MidSongPrompt, MidSongStart, PartialSongs, RecorderPhase, RecordingEntry, RecordingProgress, SavingTrack } from '../../shared/types'

export type { RecordingEntry } from '../../shared/types'

let lastEntryId = 0

// What the user is told when a restart can't happen. They must say what is actually known: a player
// that can't seek is not the same as a helper that didn't answer.
const CANT_RESTART_NOTE = "This player can't restart songs, so Autotape is waiting for the next song."
const COULDNT_CHECK_NOTE = "Autotape couldn't check whether this player can restart songs, so it is waiting for the next song."
const COULDNT_RESTART_NOTE = "Autotape couldn't restart this song, so it is waiting for the next song."
// The recorder is gone, so what the window shows must not look like a recording in progress.
const RECORDER_STOPPED_NOTE = 'The recorder stopped on its own, so this song was not saved. Autotape is waiting for the next song.'
const RECORDER_WONT_START_NOTE = "The recorder couldn't start, so this song is not being saved. Autotape is waiting for the next song."
const RECORDER_STOPPED_ROW = 'Recording stopped unexpectedly, so this song was not saved.'
const RECORDER_WONT_START_ROW = "Recording couldn't start, so this song was not saved."

/**
 * Id for a new recordings-list row. The list and the trim flow find a row by this id, so two rows
 * must never share one.
 *
 * Robustness / pitfalls guarded against:
 * - Two rows created in the same millisecond (a skipped song and the next song's row, a crash row
 *   and a finish row): a bare `Date.now()` gave both the same id, so the list drew them under one
 *   key and a trim updated both. The id is the clock time, bumped past the last one handed out
 *   whenever the clock has not moved on, so ids are unique and increasing within this process.
 * - The clock stepping backwards (a system time change): the bump keeps ids increasing anyway.
 * - Ids staying plain digit strings, as before, so nothing that stores or compares them changes.
 */
function nextEntryId(): string {
  const now = Date.now()
  lastEntryId = now > lastEntryId ? now : lastEntryId + 1
  return String(lastEntryId)
}

/** What _finalizeStoppedRecording needs to turn one stopped recording into a saved (or dropped) song. */
interface FinalizeArgs {
  /** The id of this recording's row, the same whichever way the save ends. */
  entryId: string
  settings: TrackSplitterSettings
  track: GsmtcTrack
  /** When the song began to be recorded, for its row and its date folder. Not when its recorder was started. */
  recordedAt: number
  tmpWav: string
  durationSec: number
  dropIfShortOnTrackChange: boolean
  /** Where the song starts in the file, in seconds. */
  trimSec?: number
  /** The song's precise length in seconds. */
  maxDurationSec?: number
  /** Save everything the file holds after the start instead of cutting at maxDurationSec. */
  keepToEnd?: boolean
  /** Ms of the song's start that this recording is missing; 0 or absent when it has all of it. */
  startedLateMs?: number
  /** Ms of the song's start this recording is missing, however small; counted as covered by the end check. */
  missingStartMs?: number
  /** The song's length in ms as confirmed while recording; 0 or absent when unknown. */
  songMs?: number
  /** Why recording ended; only used when the end of the song is missing. */
  endedBy?: EndedBy
  /** Drop it when it is shorter than MIN_PIECE_SEC. For a recording that the player ended, not the user. */
  dropTinyPiece?: boolean
}

/** The moment two songs are cut apart. Shared by both, so a correction moves the cut for both. */
interface Cut {
  at: number
}

export interface TrackSplitterSettings {
  outputDir: string
  format: MediaFormat
  bitrate: number
  deviceId: string
  duplicateAction: DuplicateAction
  sessionFilter: string
  minSaveSeconds: number
  /** Subfolders to save into under outputDir (e.g. "{artist}/{album}"); empty = none. */
  folderTemplate?: string
  /** What to do when recording is started well into a song. Anything unknown counts as 'ask'. */
  midSongStart?: MidSongStart
  /** Where two songs are cut apart, in seconds after the player began the new one (see cutTiming.ts). */
  cutAfterRanOutSec?: number
  cutAfterByHandSec?: number
  /**
   * What to do with a song that is missing its start or end. Anything but exactly 'folder' or
   * 'skip' counts as 'keep': an unknown value never moves or drops a recording.
   */
  partialSongs?: PartialSongs
}

/** The ways a song can be flagged for the user while recording is armed but not yet saving it. */
const MID_SONG_STARTS: readonly MidSongStart[] = ['ask', 'restart', 'wait', 'here']

export declare interface TrackSplitter {
  on(event: 'recordingStarted', listener: (track: GsmtcTrack) => void): this
  on(event: 'recordingFinished', listener: (entry: RecordingEntry) => void): this
  on(event: 'recordingTrackUpdated', listener: (track: GsmtcTrack) => void): this
  /** A stopped recording is now being encoded/written to disk — for a "processing" UI indicator. */
  on(event: 'recordingFinalizing', listener: (track: SavingTrack) => void): this
  on(event: 'error', listener: (err: Error) => void): this
  on(event: 'silenceWarning', listener: () => void): this
  on(event: 'audioDetected', listener: () => void): this
  /** A "stop after this song" request has run its course and recording is now fully off. */
  on(event: 'sessionEnded', listener: () => void): this
  /** Two songs met in a recording that began before the change, so its sound can be looked at. */
  on(event: 'songSwitched', listener: (change: SongSwitch) => void): this
  /** The mid-song prompt, restart or wait started, changed or ended — see RecorderPhase. */
  on(event: 'phaseChanged', listener: (phase: RecorderPhase) => void): this
}

export class TrackSplitter extends EventEmitter {
  private static readonly DEFAULT_MIN_SAVE_SECONDS = 0
  /**
   * How long nothing may be playing before the warm recorder is stopped and its file deleted. A pause
   * shorter than this (or a player that reports "paused" for a moment while it jumps) changes nothing,
   * so a song change right after still finds a warm recorder.
   */
  static readonly WARM_IDLE_GRACE_MS = 30_000
  /**
   * A warm recorder older than this is replaced by a fresh one, but only while no song is being
   * recorded (see _onWarmAgeTimer). While one is recorded the warm file is as old as the song, which
   * is the same as before.
   */
  static readonly WARM_MAX_AGE_MS = 5 * 60_000
  /** The old warm recorder stays the one promoted until its replacement has been capturing this long. */
  static readonly WARM_OVERLAP_MS = 2_000
  /** When a rotation was not possible (a song is being recorded, or the new one did not start), ask again after this. */
  static readonly WARM_ROTATE_RECHECK_MS = 60_000
  /** How long to wait before looking again for a player whose program was not found. */
  static readonly PLAYER_RETRY_MS = 10_000
  /**
   * How long after a pause to look for another player that plays, and how often. Autotape moves on to it
   * about 5 s after the first one stopped (see native/gsmtc-helper).
   */
  static readonly NEXT_PLAYER_LOOK_MS = 7_000
  static readonly NEXT_PLAYER_EVERY_MS = 500
  /** Recording pressed further than this into a song counts as "mid-song"; under it nothing is asked. */
  static readonly MID_SONG_THRESHOLD_MS = 5_000
  /** How long a restart gets to show the player back near the start before it is given up on. */
  private static readonly RESTART_VERIFY_MS = 2_000
  private static readonly RESTART_POLL_MS = 250
  /** "Near 0:00": the position the player must be at (or under) for the restart to count as done. */
  private static readonly RESTART_NEAR_START_MS = 3_000
  /**
   * How far into a recording the song's length is read. Right after a song change the player can
   * still report the previous song's timeline, so the length is not taken from the change itself.
   */
  private static readonly SONG_LENGTH_READ_DELAY_MS = 3_000
  /** How far ahead of the recording the player's position may be before its length is not trusted. */
  private static readonly POSITION_SLACK_MS = 3_000
  /** resolveOutputPath() only returns null when duplicateAction is 'skip' and the file already exists. */
  private static readonly DUPLICATE_SKIP_REASON = 'A file with this name already exists (duplicate action: skip)'

  private _recorder = new AudioRecorder()
  private _settings: TrackSplitterSettings | null = null
  private _active = false
  /** Saves (encode + move into place) still running, including ones finishing in the background. */
  private _savesInFlight = 0
  /** The captured WAVs of the songs that are being saved right now. */
  private readonly _beingSaved = new Set<string>()
  private _currentTrack: GsmtcTrack | null = null
  /** When the current song's recorder was started. All cuts are counted from here. */
  private _recordingStartedAt = 0
  /** When the current song began to be recorded; a warm recorder was started some time before it. */
  private _songRecordedAt = 0
  /** The id the row of the current recording will have. Set together with its start, by _beginRecordingAt. */
  private _entryId = ''
  private _stopInFlight: Promise<void> | null = null
  private _pendingMetadataUpdate = false
  // "Stop after this song" was requested: the song being recorded is allowed to finish, and the
  // next track change (or the music stopping) ends recording instead of starting a new one.
  private _stopAfterTrack = false
  // The song just reported as "already exists" and still playing. While it is, the same song coming
  // round again (late album, artwork, pause/resume) is not a new song and gets no second row.
  private _skippedDuplicate: GsmtcTrack | null = null
  // The time the output path was looked up with when that song was skipped. A date folder is chosen
  // from it, so asking again later (after midnight) has to use the same moment to find the same file.
  private _skippedDuplicateAt = 0

  // Pre-warmed recorder: always-running ffmpeg that can be promoted instantly
  // on a track change, eliminating the process spawn delay.
  private _warmRecorder: AudioRecorder | null = null
  private _warmStartedAt = 0
  // The temp file each warm recorder writes, so a discarded one can be deleted. Weak: a recorder that
  // was promoted to record a song (and so is never discarded) takes its entry with it.
  private _warmFiles = new WeakMap<AudioRecorder, string>()
  // What each recorder records from (see captureSource): with player capture, one player's program.
  private _sources = new WeakMap<AudioRecorder, string>()
  // The player that plays while the current one is paused, so the next to be followed (its app id).
  private _nextPlayer: string | null = null
  private _nextPlayerLook = 0
  // The replacement being started while the old warm recorder is still the one a song change promotes.
  private _warmNext: { rec: AudioRecorder; startedAt: number } | null = null
  private _warmSwapTimer: ReturnType<typeof setTimeout> | null = null
  private _warmAgeTimer: ReturnType<typeof setTimeout> | null = null
  // Armed when nothing is playing; stops the warm recorder if it still isn't after WARM_IDLE_GRACE_MS.
  private _warmIdleTimer: ReturnType<typeof setTimeout> | null = null
  // The warm recorder was stopped because nothing played for a while; it is not restarted until music does.
  private _warmIdle = false
  // Seconds from launching the recorder to where this song is cut in. On the clock, not in the file:
  // the file begins a little after the launch (see captureLagSec), which is taken off when it is saved.
  private _trimSec = 0
  // The newest song change, which the player can still correct for a moment (see _onStartCorrected).
  private _lastCut: { cut: Cut; madeAt: number; track: GsmtcTrack; recorder: AudioRecorder; announced: SongSwitch | null } | null = null
  // The song whose recording a pause ended, until another recording begins (see _songBeforePause).
  private _pausedSong: { track: GsmtcTrack; at: number } | null = null
  // The song that just began was reported as paused, and may only be loading (see _holdPause).
  private _pauseHold: { pausedAt: number; timer: ReturnType<typeof setTimeout> } | null = null
  private _powerSaveBlockerId: number | null = null
  // Pending restart timer for the warm recorder — prevents tight restart loops on ffmpeg exit.
  private _warmRestartTimer: ReturnType<typeof setTimeout> | null = null
  // Ms of the song's beginning that the current recording is missing (0 = none worth a mark).
  private _startedLateMs = 0
  // Ms of the song's beginning the current recording is missing, however small (0 = none known).
  // Unlike _startedLateMs this has no threshold: it is what the end-of-song check counts as covered.
  private _missingStartMs = 0
  // The current song's length in ms as read a few seconds into the recording; 0 = not confirmed.
  private _songMs = 0
  private _lengthTimer: ReturnType<typeof setTimeout> | null = null
  // What the recorder is doing besides recording (see RecorderPhase), and the song it concerns.
  private _phase: RecorderPhase = { phase: 'normal' }
  private _flowTrack: GsmtcTrack | null = null
  /** When the open prompt's position was read (epoch ms): its position is that old by the time of an answer. */
  private _promptAt = 0
  // Bumped whenever a prompt/restart is cancelled or finished, so an await that was in progress
  // can tell that it has been overtaken and must not act.
  private _flowId = 0
  private _beginInFlight = false

  /**
   * `_songFiles` knows which files are being written, and lets one write at a time touch each.
   * `_keepUnsaved` takes over the recording of a song that could not be saved and says where it is now, or
   * null when there is none. It must not throw (see UnsavedRecordings).
   */
  constructor(
    private readonly _gsmtc: GsmtcService,
    private readonly _songFiles = new SongFiles(),
    private readonly _keepUnsaved: (wavPath: string, song: GsmtcTrack) => Promise<string | null> = async () => null
  ) {
    super()
    this._wireRecorderToSplitter(this._recorder)
  }

  /** Wire active-recorder events (error, stopped, silence) to this splitter. */
  private _wireRecorderToSplitter(r: AudioRecorder): void {
    r.on('error', (err) => {
      // Clean up first: if a listener of ours throws, the song's state must still be cleared.
      this._onActiveRecorderDied(r, err.message)
      this.emit('error', err)
    })
    // 'stopped' also fires after every stop we ask for; _onActiveRecorderDied tells those apart.
    r.on('stopped', (tmpWav: string) => this._onActiveRecorderDied(r, undefined, tmpWav))
    r.on('silence-warning', () => this.emit('silenceWarning'))
    r.on('audio-detected', () => this.emit('audioDetected'))
  }

  /**
   * Enable recording. Sets settings and subscribes to GSMTC events.
   *
   * Robustness / pitfalls guarded against:
   * - Called twice (a double click, or two renderer windows): the second call only refreshes the
   *   settings. Without this each call attached the four GSMTC handlers again, so every track
   *   change was handled twice and could start two recordings of the same song.
   * - Stop in between: stopListening() clears `_active`, so a later start subscribes again.
   */
  startListening(settings: TrackSplitterSettings): void {
    this._settings = settings
    if (this._active) return
    this._activate()

    const currentTrack = this._gsmtc.currentTrack
    if (this._matchesSelectedSource(currentTrack) && currentTrack.isPlaying && currentTrack.title) {
      this._startRecording(currentTrack)
      // The loop-based currentTrack has no artwork — fetch it asynchronously.
      this._gsmtc.fetchArtworkForCurrentTrack()
    }
  }

  /** Subscribe to GSMTC events and prime the warm recorder. Recording a song is the caller's step. */
  private _activate(): void {
    this._active = true
    this._stopAfterTrack = false
    this._skippedDuplicate = null
    this._skippedDuplicateAt = 0
    this._resetFlow()

    this._gsmtc.on('trackChanged', this._onTrackChanged)
    this._gsmtc.on('startCorrected', this._onStartCorrected)
    this._gsmtc.on('trackMetadataUpdated', this._onTrackMetadataUpdated)
    this._gsmtc.on('playStateChanged', this._onPlayStateChanged)
    this._gsmtc.on('artworkUpdated', this._onArtworkUpdated)

    // Pre-warm a recorder so it's ready to promote on the next track change. With nothing playing yet
    // it is only kept for the idle grace period (the music usually starts within it).
    this._warmIdle = false
    this._startWarmRecorder()
    if (!this._isPlayingSelectedSource()) this._armWarmIdleTimer()
  }

  /**
   * Enable recording like startListening(), but when the song is already well into it, deal with
   * the missing start according to the "when recording starts mid-song" setting instead of
   * quietly saving a clipped file: ask, restart the song, wait for the next one, or record from here.
   *
   * Robustness / pitfalls guarded against:
   * - A stale position: the helper writes a line only when the player says something, so the
   *   stored position can be minutes old. A fresh reading is asked for first; if the helper does not
   *   answer, the last line plus the time since it arrived is used (GsmtcService.estimatePositionMs).
   * - Called twice (double click, two windows): the second call only refreshes the settings, and
   *   one in flight is never doubled, so no second prompt or restart.
   * - Stopped, or the song changed, while the reading was awaited: the session id and the recording
   *   state are re-checked after the await, and a song change already handled by the normal path
   *   (which started its own recording) is left alone.
   * - A song that would only be reported as "already exists": checked before anything is asked or
   *   the player is touched, so the user's music is never jumped for a recording that won't happen.
   * - Nothing playing yet, or paused: nothing to ask about; recording is armed and starts when music
   *   plays, as before.
   * - Early in the song (at most MID_SONG_THRESHOLD_MS): recording starts at once, as before.
   */
  async beginRecording(settings: TrackSplitterSettings): Promise<void> {
    this._settings = settings
    if (this._active || this._beginInFlight) return
    this._beginInFlight = true
    try {
      this._activate()
      const flow = this._flowId
      const live = this._gsmtc.currentTrack
      if (!(this._matchesSelectedSource(live) && live.isPlaying && live.title)) return

      // A reading with no title could be of anything (a player still loading): it says nothing
      // about the song we know, so it is not used for the position or for "can it seek".
      const reading = await this._gsmtc.snapshot()
      const snap = reading && reading.title ? reading : null
      if (!this._active || flow !== this._flowId) return
      // A track change handled while waiting has already started its own recording, or is paused.
      if (this._currentTrack || this._recorder.isRunning || this._phase.phase !== 'normal') return
      const current = this._gsmtc.currentTrack
      if (!(this._matchesSelectedSource(current) && current.isPlaying && current.title)) return
      if (snap && !this._isSameSong(snap, current)) {
        // The reading is of another song than the one we know: let the track-changed handler decide.
        return
      }
      if (snap && !snap.isPlaying) return

      const positionMs = snap?.positionMs ?? this._gsmtc.estimatePositionMs() ?? current.positionMs ?? 0
      if (positionMs <= TrackSplitter.MID_SONG_THRESHOLD_MS || this._isStillDuplicate(current)) {
        this._startRecording(current, { startPositionMs: positionMs })
        this._gsmtc.fetchArtworkForCurrentTrack()
        return
      }

      const canRestart = snap?.canSeek === true
      const setting = MID_SONG_STARTS.find((m) => m === this._settings?.midSongStart) ?? 'ask'
      log(`[Splitter] begin: "${current.title}" is ${Math.round(positionMs / 1000)}s in — setting=${setting} canRestart=${canRestart}`)

      if (setting === 'here') {
        this._startMidSong(current, positionMs)
      } else if (setting === 'wait') {
        this._waitForNextSong(current)
      } else if (setting === 'restart') {
        if (canRestart) void this._restartSong(current)
        else this._waitForNextSong(current, snap ? CANT_RESTART_NOTE : COULDNT_CHECK_NOTE)
      } else {
        const prompt: MidSongPrompt = {
          title: current.title,
          artist: current.artist,
          positionMs,
          canRestart
        }
        this._flowTrack = current
        this._promptAt = Date.now()
        this._setPhase({ phase: 'choosing', prompt })
      }
    } finally {
      this._beginInFlight = false
    }
  }

  /**
   * The user's answer to the mid-song prompt. Returns 'stale' when there is no prompt open any more
   * (the song changed, the music paused, recording was stopped, a second click): nothing is done.
   *
   * Robustness / pitfalls guarded against:
   * - An answer for a prompt that is already gone: the phase is checked here, so a late click can
   *   never start a recording, restart a song or wait for something nobody is waiting for.
   * - An unexpected value (this arrives over IPC): only the three known answers are acted on.
   * - Double answers: the first one leaves the 'choosing' phase, so the second finds it closed.
   * - "Restart" for a player that can't: the prompt does not offer it; if it is sent anyway, it is
   *   treated as waiting for the next song instead of jumping a player that refuses.
   */
  resolveMidSong(choice: MidSongChoice): 'ok' | 'stale' {
    const prompt = this._phase.prompt
    const flowTrack = this._flowTrack
    if (!this._active || this._phase.phase !== 'choosing' || !prompt || !flowTrack) return 'stale'
    if (choice !== 'restart' && choice !== 'wait' && choice !== 'here') return 'stale'
    // Late album or artwork may have arrived while the prompt was open.
    const live = this._gsmtc.currentTrack
    const track = this._isSameSong(flowTrack, live) ? live : flowTrack
    this._flowId++
    this._setPhase({ phase: 'normal' })
    if (choice === 'here') {
      // With no live estimate (the helper is down), the position at the prompt plus the time the
      // song has played since, so the missing start is not understated.
      const pos = this._gsmtc.estimatePositionMs() ?? prompt.positionMs + Math.max(0, Date.now() - this._promptAt)
      this._startMidSong(track, pos)
    } else if (choice === 'wait') {
      this._waitForNextSong(track)
    } else if (prompt.canRestart) {
      void this._restartSong(track)
    } else {
      this._waitForNextSong(track, CANT_RESTART_NOTE)
    }
    return 'ok'
  }

  /** What the recorder is doing besides recording; 'normal' when nothing special. */
  get phase(): RecorderPhase {
    return this._phase
  }

  /**
   * How much of the current song is recorded so far, or null while no song is being recorded.
   * Counted from where the song is cut, so a warm recorder's sound from before it is left out.
   */
  get recordingProgress(): RecordingProgress | null {
    if (!this._recorder.isRunning || !this._currentTrack || this._recordingStartedAt <= 0) return null
    const recordedMs = Math.max(0, Date.now() - this._recordingStartedAt - this._trimSec * 1000)
    return { entryId: this._entryId, recordedMs, startedLateMs: this._startedLateMs }
  }

  /**
   * A recording begins: when its recorder was started, when the song itself began to be recorded
   * (now), and the id its row will have.
   *
   * Robustness / pitfalls guarded against:
   * - A song listed before one that played earlier: a warm recorder can have been running since before
   *   the previous song was resumed, so its start says nothing about the order of the songs. Rows and
   *   date folders use the moment the song took the recorder over; only the cuts use its start.
   * - Two recordings taken for one: the id is new for each, also when two recorders were started in
   *   the same millisecond or the same song plays twice, so the start time can't tell them apart.
   * - A row that can't be matched to its recording: every way the recording can end (saved, skipped,
   *   failed, crashed) reports this id, and so do its progress and its "saving" message.
   */
  private _beginRecordingAt(recorderStartedAt: number): void {
    this._recordingStartedAt = recorderStartedAt
    this._songRecordedAt = Date.now()
    this._entryId = nextEntryId()
    this._pausedSong = null
  }

  /**
   * The title of the song that `track` follows when the player paused between the two, or null when
   * there is none: it is the same song going on, another app, a song whose title never came, or the
   * pause was too long ago.
   */
  private _songBeforePause(track: GsmtcTrack, startedAt: number): string | null {
    const before = this._pausedSong
    if (!before || !TrackSplitter._hasRealTitle(before.track) || !track.title || this._isSameSong(before.track, track)) return null
    if ((before.track.sourceAppId ?? '') !== (track.sourceAppId ?? '')) return null
    return Math.abs(startedAt - before.at) <= NEXT_AFTER_PAUSE_MS ? before.track.title : null
  }

  private _setPhase(next: RecorderPhase): void {
    const prev = this._phase
    if (prev.phase === next.phase && prev.note === next.note && prev.prompt === next.prompt) return
    this._phase = next
    if (next.phase === 'normal') this._flowTrack = null
    this.emit('phaseChanged', next)
  }

  /** Cancel any prompt, restart or wait: whatever is awaiting finds its flow id gone and stops. */
  private _resetFlow(): void {
    this._flowId++
    this._flowTrack = null
    if (this._phase.phase !== 'normal') this._setPhase({ phase: 'normal' })
  }

  /**
   * "Record from here": today's behaviour, but the row and the file say the start is missing.
   *
   * Robustness / pitfalls guarded against:
   * - A position that is past its date: the caller passes the position it measured just now (fresh
   *   snapshot, else extrapolated); this only converts it to a start time, clamped so a negative
   *   position cannot place the song's start in the future.
   * - A second recording started on top of the first: _startRecording() refuses while a recorder
   *   is running, so a repeated call changes nothing.
   * - The late mark lying: it is not set here. _startRecording() sets it only when the missing
   *   part is over MID_SONG_THRESHOLD_MS, so a song that is a moment in is not marked.
   */
  private _startMidSong(track: GsmtcTrack, positionMs: number): void {
    this._startRecording(track, { songStartedAt: Date.now() - Math.max(0, positionMs) })
    this._gsmtc.fetchArtworkForCurrentTrack()
  }

  /**
   * Let this song go: it is not saved, and recording starts cleanly at the next song.
   *
   * Robustness / pitfalls guarded against:
   * - The same song resuming (a pause, or a late album or artwork update) would otherwise be
   *   recorded from the middle: while waiting, _startRecording() refuses that song, and
   *   _onTrackChanged() ignores its metadata updates.
   * - A song or a position reset that really is new (the next track, or this one repeating from the
   *   start) ends the wait and is recorded in full by the normal track-change path.
   * - Stop: the stop button ends the session like any other idle state (see stopAfterTrack).
   */
  private _waitForNextSong(track: GsmtcTrack, note?: string): void {
    log(`[Splitter] waiting for the next song: "${track.title}" is not being recorded`)
    this._flowId++
    this._flowTrack = track
    this._setPhase(note ? { phase: 'waiting', note } : { phase: 'waiting' })
  }

  /**
   * Ask the player to jump back to 0:00, check that it did, and record the whole song.
   *
   * Robustness / pitfalls guarded against (it changes what the user hears, and writes to another app):
   * - Assuming the jump worked: the player's "accepted" reply is not trusted. The position is read
   *   again until it is near 0:00 or RESTART_VERIFY_MS has passed; if it never is (a player that
   *   ignores the request, an advert playing), this falls back to waiting for the next song and says
   *   so in the phase note. Recording never starts on the hope that it worked.
   * - A reply that was lost or late (timeout): not taken as failure either; the same position check
   *   decides, so a seek that did happen is still used.
   * - A definite refusal (not seekable, a different song, no helper): no wait; straight to the fallback.
   * - Unbounded polling: at most one reading per RESTART_POLL_MS (each one bounded) until the deadline.
   * - The song changing, the music pausing for good, or stopping while waiting: the flow id is checked
   *   after every await; a cancelled flow does nothing. A pause that is gone again by the end of the
   *   check (a player briefly reports "paused" while seeking) is not a pause; one that stays ends
   *   the session, the same rule as "stop after this song".
   * - The jump being read as a track change: GsmtcService.expectRestart() covers the window, and is
   *   always cleared again in `finally`.
   * - Keeping the old audio: the whole song is taken from the warm recorder, trimmed to start at the
   *   moment the position was 0:00 (position read minus time since), so what played before the jump
   *   is thrown away. Without a warm recorder it starts now, and a start later than that is marked.
   */
  private async _restartSong(track: GsmtcTrack): Promise<void> {
    const flow = ++this._flowId
    const alive = (): boolean => this._active && this._flowId === flow
    this._flowTrack = track
    this._setPhase({ phase: 'restarting' })
    const restartWindow = this._gsmtc.expectRestart(TrackSplitter.RESTART_VERIFY_MS + 3_000)
    try {
      const reply = await this._gsmtc.seekToStart(track)
      if (!alive()) return
      const refused = !reply.ok && reply.reason !== 'timeout'
      if (refused) log(`[Splitter] restart: the player did not take the request (${reply.reason})`)

      let verified: GsmtcTrack | null = null
      let verifiedAt = 0
      let lastSeen: GsmtcTrack | null = null
      // The window to see the player go back starts when the request has been answered (or given up
      // on), not when it was sent: a slow answer must not use up the time meant for checking.
      const deadline = Date.now() + TrackSplitter.RESTART_VERIFY_MS
      while (!refused && alive()) {
        const snap = await this._gsmtc.snapshot(500)
        if (!alive()) return
        if (snap) lastSeen = snap
        if (
          snap && snap.isPlaying && this._isSameSong(snap, track) &&
          (snap.positionMs ?? Number.POSITIVE_INFINITY) <= TrackSplitter.RESTART_NEAR_START_MS
        ) {
          verified = snap
          verifiedAt = Date.now()
          break
        }
        if (Date.now() >= deadline) break
        await new Promise((r) => setTimeout(r, Math.min(TrackSplitter.RESTART_POLL_MS, Math.max(0, deadline - Date.now()))))
      }
      if (!alive()) return

      if (!verified) {
        if (lastSeen && !lastSeen.isPlaying) {
          log('[Splitter] restart: the music is paused — ending the session')
          this._endSession()
          return
        }
        log('[Splitter] restart: the song did not go back to the start — waiting for the next one')
        this._waitForNextSong(
          track,
          refused
            ? reply.reason === 'not-seekable'
              ? CANT_RESTART_NOTE
              : COULDNT_RESTART_NOTE
            : "The player didn't go back to the start, so Autotape is waiting for the next song."
        )
        return
      }

      this._flowId++
      this._setPhase({ phase: 'normal' })
      const live = this._gsmtc.currentTrack
      const songTrack = this._isSameSong(track, live) ? live : track
      this._startRecording(songTrack, { songStartedAt: verifiedAt - (verified.positionMs ?? 0) })
      this._gsmtc.fetchArtworkForCurrentTrack()
    } catch (err) {
      // Nothing here is expected to throw. If something does, the phase must not stay on
      // "restarting" for good (which also makes a pause look like nothing): fall back to waiting.
      logError('[Splitter] restart failed unexpectedly', err)
      if (alive()) this._waitForNextSong(track, COULDNT_RESTART_NOTE)
    } finally {
      this._gsmtc.clearExpectedRestart(restartWindow)
    }
  }

  /**
   * Stop recording and remove event listeners.
   */
  async stopListening(): Promise<void> {
    this._detach()
    await this._stopRecording()
  }

  /** Stop listening for track changes and drop the warm recorder; leaves any running recording alone. */
  private _detach(): void {
    this._active = false
    this._resetFlow()
    this._stopAfterTrack = false
    this._skippedDuplicate = null
    this._skippedDuplicateAt = 0
    this._gsmtc.off('trackChanged', this._onTrackChanged)
    this._gsmtc.off('startCorrected', this._onStartCorrected)
    this._gsmtc.off('trackMetadataUpdated', this._onTrackMetadataUpdated)
    this._gsmtc.off('playStateChanged', this._onPlayStateChanged)
    this._gsmtc.off('artworkUpdated', this._onArtworkUpdated)
    this._clearLengthTimer()
    this._lastCut = null
    this._pausedSong = null
    this._clearPauseHold()
    this._forgetNextPlayer()
    this._killWarmRecorder()
  }

  /**
   * Ask recording to stop once the song being recorded is over, instead of cutting it off now.
   * Returns 'pending' when a song is being recorded and the stop is now waiting for it to end, or
   * 'stopped' when there was nothing to wait for (recording is off already, or armed with no song
   * in progress) and recording has been switched off right away. Calling `stopListening()` while
   * pending is the "stop now" escape hatch.
   *
   * Robustness / pitfalls guarded against:
   * - Waiting for nothing: with no recording in progress there is no song end to wait for, so this
   *   stops at once. Otherwise an armed-but-idle deck would sit in "stopping" forever.
   * - Not listening at all (never started, or already stopped): the flag is not set, so it can't
   *   leak into the next start; the result is 'stopped'.
   * - Repeated requests: setting the flag again is harmless and still returns 'pending'.
   * - Flag outliving the session: it is cleared by startListening(), _detach() (every stop path)
   *   so a later session never inherits a stale "stop after this song".
   */
  async stopAfterTrack(): Promise<'pending' | 'stopped'> {
    if (this._active && this._currentTrack && this._recorder.isRunning) {
      this._stopAfterTrack = true
      log(`[Splitter] stopAfterTrack: waiting for "${this._currentTrack.title}" to finish`)
      return 'pending'
    }
    await this.stopListening()
    return 'stopped'
  }

  /**
   * True while anything could still be writing a song: listening is on, a start is being set up,
   * ffmpeg is running or still stopping, or a stopped recording is being encoded and moved into
   * place. Used to refuse an app update, which would quit the app and cut off a save.
   *
   * Robustness / pitfalls guarded against:
   * - The gap between "listening off" and "save started": stopListening() clears `_active` before
   *   ffmpeg has finished stopping, and the save is counted only once ffmpeg is done. In between,
   *   `_recorder.isRunning` (true until the process exits) and `_stopInFlight` keep this true.
   * - The gap before listening is on: `_beginInFlight` covers a start that is still being set up.
   */
  get isBusy(): boolean {
    return (
      this._active ||
      this._beginInFlight ||
      this._stopInFlight !== null ||
      this._recorder.isRunning ||
      this._savesInFlight > 0
    )
  }

  /** The only copies of songs that are not saved yet, for an app that can't wait for them any longer. */
  get recordingsBeingSaved(): string[] {
    return [...this._beingSaved]
  }

  /**
   * Runs one save and tells the list how it ended.
   *
   * Robustness / pitfalls guarded against:
   * - An app update or a closed window cutting off a save in the background: it is counted while it runs, up
   *   to and including its row, so isBusy sees it.
   * - A song lost because it could not be saved (full disk, output drive gone, file blocked): whatever threw,
   *   its recording is kept, and the row says why and where it is.
   * - A saved song reported as failed because a listener threw: the row is sent after the save is over, and
   *   the error is logged here, not passed on to the callers, which would add an error row.
   */
  private async _finalizeStoppedRecording(args: FinalizeArgs): Promise<void> {
    this._savesInFlight++
    this._beingSaved.add(args.tmpWav)
    try {
      let row: RecordingEntry | null
      try {
        row = await this._finalizeStoppedRecordingCore(args)
      } catch (err) {
        row = await this._unsavedRow(args, err)
      }
      try {
        if (row) this.emit('recordingFinished', row)
      } catch (err) {
        logError(`[Splitter] a listener failed on the row of "${args.track.title}"`, err)
      }
    } finally {
      this._beingSaved.delete(args.tmpWav)
      this._savesInFlight--
    }
  }

  /** Keeps the recording of a song that could not be saved, and gives the row for the list. */
  private async _unsavedRow({ entryId, track, tmpWav, durationSec, recordedAt }: FinalizeArgs, err: unknown): Promise<RecordingEntry> {
    logError(`[Splitter] "${track.title}" could not be saved`, err)
    const keptFile = await this._keepUnsaved(tmpWav, track)
    return {
      id: entryId,
      artist: track.artist,
      title: track.title,
      album: track.album,
      filePath: '',
      albumArtFile: track.albumArtFile,
      albumArtMime: track.albumArtMime,
      durationSec,
      status: 'error',
      error: `Couldn't save this song: ${saveProblem(err)}.${keptFile ? ' Its recording was kept: use the folder button to find it.' : ''}`,
      ...(keptFile ? { keptFile } : {}),
      startedAt: recordedAt
    }
  }

  /** True while a "stop after this song" request is waiting for the song to end. */
  get isStopPending(): boolean {
    return this._active && this._stopAfterTrack
  }

  /**
   * Finish a pending "stop after this song": recording is fully off and the renderer is told.
   * The recorder, if still running, is left to the caller to stop.
   */
  private _endSession(): void {
    log('[Splitter] stop-after-song: session ended')
    this._detach()
    this.emit('sessionEnded')
  }

  updateSettings(settings: Partial<TrackSplitterSettings>): void {
    if (this._settings) {
      this._settings = { ...this._settings, ...settings }
      // Another device or player was chosen: the next song must not come from the old one.
      if (this._active && this._warmRecorder && !this._hears(this._warmRecorder, this._warmTrack())) {
        this._startWarmRecorder()
        if (!this._isPlayingSelectedSource()) this._armWarmIdleTimer()
      }
    }
  }

  private _matchesSelectedSource(track: GsmtcTrack): boolean {
    const filter = this._settings?.sessionFilter?.trim().toLowerCase()
    if (!filter || filter === 'auto') return true
    const source = (track.sourceAppId ?? '').trim().toLowerCase()
    return source.length > 0 && source === filter
  }

  /** What a song of this track's player is recorded from, or null when the player isn't known. */
  private _sourceFor(track: GsmtcTrack | null): string | null {
    if (!this._settings) return null
    const filter = this._settings.sessionFilter?.trim()
    return captureSource(this._settings.deviceId, filter && filter.toLowerCase() !== 'auto' ? filter : track?.sourceAppId)
  }

  /** Whether this recorder hears the player of this track. One that isn't running hears nothing. */
  private _hears(recorder: AudioRecorder | null, track: GsmtcTrack | null): recorder is AudioRecorder {
    return recorder?.isRunning === true && this._sources.get(recorder) === this._sourceFor(track)
  }

  /**
   * Start `recorder` on what `track` is recorded from. Throws when the player isn't known or the process
   * can't be started.
   */
  private _startRecorder(recorder: AudioRecorder, track: GsmtcTrack | null): string {
    const source = this._sourceFor(track)
    if (source === null) throw new Error('the player that is playing is not known')
    const path = recorder.start(source)
    this._sources.set(recorder, source)
    return path
  }

  private _onTrackChanged = (
    _old: GsmtcTrack,
    newTrack: GsmtcTrack,
    info?: TrackChangeInfo
  ): void => {
    if (!this._active) return
    this._forgetNextPlayer()
    const trackChangedAt = Date.now()
    const ranOut = info?.ranOut === true
    // The old song's position under the new title says nothing about the new song: it began just now.
    // Counting back from it would give the old song's last seconds to the new one.
    const startPositionMs = info?.oldPosition ? 0 : newTrack.positionMs
    // With no song before it there is no end to protect, so any position counts as time that has passed.
    const elapsed = !info?.oldPosition && (this._currentTrack === null || positionIsElapsed(newTrack.positionMs))
    // The same song playing again is heard of seconds later. When no warm recorder has its beginning,
    // it stays in the file of the play before, which has all of it. With "stop after this song" waiting
    // nothing of it is kept, so the first play ends here either way.
    const repeated =
      info?.repeatedAt !== undefined &&
      (this._stopAfterTrack || (this._hears(this._warmRecorder, newTrack) && this._warmStartedAt <= info.repeatedAt))
    const switchedAt = info?.repeatedAt ?? songBeganAt(trackChangedAt, newTrack, elapsed, info)
    // The sound changes later than that, and later still when the old song ran out (see cutTiming.ts).
    // Both songs are cut at this one moment, so nothing is lost or doubled between them.
    // A song joined midway after a pause began before that pause, but what was heard until then is the paused song.
    // Not for one that has just begun: its pause can be reported late, and its start would be lost.
    const joinedMidway = this._currentTrack === null && !positionIsElapsed(startPositionMs)
    const pausedAt = joinedMidway ? (this._pausedSong?.at ?? 0) : 0
    const cutAt = Math.max(switchedAt + cutAfterSwitchSec(ranOut, this._settings) * 1000, pausedAt)

    // A prompt, a restart or a wait is open. The same song with late metadata (album, artwork) is
    // not a change; the helper's reading of our own jump to the start is not one either. Anything
    // else — another song, or this one starting over — closes it, and the song is recorded normally.
    if (this._phase.phase !== 'normal' && this._flowTrack) {
      // A song lost before it had a real title (a recorder that died on a placeholder) has nothing to
      // compare by name. Its title can still arrive as a track change: GSMTC does that once its wait
      // for the title has timed out. Same source app plus a position well into the song (`farIn`
      // below) is that song learning its title; a position near the start is a new song.
      const flowUnknown = !TrackSplitter._hasRealTitle(this._flowTrack)
      const sameSong = flowUnknown
        ? TrackSplitter._hasRealTitle(newTrack) && (newTrack.sourceAppId ?? '') === (this._flowTrack.sourceAppId ?? '')
        : !!newTrack.title && this._isSameSong(this._flowTrack, newTrack)
      const farIn = !repeated && (newTrack.positionMs ?? Number.POSITIVE_INFINITY) > TrackSplitter.MID_SONG_THRESHOLD_MS
      const ownJump = this._phase.phase === 'restarting' && !newTrack.title
      if ((sameSong && (farIn || this._phase.phase === 'restarting')) || ownJump) {
        log(`[Splitter] trackChanged: ${this._phase.phase} — same song, keeping it`)
        if (sameSong) this._flowTrack = newTrack
        return
      }
      log(`[Splitter] trackChanged: ${this._phase.phase} closed by a song change`)
      this._resetFlow()
    }
    log(`[Splitter] trackChanged → title="${newTrack.title}" isPlaying=${newTrack.isPlaying} source="${newTrack.sourceAppId}" recorderRunning=${this._recorder.isRunning}`)

    // Sentinel recording is already capturing and the real title just arrived via
    // a second trackChanged (instead of trackMetadataUpdated). Apply in-place to
    // avoid stopping and restarting the recorder — preserving audio from position 0.
    if (this._pendingMetadataUpdate && this._hears(this._recorder, newTrack) && newTrack.title) {
      log(`[Splitter] trackChanged: sentinel in flight — applying metadata in-place for "${newTrack.title}"`)
      if (newTrack.isPlaying) this._clearPauseHold()
      this._onTrackMetadataUpdated(newTrack)
      return
    }

    // The same song is still playing but metadata re-arrived with a minor update
    // (e.g. album field populated late by the source, or a redundant GSMTC event).
    // Treat as an in-place update so the in-progress recording is not restarted.
    if (
      !repeated &&
      this._currentTrack &&
      this._recorder.isRunning &&
      newTrack.title &&
      newTrack.title === this._currentTrack.title &&
      newTrack.artist === this._currentTrack.artist &&
      (newTrack.sourceAppId ?? '') === (this._currentTrack.sourceAppId ?? '')
    ) {
      log(`[Splitter] trackChanged: same song identity — updating metadata in-place for "${newTrack.title}"`)
      if (newTrack.isPlaying) this._clearPauseHold()
      this._currentTrack = newTrack
      this.emit('recordingTrackUpdated', newTrack)
      return
    }

    // The song reported as "already exists" is still the one playing (its album or artwork arrived
    // late, or it was paused and resumed). Nothing is recording and nothing is owed to the list, so
    // leave things as they are: promoting the warm recorder here would capture the whole song again
    // only to report the same duplicate a second time when it ends.
    // A recorder still running with no current song is only the discarded duplicate's stop finishing.
    if (
      this._isSkippedDuplicate(newTrack) &&
      !this._currentTrack &&
      !this._stopAfterTrack &&
      this._isStillDuplicate(newTrack)
    ) {
      log(`[Splitter] trackChanged: "${newTrack.title}" is the duplicate already skipped — ignoring`)
      this._skippedDuplicate = newTrack
      return
    }
    // Any other track change means the skipped song is no longer the one playing.
    this._skippedDuplicate = null
    this._skippedDuplicateAt = 0
    this._lastCut = null

    const heldAt = this._pauseHold?.pausedAt ?? null
    this._clearPauseHold()
    const cut: Cut = { at: cutAt }
    // A song that was paused and is now replaced ended at its pause.
    const outgoingCut: Cut = heldAt !== null && heldAt < cutAt ? { at: heldAt } : cut
    const pausedTitle = this._songBeforePause(newTrack, switchedAt)

    // Snapshot outgoing state before resetting.
    const outgoingRecorder = this._swapRecorder()
    const outgoingTrack = this._currentTrack
    const outgoingStartedAt = this._recordingStartedAt
    const outgoingRecordedAt = this._songRecordedAt
    const outgoingEntryId = this._entryId
    const outgoingTrimSec = this._trimSec
    const outgoingLateMs = this._startedLateMs
    const outgoingMissingStartMs = this._missingStartMs
    const outgoingSongMs = this._songMs
    this._currentTrack = null
    this._recordingStartedAt = 0
    this._trimSec = 0
    this._startedLateMs = 0
    this._missingStartMs = 0
    this._songMs = 0
    this._clearLengthTimer()
    this._pendingMetadataUpdate = false
    // The outgoing recorder is finalized on its own below, so nothing new should wait for a stop
    // that was open on it. That stop clears only its own marker when it ends (see _stopRecording).
    this._stopInFlight = null

    // "Stop after this song" was requested and the song has now changed: save the finished song
    // exactly as a normal track change would (same cut point), but don't start the next one.
    if (this._stopAfterTrack) {
      log('[Splitter] trackChanged: stop-after-song — saving the finished song and stopping')
      this._releasePowerSaveBlocker()
      this._endSession()
      void this._stopAndFinalizeDetached(outgoingRecorder, outgoingTrack, outgoingStartedAt, {
        entryId: outgoingEntryId,
        recordedAt: outgoingRecordedAt,
        dropIfShortOnTrackChange: true,
        fastStop: false,
        trimSec: outgoingTrimSec,
        startedLateMs: outgoingLateMs,
        missingStartMs: outgoingMissingStartMs,
        songMs: outgoingSongMs,
        endedBy: 'next-song',
        stopAt: outgoingCut
      })
      return
    }

    // Promote the warm recorder (already capturing audio) if available,
    // then start a fresh warm recorder for the next transition.
    // One that listens to another player has nothing of this song.
    let warm = this._warmRecorder
    const warmStartedAt = this._warmStartedAt
    this._warmRecorder = null
    const otherPlayer = warm?.isRunning === true && !this._hears(warm, newTrack)
    if (warm && otherPlayer) {
      log('[Splitter] trackChanged: the warm recorder is for another player — not used')
      this._stopWarmRecorder(warm)
      warm = null
    }

    // Start the new recording NOW — before the old ffmpeg process has exited.
    // Each instance writes to a unique temp file so they can overlap safely.
    if (!this._matchesSelectedSource(newTrack)) {
      log('[Splitter] trackChanged: source does not match filter — not starting new recording')
      warm && this._stopWarmRecorder(warm)
    } else if (!newTrack.title && newTrack.isPlaying) {
      log('[Splitter] sentinel — starting immediate capture (no title yet)')
      if (warm?.isRunning) {
        this._recorder = warm
        this._wireRecorderToSplitter(this._recorder)
        this._beginRecordingAt(warmStartedAt)
        this._trimSec = Math.max(0, (cutAt - warmStartedAt) / 1000)
        this._noteMissingStart(startPositionMs, Date.now() - Math.max(warmStartedAt, pausedAt))
        this._pendingMetadataUpdate = true
        this._currentTrack = newTrack
        log(`[Splitter] warm recorder promoted as sentinel (pre-roll=${(this._trimSec * 1000).toFixed(0)}ms, position=${newTrack.positionMs ?? 0}ms, ranOut=${ranOut})`)
        this._acquirePowerSaveBlocker()
        this._startWarmRecorder()
      } else {
        this._startRecordingImmediate(newTrack, cutAt)
      }
    } else if (newTrack.isPlaying && newTrack.title) {
      if (warm?.isRunning) {
        const trimSec = Math.max(0, (cutAt - warmStartedAt) / 1000)
        log(`[Splitter] warm recorder promoted for "${newTrack.title}" (pre-roll=${(trimSec * 1000).toFixed(0)}ms, position=${newTrack.positionMs ?? 0}ms, ranOut=${ranOut})`)
        this._recorder = warm
        this._wireRecorderToSplitter(this._recorder)
        this._beginRecordingAt(warmStartedAt)
        this._trimSec = trimSec
        this._noteMissingStart(startPositionMs, Date.now() - Math.max(warmStartedAt, pausedAt))
        this._currentTrack = newTrack
        this.emit('recordingStarted', newTrack)
        this._scheduleSongLengthRead()
        this._acquirePowerSaveBlocker()
        this._startWarmRecorder()
      } else {
        log(`[Splitter] starting recording for "${newTrack.title}" (no warm recorder)`)
        // Capture begins now, so whatever the player reports as already played is not on the file.
        this._startRecording(newTrack, { startPositionMs, cutAt })
      }
    } else {
      log(`[Splitter] not starting: isPlaying=${newTrack.isPlaying} title="${newTrack.title}"`)
      if (outgoingTrack) this._pausedSong = { track: outgoingTrack, at: heldAt ?? trackChangedAt }
      if (warm?.isRunning) {
        // A song that is loaded paused usually starts in a moment, and then this has its beginning.
        this._warmRecorder = warm
        this._armWarmIdleTimer()
      } else if (warm) {
        this._stopWarmRecorder(warm)
      } else if (otherPlayer) {
        // The song is loaded in another player than the last one. Be ready for it to start.
        this._startWarmRecorder()
        this._armWarmIdleTimer()
      }
    }

    const outgoingTitle = outgoingTrack?.title ?? pausedTitle
    const announced =
      warm && this._recorder === warm && outgoingTitle !== null
        ? this._announceSwitch(warm, warmStartedAt, switchedAt, ranOut, outgoingTitle)
        : null
    this._lastCut = { cut, madeAt: trackChangedAt, track: newTrack, recorder: this._recorder, announced }

    // Stop and finalize the outgoing recorder in the background.
    // Use graceful stop (not fast) so ffmpeg has time to flush its DirectShow capture
    // buffer before closing the file — prevents the tail of the song being cut off.
    // Since the new recording is already running via the warm recorder, both
    // ffmpeg processes can safely overlap on the same DirectShow device simultaneously.
    // It keeps capturing until the cut, which can be more than a second from now.
    void this._stopAndFinalizeDetached(outgoingRecorder, outgoingTrack, outgoingStartedAt, {
      entryId: outgoingEntryId,
      recordedAt: outgoingRecordedAt,
      dropIfShortOnTrackChange: true,
      fastStop: false,
      trimSec: outgoingTrimSec,
      startedLateMs: outgoingLateMs,
      missingStartMs: outgoingMissingStartMs,
      songMs: outgoingSongMs,
      endedBy: 'next-song',
      stopAt: outgoingCut
    })
  }

  /**
   * The song that just began was reported at a wrong position first: with the new title came the old
   * song's position, or one that ran on during a pause. The recording goes on; the cut and what is
   * missing of the song's start are worked out again from the right position.
   *
   * Robustness / pitfalls guarded against:
   * - A file of a few milliseconds: this used to be taken for another song change, which saved the
   *   piece between the two reports as a song of its own.
   * - A gap or an overlap between the two songs: both use the same Cut, and the old song's recorder
   *   is still running up to it (see _stopAndFinalizeDetached). When that one has already stopped,
   *   the old song keeps its end and only the new one moves.
   * - Cutting into a song that has been playing for a while: the cut moves only for the recording that
   *   the newest change began, and only right after it or back to where that change was. Anything else
   *   just updates the missing start.
   * - A correction for a song that isn't recorded (a duplicate, another app, a prompt that is open):
   *   nothing is started here.
   */
  private _onStartCorrected = (track: GsmtcTrack, info: TrackChangeInfo | null): void => {
    if (!this._active || this._phase.phase !== 'normal') return
    const now = Date.now()
    const last = this._lastCut
    const sinceChange = last ? now - last.madeAt : -1
    // It can come late, but then only a song that began with its change, and not too long ago to count
    // back from, has its start moved.
    const beganWithChange =
      positionIsElapsed(track.positionMs) && Math.abs(sinceChange - (track.positionMs ?? 0)) <= MAX_JUMP_CORRECTION_MS
    const isLastChange =
      last !== null &&
      this._isSameSong(last.track, track) &&
      sinceChange >= 0 &&
      (sinceChange <= MAX_JUMP_CORRECTION_MS || beganWithChange)
    const recordingIt = this._recorder.isRunning && this._currentTrack !== null && this._isSameSong(this._currentTrack, track)

    if (info && isLastChange) {
      const switchedAt = songBeganAt(now, track, positionIsElapsed(track.positionMs), info)
      last.cut.at = switchedAt + cutAfterSwitchSec(info.ranOut, this._settings) * 1000
      if (last.announced) {
        last.announced.switchedAt = switchedAt
        last.announced.ranOut = info.ranOut
      }
      if (recordingIt && this._recorder === last.recorder) {
        this._trimSec = Math.max(0, (last.cut.at - this._recordingStartedAt) / 1000)
      }
    }
    if (!recordingIt) return
    this._noteMissingStart(track.positionMs, now - this._recordingStartedAt)
    log(`[Splitter] startCorrected: "${track.title}" is at ${track.positionMs ?? 0}ms (cut in after ${(this._trimSec * 1000).toFixed(0)}ms)`)
  }

  /** Tell listeners about a song change whose sound is in `recorder`'s file (see CutClips). */
  private _announceSwitch(recorder: AudioRecorder, launchedAt: number, switchedAt: number, ranOut: boolean, fromTitle: string): SongSwitch | null {
    const wavPath = recorder.filePath
    if (!wavPath) return null
    const change: SongSwitch = {
      wavPath,
      launchedAt,
      switchedAt,
      ranOut,
      fromTitle,
      currentTitle: () => (this._recorder === recorder && recorder.isRunning ? (this._currentTrack?.title ?? null) : null)
    }
    this.emit('songSwitched', change)
    return change
  }

  private _onArtworkUpdated = (track: GsmtcTrack): void => {
    if (!this._active || !this._currentTrack) return
    const cur = this._currentTrack
    if (
      cur.artist === track.artist &&
      cur.title === track.title &&
      (cur.sourceAppId ?? '') === (track.sourceAppId ?? '')
    ) {
      this._currentTrack = { ...cur, albumArtFile: track.albumArtFile, albumArtMime: track.albumArtMime }
      this.emit('recordingTrackUpdated', this._currentTrack)
    }
  }

  /**
   * The recorder capturing the current song went away on its own (ffmpeg crashed, was killed, or
   * could not start). Drops the song's state, tells the user, and keeps listening so the next
   * song can still be recorded.
   *
   * Robustness / pitfalls guarded against:
   * - A stop we asked for also ends with 'stopped': ignored while a stop is in flight, once the
   *   song's state has been taken by it (`_currentTrack` null), and for any recorder that is no
   *   longer the active one (an outgoing recorder being finalized, a warm recorder).
   * - Both 'error' and 'stopped' can arrive for one crash: the first clears `_currentTrack`, so
   *   the second finds nothing to do and the user gets one error row, not two.
   * - Silent loss: before this, a crash was only logged, so the window kept showing a recording
   *   that was producing nothing. An error row now says the song was lost and why.
   * - Leftovers: the half-written temp WAV is deleted, the power-save blocker is released, and
   *   the song's start time and trim offset are reset so the next song starts clean.
   * - A pending "stop after this song" has no song left to wait for, so it ends here — before the
   *   error row is emitted, so a listener that throws on the row (say the window is already
   *   closed) can't leave the session stuck waiting.
   * - An 'error' while ffmpeg is still alive (it could not be signalled, say) is not the end of
   *   the recording: it is ignored, and the 'stopped' that follows when the process really exits
   *   carries the temp file's path to delete. Handling the error first would clear the song and
   *   leave that file behind.
   * - The window still showing a recording: the session goes into the 'waiting' phase with a note
   *   that says the recorder stopped, so the window shows "Waiting for next song" instead of a running
   *   counter. Recording starts again at the next song change (and only then, see below).
   * - The rest of the lost song being recorded as a partial file: while waiting, a late title or
   *   album for the song (_onTrackMetadataUpdated), and a pause followed by a resume
   *   (_startRecording), are both refused. Only a song change ends the wait. A title that arrives
   *   as a track change (GSMTC does that after its wait for the title times out) is taken as the
   *   same song when it is from the same app and further in than MID_SONG_THRESHOLD_MS. Within that
   *   window it is told apart from a new song by nothing but its position, so it is recorded from
   *   where it is, which is the same tolerance the rest of the app uses for a song joined a few
   *   seconds in.
   * - A crash while a "stop after this song" is pending ends the session instead: there is no song
   *   left to wait for, and nothing is armed.
   */
  private _onActiveRecorderDied(r: AudioRecorder, reason?: string, tmpWav?: string): void {
    if (!this._active || r !== this._recorder || this._stopInFlight) return
    const track = this._currentTrack
    if (!track) return
    if (reason !== undefined && r.isRunning) return
    logError(`[Splitter] recorder stopped unexpectedly while recording "${track.title}"${reason ? `: ${reason}` : ''}`)
    const recordedAt = this._songRecordedAt
    const entryId = this._entryId
    this._clearSongState()
    if (tmpWav) {
      try { unlinkSync(tmpWav) } catch { /* ignore */ }
    }
    try {
      if (this._stopAfterTrack) this._endSession()
      else this._waitForNextSong(track, r.problem ? `This song was not saved. ${r.problem}` : RECORDER_STOPPED_NOTE)
    } finally {
      this._emitCrashRow(track, entryId, recordedAt, r.problem ?? RECORDER_STOPPED_ROW)
    }
  }

  /** A real song title: not empty, and not the app's own name standing in until the title arrives. */
  private static _hasRealTitle(track: GsmtcTrack): boolean {
    return !!track.title && track.title !== track.sourceAppId
  }

  /**
   * Forget the song that was being recorded: its timing, its length timer and the power-save blocker.
   * Used when the recorder dies (`_onActiveRecorderDied`) and when it cannot be started
   * (`_abandonFailedStart`), where no save follows.
   *
   * Robustness / pitfalls guarded against:
   * - The PC kept awake for a song nobody records: the power-save blocker is released on both of those
   *   paths. `_releasePowerSaveBlocker` does nothing when none is held, so a second call is harmless.
   * - A length read that fires into the next song: the timer scheduled for the lost song is cleared,
   *   so it cannot set `_songMs` for the song that follows.
   * - Figures of one song leaking into the next: the song, its start time, the trim, the "started late"
   *   and "missing start" counts and the pending-metadata flag are reset together, so no path can clear
   *   some and forget others.
   * - Called from event handlers: it only assigns, clears a timer and releases the blocker, so it does
   *   not throw of its own accord.
   */
  private _clearSongState(): void {
    this._currentTrack = null
    this._recordingStartedAt = 0
    this._trimSec = 0
    this._startedLateMs = 0
    this._missingStartMs = 0
    this._songMs = 0
    this._clearLengthTimer()
    this._pendingMetadataUpdate = false
    this._releasePowerSaveBlocker()
  }

  /**
   * The recorder could not be started for this song (spawn threw). Same outcome as a crash: the song
   * is reported as not saved and the session waits for the next song. Called from event handlers, so
   * it must not throw.
   *
   * Robustness / pitfalls guarded against:
   * - State left for a song that is not recorded: everything _startRecording() set before the start
   *   is put back by _clearSongState(), power-save blocker included.
   * - A retry on every event for the same song (a resume, a late title): the wait refuses that song,
   *   so a recorder that cannot start gives one row per song, not one per event.
   * - A listener that throws on the row: the wait has already begun, so the session is consistent.
   */
  private _abandonFailedStart(track: GsmtcTrack, err: unknown): void {
    logError(`[Splitter] the recorder could not start for "${track.title}": ${describeError(err)}`)
    const recordedAt = this._songRecordedAt || Date.now()
    const entryId = this._entryId
    this._clearSongState()
    try {
      this._waitForNextSong(track, RECORDER_WONT_START_NOTE)
    } finally {
      this._emitCrashRow(track, entryId, recordedAt, RECORDER_WONT_START_ROW)
    }
  }

  /** The error row for a song that was lost: the recorder died, or could not start. */
  private _emitCrashRow(track: GsmtcTrack, entryId: string, recordedAt: number, message: string): void {
    this.emit('recordingFinished', {
      id: entryId,
      artist: track.artist,
      // A placeholder (no title yet, or the app's own name standing in) is not a song name.
      title: TrackSplitter._hasRealTitle(track) ? track.title : 'Current song',
      album: track.album,
      filePath: '',
      albumArtFile: track.albumArtFile,
      albumArtMime: track.albumArtMime,
      durationSec: 0,
      status: 'error',
      error: message,
      startedAt: recordedAt
    } satisfies RecordingEntry)
  }

  /**
   * Robustness / pitfalls guarded against:
   * - A graceful `_recorder.stop()` keeps `isRunning` true until ffmpeg's
   *   process actually exits (up to ~500ms after `stop()` is called — see
   *   AudioRecorder.stop). A resume that lands in that window must not be
   *   dropped just because `isRunning` is still (briefly) true: we wait for
   *   the in-flight stop to fully settle, then re-read live GSMTC/active
   *   state (not the possibly-stale `isPlaying`/track captured before the
   *   wait) before deciding whether to start.
   * - A pending "stop after this song" must always end here, never be left armed: every path
   *   that stops the recording because playback stopped or moved to a source we don't record
   *   (the filter-mismatch branch included) ends the session too, so the window never keeps
   *   showing "Stops after song" with nothing recording and a later play can't restart it.
   * - Pause followed quickly by resume while that stop is settling: after the wait the session
   *   may already be over (`_active` false) or still pending. In both cases the resume must not
   *   start a recorder or a warm recorder — it would capture audio after the window went idle.
   * - A player that reports a song as paused while it loads it: stopping for that lost the beginning
   *   of the song, because a new recorder needs a moment. See _holdPause.
   */
  private _onPlayStateChanged = async (isPlaying: boolean): Promise<void> => {
    if (!this._active) return
    this._forgetNextPlayer()
    log(`[Splitter] playStateChanged → ${isPlaying} recorderRunning=${this._recorder.isRunning}`)

    // A prompt or restart is open and nothing is being recorded. A restart checks the player itself
    // (a player can report "paused" for a moment while it jumps); a prompt that is open when the
    // music pauses has nothing left to ask about, so the session ends like a stop-after-song one.
    if (this._phase.phase === 'restarting') return
    if (this._phase.phase === 'choosing') {
      if (!isPlaying) {
        log('[Splitter] playStateChanged: paused while the prompt was open — ending the session')
        this._endSession()
      }
      return
    }

    const t = this._gsmtc.currentTrack
    const sourceMatches = this._matchesSelectedSource(t)
    if (!isPlaying && this._holdPause()) return
    const held = this._pauseHold !== null
    this._clearPauseHold()
    if (!sourceMatches || !isPlaying) {
      if (!sourceMatches) log('[Splitter] playStateChanged: source does not match filter — stopping')
      await this._stopForPause()
      return
    }
    if (held && this._recorder.isRunning && this._currentTrack) {
      log(`[Splitter] playStateChanged: "${this._currentTrack.title}" was only loading — recording on`)
      this._noteMissingStart(this._gsmtc.estimatePositionMs() ?? t.positionMs, Date.now() - this._recordingStartedAt)
      return
    }

    while (this._stopInFlight) {
      await this._stopInFlight
    }
    // The session ended while we waited (a stop, or the end of "stop after this song").
    if (!this._active) return
    // Still waiting for the song to end but nothing is being recorded any more: playback resumed
    // after the recording was already stopped, so the wait is over. Don't start a new recording.
    if (this._stopAfterTrack && !this._recorder.isRunning) {
      this._endSession()
      return
    }
    const live = this._gsmtc.currentTrack
    if (this._active && live.isPlaying && this._matchesSelectedSource(live) && live.title && !this._recorder.isRunning) {
      log(`[Splitter] playStateChanged: resuming recording for "${live.title}"`)
      // Recording picks up from now, which can be well into the song (a pause, or music started
      // part-way): say how much of the start this file is missing, so it is not judged as a whole song.
      const startPositionMs = this._gsmtc.estimatePositionMs() ?? live.positionMs ?? 0
      // A song that is only now beginning: the warm recorder has its first moments, a new one hasn't.
      const songStartedAt = startPositionMs <= LOADING_PAUSE_MS ? Date.now() - startPositionMs : undefined
      this._startRecording(live, { startPositionMs, ...(this._hears(this._warmRecorder, live) ? { songStartedAt } : {}) })
    } else {
      log(`[Splitter] playStateChanged: not starting — title="${live.title}" isPlaying=${live.isPlaying} recorderRunning=${this._recorder.isRunning}`)
    }
    // Ensure a warm recorder is primed after playback resumes.
    this._startWarmRecorder()
  }

  /** Playback stopped: stop recording, at `stopAt` when that was a moment ago. */
  private async _stopForPause(stopAt?: number): Promise<void> {
    // Nothing to record from: the warm recorder goes after the grace period, not at once.
    this._armWarmIdleTimer()
    if (this._currentTrack) this._pausedSong = { track: this._currentTrack, at: stopAt ?? Date.now() }
    void this._lookForNextPlayer()
    await this._stopRecording({ dropTinyPiece: true, stopAt })
    // The music stopped (for example the last song of a queue ended) while "stop after this
    // song" was waiting: the song is saved by the stop above, so there is nothing left to wait for.
    if (this._active && this._stopAfterTrack) this._endSession()
  }

  /**
   * A pause right after a song change can be the player loading the song. Record on for up to
   * LOADING_PAUSE_MS and see. Returns false when this pause is an ordinary one.
   *
   * Robustness / pitfalls guarded against:
   * - A real pause: when the time is up the recording is stopped as of the pause, so nothing after it
   *   is saved. The live state is read then, not remembered.
   * - Another song, a stop or the end of the session meanwhile: each clears the hold, and a song
   *   change ends the held song at its pause.
   * - A pause at any other time: only the recording that the newest change began, and only right after
   *   that change, so every other pause still stops at once.
   * - Pauses in a row: the first one counts, and the time is not extended.
   */
  private _holdPause(): boolean {
    if (this._pauseHold) return true
    const last = this._lastCut
    const pausedAt = Date.now()
    const age = last ? pausedAt - last.madeAt : -1
    if (!last || last.recorder !== this._recorder || !this._recorder.isRunning || age < 0 || age > LOADING_PAUSE_MS) return false
    const timer = setTimeout(() => {
      this._pauseHold = null
      if (!this._active || this._isPlayingSelectedSource()) return
      log('[Splitter] the pause right after the song change was a real one — stopping')
      void this._stopForPause(pausedAt)
    }, LOADING_PAUSE_MS)
    this._pauseHold = { pausedAt, timer }
    return true
  }

  private _clearPauseHold(): void {
    if (this._pauseHold) clearTimeout(this._pauseHold.timer)
    this._pauseHold = null
  }

  /**
   * Same song: same app, artist and title. Artwork can arrive late, and so can the album, so an
   * album that is missing on either side doesn't count. Two different albums do: the same title and
   * artist on another release is another recording.
   */
  private _isSameSong(a: GsmtcTrack, b: GsmtcTrack): boolean {
    return (
      !!a.title &&
      a.title === b.title &&
      a.artist === b.artist &&
      (a.sourceAppId ?? '') === (b.sourceAppId ?? '') &&
      (!a.album || !b.album || a.album === b.album)
    )
  }

  /** Remember `track` as the song just reported as "already exists", looked up at `recordedAt`. */
  private _rememberSkipped(track: GsmtcTrack, recordedAt: number): void {
    this._skippedDuplicate = track
    this._skippedDuplicateAt = recordedAt
  }

  /**
   * True when `track` is the song last reported as "already exists".
   *
   * Robustness / pitfalls guarded against:
   * - A second "already exists" row for one song (late album, artwork, pause then resume): the
   *   repeat is matched against the remembered song and dropped.
   * - A different song: any track change to another song clears the memory, so a song that comes
   *   round again later is reported afresh. A pause followed by play is NOT a new song, so the
   *   memory survives it; listening being stopped or restarted clears it.
   */
  private _isSkippedDuplicate(track: GsmtcTrack): boolean {
    return this._skippedDuplicate !== null && this._isSameSong(this._skippedDuplicate, track)
  }

  /**
   * Whether the file for `track` still exists, as it would be looked up right now. A song's album
   * can arrive late and, with an {album} folder template, point at a different folder: matching by
   * name alone would then swallow a song that is not a duplicate. A file deleted while the song
   * plays also makes it recordable again.
   *
   * Robustness / pitfalls guarded against:
   * - Asking when there is no answer to get: only 'skip' can answer "duplicate", so for any other
   *   action this returns false without touching disk. The action can change while a song plays
   *   (settings can be updated while listening).
   * - An output folder that cannot be reached (drive unplugged, no permission): resolveOutputPath()
   *   creates the folder first and throws. That must not escape the track-changed handler, so
   *   "cannot check" counts as "not a duplicate" and the normal path decides, reporting any real
   *   failure through its usual error row.
   * - Remaining side effect: with 'skip', resolveOutputPath() still creates the output folder
   *   itself (never a subfolder), which the recording would do anyway.
   * - A date folder after midnight: the file was found in the folder of the day the song was
   *   skipped. The lookup uses that moment (`_skippedDuplicateAt`), not the clock now, so a song
   *   playing across midnight isn't taken for a new one.
   */
  private _isStillDuplicate(track: GsmtcTrack): boolean {
    const settings = this._settings
    if (!settings || settings.duplicateAction !== 'skip') return false
    try {
      return (
        resolveOutputPath({
          outputDir: settings.outputDir,
          artist: track.artist,
          title: track.title,
          album: track.album,
          recordedAt: this._skippedDuplicateAt || Date.now(),
          folderTemplate: settings.folderTemplate,
          format: settings.format,
          duplicateAction: settings.duplicateAction,
          reservedPaths: this._songFiles
        }) === null
      )
    } catch (err) {
      log(`[Splitter] _isStillDuplicate: could not check "${track.title}": ${describeError(err)} — treating it as not a duplicate`)
      return false
    }
  }

  /**
   * Begin saving `track`. With `songStartedAt` (when 0:00 of the song was heard, epoch ms) the warm
   * recorder is used if it is running, trimmed to start there; whatever of the song's start is then
   * still missing is recorded on the file and the row ("Started late") when it is over
   * MID_SONG_THRESHOLD_MS.
   *
   * Robustness / pitfalls guarded against:
   * - A second recorder over a running one: returns at once while `_recorder.isRunning`.
   * - Recording the song we chose to skip: while the phase is 'waiting', the same song (even with
   *   a late-arriving album) is refused, so waiting cannot turn into a mid-song recording. A song
   *   lost before its title arrived has none to compare: while waiting on such a song every call
   *   here is for that same song (a new song ends the wait first, in _onTrackChanged), so it is refused.
   * - A recorder that cannot be started (spawn throws): the song's state, the power-save blocker and
   *   the start time are put back, the song is reported as not saved and the wait for the next song
   *   begins, so the event handler that called this never throws and no state is left for a song
   *   that is not being recorded.
   * - An unreachable output folder: the path check is inside try/catch and reported as a failed
   *   row instead of throwing into the track-changed handler.
   * - Overwriting or doubling a file: resolveOutputPath() applies the duplicate rule and the
   *   reserved paths before anything starts; a duplicate becomes one "skipped" row, not two.
   * - The old song in a recorder started just now: with `cutAt` still ahead, what is captured until
   *   then is the end of the previous song, so it is trimmed off.
   * - Trim past the start of the warm recording: the trim is clamped at 0, and a start time
   *   before the warm recorder began is treated as "the audio is missing", which is what the late
   *   mark then reports.
   * - A false "started late": the mark needs a missing part over the threshold, measured from the
   *   audio that was really captured, not from the position that was reported.
   * - A start that is missing and not known to be: `startPositionMs` is the position the song was at
   *   when capture begins from now (a resume after a pause, a start a few seconds in). It is kept as
   *   the missing start, so the end-of-song check does not blame the end for it.
   * - A stale or leftover length from the previous recording: reset here, and read afresh a few
   *   seconds in (see _scheduleSongLengthRead).
   */
  private _startRecording(track: GsmtcTrack, opts?: { songStartedAt?: number; startPositionMs?: number; cutAt?: number }): void {
    if (!this._settings) return
    if (this._recorder.isRunning) {
      log(`[Splitter] _startRecording: SKIPPED — recorder already running (title="${track.title}")`)
      return
    }
    // Waiting for the next song: this song resuming (or learning its album) must not be recorded
    // from the middle.
    if (
      this._phase.phase === 'waiting' &&
      this._flowTrack &&
      (!TrackSplitter._hasRealTitle(this._flowTrack) || this._isSameSong(this._flowTrack, track))
    ) {
      log(`[Splitter] _startRecording: SKIPPED — waiting for the next song (title="${track.title}")`)
      return
    }
    // A different song than the one being let go, reached before its track change was seen (a resume
    // reported first): the wait is over, and the window must not keep showing it over a recording.
    if (this._phase.phase === 'waiting') this._resetFlow()
    this._pendingMetadataUpdate = false

    // Check for duplicate BEFORE starting. The folder cannot always be reached (drive unplugged, no
    // permission): that is reported as a failed song here instead of escaping into the caller, which
    // is the track-changed handler and would drop the event with nothing shown to the user.
    const recordedAt = Date.now()
    let outputPath: string | null
    try {
      // Only a look: the recording may still turn out partial or too short. The save asks again.
      outputPath = resolveOutputPath({
        outputDir: this._settings.outputDir,
        artist: track.artist,
        title: track.title,
        album: track.album,
        recordedAt,
        folderTemplate: this._settings.folderTemplate,
        format: this._settings.format,
        duplicateAction: this._settings.duplicateAction,
        reservedPaths: this._songFiles
      })
    } catch (err) {
      const reason = describeError(err)
      log(`[Splitter] _startRecording: could not check the output folder for "${track.title}": ${reason}`)
      this.emit('recordingFinished', {
        id: nextEntryId(),
        artist: track.artist,
        title: track.title || 'Current song',
        album: track.album,
        filePath: '',
        albumArtFile: track.albumArtFile,
        albumArtMime: track.albumArtMime,
        durationSec: 0,
        status: 'error',
        error: `Couldn't use the output folder: ${reason}`,
        startedAt: recordedAt
      } satisfies RecordingEntry)
      return
    }

    if (outputPath === null) {
      if (this._isSkippedDuplicate(track)) {
        log(`[Splitter] _startRecording: duplicate "${track.title}" already reported — no second row`)
        // Same song as before: keep the moment it was first looked up, so its folder stays the same.
        this._skippedDuplicate = track
        return
      }
      log(`[Splitter] _startRecording: SKIPPED duplicate — "${track.title}"`)
      this._rememberSkipped(track, recordedAt)
      this.emit('recordingFinished', {
        id: nextEntryId(),
        artist: track.artist,
        title: track.title,
        album: track.album,
        filePath: '',
        albumArtFile: track.albumArtFile,
        albumArtMime: track.albumArtMime,
        durationSec: 0,
        status: 'skipped',
        error: TrackSplitter.DUPLICATE_SKIP_REASON,
        startedAt: Date.now()
      } satisfies RecordingEntry)
      return
    }

    log(`[Splitter] _startRecording: START "${track.title}" by "${track.artist}"`)
    this._currentTrack = track
    this._acquirePowerSaveBlocker()
    const warm = opts?.songStartedAt !== undefined && this._hears(this._warmRecorder, track) ? this._warmRecorder : null
    let capturedFromAt: number
    if (warm) {
      // Promote the recorder that has been capturing since before this song was decided on: keep
      // the audio from the song's start (when that is inside the file) and drop what came before.
      const warmStartedAt = this._warmStartedAt
      const songStartedAt = opts?.songStartedAt ?? warmStartedAt
      const pausedTitle = this._songBeforePause(track, songStartedAt)
      this._warmRecorder = null
      const trimSec = Math.max(0, (songStartedAt - warmStartedAt) / 1000 + cutAfterSwitchSec(false, this._settings))
      this._recorder = warm
      this._wireRecorderToSplitter(this._recorder)
      this._beginRecordingAt(warmStartedAt)
      this._trimSec = trimSec
      // What is missing depends on when capture began, not on the trim: the trim only waits for the
      // sound to follow the player.
      capturedFromAt = warmStartedAt
      log(`[Splitter] _startRecording: warm recorder promoted (pre-roll trimmed=${(trimSec * 1000).toFixed(0)}ms)`)
      this._startWarmRecorder()
      // Not "ran out", even when it did: the cut above is the one for a change by hand, so that is the
      // one this sound helps to set.
      if (pausedTitle !== null) this._announceSwitch(warm, warmStartedAt, songStartedAt, false, pausedTitle)
    } else {
      this._beginRecordingAt(Date.now())
      capturedFromAt = this._recordingStartedAt
      try {
        this._startRecorder(this._recorder, track)
      } catch (err) {
        this._abandonFailedStart(track, err)
        return
      }
      if (opts?.cutAt !== undefined) this._trimSec = Math.max(0, (opts.cutAt - this._recordingStartedAt) / 1000)
      // This song had no warm recorder to promote (it was stopped while nothing played). Have one
      // ready for the next song change. Started after the song's own recorder, and a no-op when one
      // is already running.
      this._abandonWarmRotation()
      this._startWarmRecorder()
    }
    // The start that is missing: measured from the song's start when that is known, else the
    // position the song was at when capture began (a resume after a pause starts well into the song).
    const startPositionMs = opts?.startPositionMs
    const missingMs =
      opts?.songStartedAt !== undefined
        ? Math.max(0, capturedFromAt - opts.songStartedAt)
        : typeof startPositionMs === 'number' && Number.isFinite(startPositionMs)
          ? Math.max(0, startPositionMs)
          : 0
    this._missingStartMs = missingMs
    this._songMs = 0
    this._startedLateMs = missingMs > TrackSplitter.MID_SONG_THRESHOLD_MS ? missingMs : 0
    if (this._startedLateMs > 0) log(`[Splitter] _startRecording: the first ${Math.round(missingMs / 1000)}s of the song are missing`)
    this.emit('recordingStarted', track)
    this._scheduleSongLengthRead()
  }

  private _clearLengthTimer(): void {
    if (this._lengthTimer !== null) {
      clearTimeout(this._lengthTimer)
      this._lengthTimer = null
    }
  }

  /**
   * Read the song's length a few seconds into the recording, so the end can be checked against it.
   *
   * Robustness / pitfalls guarded against (read-only towards the player; it only sets `_songMs`):
   * - A stale length: right after a song change the player can still report the previous song's
   *   timeline, so the change's own reading is never used. This asks again after
   *   SONG_LENGTH_READ_DELAY_MS, and only accepts the answer when it is about the same song.
   * - Applying to the wrong recording: the answer is dropped if recording has ended, been replaced,
   *   or the splitter stopped listening while the helper was answering.
   * - A helper that is down, slow or silent: snapshot() is bounded and never rejects; with no answer
   *   the length stays unknown and the row says "not checked" instead of guessing.
   * - Timers piling up or outliving the recording: at most one is pending, and every path that ends
   *   or replaces a recording clears it.
   */
  private _scheduleSongLengthRead(): void {
    this._clearLengthTimer()
    const startedAt = this._recordingStartedAt
    this._lengthTimer = setTimeout(() => {
      this._lengthTimer = null
      void this._readSongLength(startedAt)
    }, TrackSplitter.SONG_LENGTH_READ_DELAY_MS)
  }

  private async _readSongLength(startedAt: number): Promise<void> {
    if (!this._active || !this._currentTrack || this._recordingStartedAt !== startedAt) return
    let snap: GsmtcTrack | null = null
    try {
      snap = await this._gsmtc.snapshot(1_000)
    } catch {
      return
    }
    const current = this._currentTrack
    if (!snap || !this._active || !current || this._recordingStartedAt !== startedAt) return
    if (!this._isSameSong(current, snap)) return
    if (!this._positionIsPlausible(snap.positionMs, startedAt)) {
      log(`[Splitter] song length not used: the player's position (${snap.positionMs}ms) is further in than this recording can account for`)
      return
    }
    const ms = snap.durationMs
    if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) this._songMs = ms
  }

  /**
   * Can the song really be at `positionMs` yet, given what this recording has captured? A position
   * further in than the missing start plus the audio captured since the song began means the player's
   * timeline belongs to something else (a stale timeline from before the song changed, or a jump
   * inside the song), so its length can't be trusted either. Only a too-high position is rejected:
   * a player that reports 0 or a low position says nothing wrong about the length.
   */
  private _positionIsPlausible(positionMs: number | undefined, startedAt: number): boolean {
    if (typeof positionMs !== 'number' || !Number.isFinite(positionMs) || positionMs < 0) return true
    const capturedMs = Math.max(0, Date.now() - startedAt - this._trimSec * 1000)
    return positionMs <= this._missingStartMs + capturedMs + TrackSplitter.POSITION_SLACK_MS
  }

  /**
   * Start capturing before metadata (title/artist) is available, unlike
   * _startRecording() which checks resolveOutputPath() first.
   *
   * Robustness / pitfalls guarded against:
   * - Can't duplicate-check before starting here: resolveOutputPath() needs
   *   artist+title to build the candidate filename, and this path exists
   *   precisely because GSMTC reported isPlaying before it had a title —
   *   waiting for it would mean losing the start of the track. The check
   *   instead runs in _onTrackMetadataUpdated() once the title lands.
   * - Wasted capture on a since-detected duplicate: bounded to the raw WAV
   *   bytes written before that check fires (typically well under a second at
   *   this app's GSMTC poll rate). _onTrackMetadataUpdated()'s duplicate path
   *   stops the recorder without promoting _currentTrack past this placeholder,
   *   so _finalizeStoppedRecording()'s "no real title" branch unlinks the temp
   *   WAV directly — no lossy encode call, no file left behind.
   */
  private _startRecordingImmediate(placeholder: GsmtcTrack, cutAt: number): void {
    if (!this._settings) return
    if (this._recorder.isRunning) {
      log(`[Splitter] _startRecordingImmediate: SKIPPED — recorder already running`)
      return
    }
    // _onTrackMetadataUpdated will update _currentTrack and announce the recording.
    log('[Splitter] _startRecordingImmediate: START (awaiting metadata)')
    this._pendingMetadataUpdate = true
    this._currentTrack = placeholder
    this._beginRecordingAt(Date.now())
    this._noteMissingStart(placeholder.positionMs)
    this._acquirePowerSaveBlocker()
    try {
      this._startRecorder(this._recorder, placeholder)
    } catch (err) {
      this._abandonFailedStart(placeholder, err)
      return
    }
    this._trimSec = Math.max(0, (cutAt - this._recordingStartedAt) / 1000)
    // No warm recorder was promoted for this song: have one ready for the next song change (a no-op
    // when one is running), started after the song's own recorder.
    this._abandonWarmRotation()
    this._startWarmRecorder()
  }

  /**
   * Record how much of the song's start a recording cannot have, for a recording that begins at a
   * song change: the player said the song was `positionMs` in, and capture has been running for
   * `capturedForMs` of that. Counted whatever its size, so the end-of-song check does not blame the
   * end for it; marked "started late" only past MID_SONG_THRESHOLD_MS, as everywhere else.
   *
   * Robustness / pitfalls guarded against:
   * - A position that is missing, negative or NaN: counts as 0, so a bad reading can never invent a
   *   missing start (and so a false "started late").
   * - Capture that already covers the reported position (a warm recorder running long enough): the
   *   result is 0, not a negative number.
   */
  private _noteMissingStart(positionMs: number | undefined, capturedForMs = 0): void {
    const pos = typeof positionMs === 'number' && Number.isFinite(positionMs) ? Math.max(0, positionMs) : 0
    const missingMs = Math.max(0, pos - Math.max(0, capturedForMs))
    this._missingStartMs = missingMs
    this._startedLateMs = missingMs > TrackSplitter.MID_SONG_THRESHOLD_MS ? missingMs : 0
  }

  private _onTrackMetadataUpdated = (track: GsmtcTrack): void => {
    if (!this._active) return
    log(`[Splitter] trackMetadataUpdated → "${track.title}" by "${track.artist}" recorderRunning=${this._recorder.isRunning} pendingMetadata=${this._pendingMetadataUpdate}`)

    // The title is that of a song in another player, which this recording doesn't hear.
    if (this._recorder.isRunning && this._pendingMetadataUpdate && !this._hears(this._recorder, track)) {
      this._onTrackChanged(this._currentTrack ?? track, track)
      return
    }

    if (this._recorder.isRunning && this._pendingMetadataUpdate) {
      // Recorder is already capturing — update track info without restarting.
      // Check for duplicate now that we know the real title.
      const settings = this._settings!
      let isDuplicate = false
      try {
        isDuplicate =
          resolveOutputPath({
            outputDir: settings.outputDir,
            artist: track.artist,
            title: track.title,
            album: track.album,
            recordedAt: this._songRecordedAt || Date.now(),
            folderTemplate: settings.folderTemplate,
            format: settings.format,
            duplicateAction: settings.duplicateAction,
            reservedPaths: this._songFiles
          }) === null
      } catch (err) {
        // "Cannot check" must not escape the event handler and leave the capture unannounced. Keep
        // recording: saving the song checks the folder again and reports a real failure as a row.
        log(`[Splitter] trackMetadataUpdated: could not check "${track.title}": ${describeError(err)} — recording on`)
      }
      if (isDuplicate) {
        log(`[Splitter] trackMetadataUpdated: DUPLICATE — discarding in-progress recording for "${track.title}"`)
        // Duplicate — discard the in-progress recording.
        this._pendingMetadataUpdate = false
        // The skipped row stands for the song that began to be recorded back then, not for the moment the
        // stop finishes: the log orders rows by song start, so a later time would put it below songs
        // that started after it. Read before the stop, which may clear the field.
        const recordedAt = this._songRecordedAt || Date.now()
        this._rememberSkipped(track, recordedAt)
        const entryId = this._entryId
        void this._stopRecording({ fastStop: true }).then(() => {
          this.emit('recordingFinished', {
            id: entryId,
            artist: track.artist,
            title: track.title,
            album: track.album,
            filePath: '',
            albumArtFile: track.albumArtFile,
            albumArtMime: track.albumArtMime,
            durationSec: 0,
            status: 'skipped',
            error: TrackSplitter.DUPLICATE_SKIP_REASON,
            startedAt: recordedAt
          } satisfies RecordingEntry)
          // The recording being waited on was just discarded, so there is no song left to wait for.
          if (this._active && this._stopAfterTrack) this._endSession()
        })
        return
      }
      log(`[Splitter] trackMetadataUpdated: metadata applied — "${track.title}" by "${track.artist}"`)
      this._pendingMetadataUpdate = false
      this._currentTrack = track
      this.emit('recordingStarted', track)
      this.emit('recordingTrackUpdated', track)
      this._scheduleSongLengthRead()
    } else if (this._phase.phase === 'choosing' || this._phase.phase === 'restarting') {
      log(`[Splitter] trackMetadataUpdated: IGNORED — ${this._phase.phase}`)
    } else if (this._phase.phase === 'waiting') {
      // A song is being let go (chosen, or lost to a recorder crash) and only a song change ends the
      // wait, so this update is the same song learning its title or album: never a reason to record
      // it. A song lost before it had a title takes this one, so the pause-and-resume check in
      // _startRecording() can compare titles from here on.
      const flow = this._flowTrack
      if (
        flow &&
        (this._isSameSong(flow, track) ||
          (!TrackSplitter._hasRealTitle(flow) && (track.sourceAppId ?? '') === (flow.sourceAppId ?? '')))
      ) {
        this._flowTrack = track
      }
      log(`[Splitter] trackMetadataUpdated: IGNORED — waiting for the next song`)
    } else if (!this._recorder.isRunning && !this._pendingMetadataUpdate) {
      // The recording being waited on is gone (the recorder died): the wait is over, and a pending
      // stop must not quietly start a new recording.
      if (this._stopAfterTrack) {
        this._endSession()
        return
      }
      log(`[Splitter] trackMetadataUpdated: recorder not running — starting fresh for "${track.title}"`)
      // Recorder stopped before metadata arrived (very rare race) — start fresh.
      if (track.isPlaying && track.title) {
        this._startRecording(track)
      }
    } else {
      log(`[Splitter] trackMetadataUpdated: IGNORED — recorderRunning=${this._recorder.isRunning} pendingMetadata=${this._pendingMetadataUpdate}`)
    }
  }

  /** Create a fresh AudioRecorder (with error + silence listeners), returning the old instance. */
  private _swapRecorder(): AudioRecorder {
    const old = this._recorder
    this._recorder = new AudioRecorder()
    this._wireRecorderToSplitter(this._recorder)
    return old
  }

  /**
   * Start a pre-warmed ffmpeg instance that captures audio right now, ready to promote. When a
   * replacement was already started by a rotation (_warmNext), that one becomes the warm recorder
   * instead of a third process being started.
   *
   * With player capture it listens to one player, so one that listens to another (or to a device that is
   * no longer the chosen one) is replaced. While no player is known, nothing is started or replaced.
   */
  private _startWarmRecorder(): void {
    const source = this._sourceFor(this._warmTrack())
    if (source === null) return
    if (this._warmNext && this._sources.get(this._warmNext.rec) !== source) {
      const next = this._warmNext
      this._warmNext = null
      this._clearWarmSwapTimer()
      this._stopWarmRecorder(next.rec)
    }
    if (this._warmRecorder && this._sources.get(this._warmRecorder) !== source) {
      const other = this._warmRecorder
      this._warmRecorder = null
      this._clearWarmAgeTimer()
      this._stopWarmRecorder(other)
    }
    if (this._warmRecorder) return
    this._clearWarmIdleTimer()
    this._warmIdle = false
    const next = this._warmNext
    if (next) {
      this._warmNext = null
      this._clearWarmSwapTimer()
      this._warmRecorder = next.rec
      this._warmStartedAt = next.startedAt
      this._armWarmAgeTimer(TrackSplitter.WARM_MAX_AGE_MS)
      log('[Splitter] warm recorder: the replacement became the warm recorder')
      return
    }
    const spawned = this._spawnWarm()
    if (!spawned) return // Warm recorder failed to start — next track change will fall back to cold start.
    this._warmRecorder = spawned.rec
    this._warmStartedAt = spawned.startedAt
    this._armWarmAgeTimer(TrackSplitter.WARM_MAX_AGE_MS)
    log('[Splitter] warm recorder started')
  }

  /**
   * Start a warm ffmpeg and wire its death. Does not make it the warm recorder: the caller decides
   * whether it takes the slot or waits as the replacement.
   *
   * Robustness / pitfalls guarded against:
   * - A warm recorder that dies on its own (error or unexpected stop): whichever role it had is
   *   cleared, it is stopped like any discarded one (which also deletes its file), and the slot is
   *   restarted after a backoff. One that is no longer in a role (promoted to record a song, or
   *   already discarded) is left alone: its 'stopped' is the song's own business.
   * - A start that throws: nothing was spawned and no file exists, so the caller gets null and falls
   *   back to a cold start at the next song change, as before.
   * - A file nobody knows about: the temp path `start()` returns is remembered the moment it exists, so
   *   every later discard can delete it.
   */
  private _spawnWarm(): { rec: AudioRecorder; startedAt: number } | null {
    if (!this._settings) return null
    const rec = new AudioRecorder()
    const onDied = (): void => {
      if (this._warmRecorder === rec) {
        this._warmRecorder = null
        this._clearWarmAgeTimer()
        this._stopWarmRecorder(rec)
        // A player that wasn't found takes seconds to look for, so that is not repeated at once.
        this._scheduleWarmRestart(rec.problem ? TrackSplitter.PLAYER_RETRY_MS : undefined)
      } else if (this._warmNext?.rec === rec) {
        this._warmNext = null
        this._clearWarmSwapTimer()
        this._stopWarmRecorder(rec)
        this._armWarmAgeTimer(TrackSplitter.WARM_ROTATE_RECHECK_MS)
      }
    }
    rec.on('error', onDied)
    rec.on('stopped', onDied)
    // It hears nothing any more, not even the same player when that is opened again.
    rec.on('player-closed', onDied)
    try {
      const path = this._startRecorder(rec, this._warmTrack())
      if (typeof path === 'string') this._warmFiles.set(rec, path)
      return { rec, startedAt: Date.now() }
    } catch {
      return null
    }
  }

  /** The song whose player the warm recorder should listen to. */
  private _warmTrack(): GsmtcTrack | null {
    if (this._currentTrack) return this._currentTrack
    const live = this._gsmtc.currentTrack
    return this._nextPlayer !== null ? { ...live, sourceAppId: this._nextPlayer } : live
  }

  private _forgetNextPlayer(): void {
    this._nextPlayer = null
    this._nextPlayerLook++
  }

  /**
   * After a pause: when another player already plays, let the warm recorder listen to that one. Autotape
   * moves on to it a few seconds later, and the song's start is then in the file. Only needed when
   * recording the player itself: a device carries every player.
   *
   * Robustness / pitfalls guarded against:
   * - The first player going on, another song, a stop: each ends the look (_forgetNextPlayer), and an
   *   answer that comes after that is dropped.
   * - Looking for ever: it ends after NEXT_PLAYER_LOOK_MS.
   * - No answer from the helper: listSessions() is bounded and gives the last known list, which can name a
   *   player that has stopped. So the look goes on after a find, and a later list corrects it.
   */
  private async _lookForNextPlayer(): Promise<void> {
    this._forgetNextPlayer()
    const filter = this._settings?.sessionFilter?.trim().toLowerCase()
    if (this._settings?.deviceId !== PLAYER_DEVICE_ID || (filter && filter !== 'auto')) return
    const look = this._nextPlayerLook
    const until = Date.now() + TrackSplitter.NEXT_PLAYER_LOOK_MS
    while (Date.now() < until) {
      const sessions = await this._gsmtc.listSessions().catch(() => [])
      if (look !== this._nextPlayerLook || !this._active) return
      const paused = this._gsmtc.currentTrack.sourceAppId
      const next = sessions.find((s) => s.isPlaying && s.sourceAppId !== paused)
      if (next && next.sourceAppId !== this._nextPlayer) {
        log(`[Splitter] "${next.sourceAppId}" plays while the current player is paused: listening to it`)
        this._nextPlayer = next.sourceAppId
        this._startWarmRecorder()
        this._armWarmIdleTimer()
      }
      await new Promise((resolve) => setTimeout(resolve, TrackSplitter.NEXT_PLAYER_EVERY_MS))
      if (look !== this._nextPlayerLook || !this._active) return
    }
  }

  /** True while the player is playing a source this session records. */
  private _isPlayingSelectedSource(): boolean {
    const live = this._gsmtc.currentTrack
    return !!live && live.isPlaying && this._matchesSelectedSource(live)
  }

  private _clearWarmIdleTimer(): void {
    if (this._warmIdleTimer !== null) {
      clearTimeout(this._warmIdleTimer)
      this._warmIdleTimer = null
    }
  }

  private _clearWarmAgeTimer(): void {
    if (this._warmAgeTimer !== null) {
      clearTimeout(this._warmAgeTimer)
      this._warmAgeTimer = null
    }
  }

  private _clearWarmSwapTimer(): void {
    if (this._warmSwapTimer !== null) {
      clearTimeout(this._warmSwapTimer)
      this._warmSwapTimer = null
    }
  }

  /** Start (or restart) the grace period after which an idle warm recorder is stopped. */
  private _armWarmIdleTimer(): void {
    this._clearWarmIdleTimer()
    this._warmIdleTimer = setTimeout(this._onWarmIdleTimer, TrackSplitter.WARM_IDLE_GRACE_MS)
  }

  /**
   * The idle grace period is over: stop the warm recorder if nothing is playing, so it stops writing
   * a file nobody needs.
   *
   * Robustness / pitfalls guarded against:
   * - A pause that was only a moment (a player reports "paused" while it jumps) or a resume inside the
   *   grace period: the live player state is read when the timer fires, so a song change that follows
   *   still finds a warm recorder.
   * - A song still being recorded or stopped: the recording is never touched, and the warm recorder is
   *   not stopped under it; the check is made again after another grace period.
   * - Stopped listening meanwhile: `_detach` has already stopped the warm recorder and cleared this
   *   timer; a timer that still fires does nothing when `_active` is false.
   * - Restarting behind our back: `_warmIdle` blocks the restart-after-death timer until music plays
   *   again (_startWarmRecorder clears it).
   */
  private _onWarmIdleTimer = (): void => {
    this._warmIdleTimer = null
    if (!this._active) return
    if (this._isPlayingSelectedSource()) return
    if (this._recorder.isRunning || this._stopInFlight !== null) {
      this._armWarmIdleTimer()
      return
    }
    if (!this._warmRecorder && !this._warmNext) {
      this._warmIdle = true
      return
    }
    log('[Splitter] nothing is playing: stopping the warm recorder')
    this._killWarmRecorder()
    this._warmIdle = true
  }

  /** (Re)start the timer after which the warm recorder is considered old enough to replace. */
  private _armWarmAgeTimer(ms: number): void {
    this._clearWarmAgeTimer()
    this._warmAgeTimer = setTimeout(this._onWarmAgeTimer, ms)
  }

  /**
   * The warm recorder has been running a long time: replace it, but only when no song is being
   * recorded. While one is, there would be three ffmpeg processes on the device at once (the song,
   * the old warm recorder and the new one); the song's recording comes first, so the check is made
   * again later.
   *
   * The `_warmNext` check below is a defence, not a path that happens today: nothing arms this timer
   * while a replacement is under way (every place that arms it has cleared `_warmNext` first). It stays
   * because a second rotation would leave a third ffmpeg running; a test calls this directly with a
   * replacement set.
   */
  private _onWarmAgeTimer = (): void => {
    this._warmAgeTimer = null
    if (!this._active || !this._warmRecorder || this._warmNext) return
    if (this._recorder.isRunning || this._stopInFlight !== null || this._phase.phase !== 'normal') {
      this._armWarmAgeTimer(TrackSplitter.WARM_ROTATE_RECHECK_MS)
      return
    }
    this._rotateWarm()
  }

  /**
   * Start the replacement next to the old warm recorder. The old one stays the one a song change
   * promotes until the new one has been capturing for WARM_OVERLAP_MS, so a song change at any moment
   * finds a recorder that has been capturing for a while.
   *
   * Robustness / pitfalls guarded against:
   * - The replacement failing to start: the old one keeps running and the rotation is tried again
   *   later; nothing is lost.
   * - A song change during the overlap: it promotes the old recorder as always, and the replacement
   *   becomes the next warm recorder (_startWarmRecorder adopts it) instead of a third process starting.
   * - Two rotations at once: `_warmNext` marks one in progress, and the timer that starts them returns
   *   while it is set.
   */
  private _rotateWarm(): void {
    const spawned = this._spawnWarm()
    if (!spawned) {
      this._armWarmAgeTimer(TrackSplitter.WARM_ROTATE_RECHECK_MS)
      return
    }
    this._warmNext = spawned
    this._clearWarmSwapTimer()
    this._warmSwapTimer = setTimeout(this._completeWarmRotation, TrackSplitter.WARM_OVERLAP_MS)
    log('[Splitter] warm recorder: replacing an old one')
  }

  /**
   * A song has just started on its own recorder while a replacement is being started next to the old
   * warm recorder: that would be three ffmpeg processes on the device (the song, the old one and the
   * replacement). The replacement is dropped and the old one, which has captured longer, stays the
   * warm recorder; the rotation is tried again later.
   *
   * Robustness / pitfalls guarded against:
   * - A song that starts during the overlap: two processes besides nothing else, never three. The song
   *   itself is already running when this is called, so it is not delayed by this.
   * - Nothing to abandon (no replacement, or the old recorder is gone): returns without doing anything,
   *   so the replacement is not thrown away when it is the only warm recorder left.
   */
  private _abandonWarmRotation(): void {
    const next = this._warmNext
    if (!next || !this._warmRecorder) return
    this._warmNext = null
    this._clearWarmSwapTimer()
    this._stopWarmRecorder(next.rec)
    this._armWarmAgeTimer(TrackSplitter.WARM_ROTATE_RECHECK_MS)
  }

  /** End of the overlap: the replacement takes the slot and the old warm recorder is discarded. */
  private _completeWarmRotation = (): void => {
    this._warmSwapTimer = null
    const next = this._warmNext
    if (!next) return
    const old = this._warmRecorder
    if (old && next.rec.isRunning) {
      this._warmNext = null
      this._warmRecorder = next.rec
      this._warmStartedAt = next.startedAt
      this._stopWarmRecorder(old)
      this._armWarmAgeTimer(TrackSplitter.WARM_MAX_AGE_MS)
      log('[Splitter] warm recorder: replaced')
      return
    }
    // The old one is gone (promoted or stopped) without a restart taking the replacement, or the
    // replacement is not running: it is not wanted any more.
    this._warmNext = null
    this._stopWarmRecorder(next.rec)
    this._armWarmAgeTimer(TrackSplitter.WARM_ROTATE_RECHECK_MS)
  }

  private _acquirePowerSaveBlocker(): void {
    if (this._powerSaveBlockerId !== null) return
    this._powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension')
    log(`[Splitter] powerSaveBlocker acquired (id=${this._powerSaveBlockerId})`)
  }

  private _releasePowerSaveBlocker(): void {
    if (this._powerSaveBlockerId === null) return
    powerSaveBlocker.stop(this._powerSaveBlockerId)
    log(`[Splitter] powerSaveBlocker released (id=${this._powerSaveBlockerId})`)
    this._powerSaveBlockerId = null
  }

  /**
   * Cancel any pending warm-recorder restart timer and stop the current warm recorder. The stop is
   * counted by `isBusy` (see `_stopWarmRecorder`).
   */
  private _killWarmRecorder(): void {
    if (this._warmRestartTimer !== null) {
      clearTimeout(this._warmRestartTimer)
      this._warmRestartTimer = null
    }
    this._clearWarmIdleTimer()
    this._clearWarmAgeTimer()
    this._clearWarmSwapTimer()
    const next = this._warmNext
    this._warmNext = null
    if (next) this._stopWarmRecorder(next.rec)
    const warm = this._warmRecorder
    if (!warm) return
    this._warmRecorder = null
    this._stopWarmRecorder(warm)
  }

  /**
   * Stop a warm recorder that is no longer wanted, without making the caller wait, and delete the
   * temp WAV it wrote. Callers have already taken it out of `_warmRecorder`/`_warmNext`.
   *
   * Robustness / pitfalls guarded against:
   * - A file left behind until the next launch: the file is deleted once the stop has settled, not
   *   when the stop is asked for. A fast stop settles at its 120 ms limit even if ffmpeg is still
   *   closing the file, and Windows refuses to delete a file its writer still holds (measured with a
   *   real ffmpeg on a DirectShow device: EBUSY for about 20 ms after the kill). So the delete
   *   retries for about a second (removeTempWav). If it still can't, it is logged and the start-up
   *   sweep removes the file.
   * - A song's recording losing its file: only recorders that were taken out of the warm slot reach
   *   here, and a recorder promoted to record a song is taken out by the promotion itself, so its
   *   file is never passed to the delete. The delete also only accepts our own temp-file names.
   * - The recording being slowed or broken by the clean-up: nothing in here is waited on by the caller,
   *   the delete uses timers (no blocking loop), and every error is swallowed.
   * - An app update quitting while the idle recorder's ffmpeg is still exiting: the recorder has
   *   already been dropped from `_warmRecorder`, so nothing else shows the stop. The counter that
   *   `isBusy` reads is raised before the stop and lowered in `finally`, so it is true until the stop
   *   has settled: ffmpeg has exited, or AudioRecorder killed it after its 120 ms limit.
   * - A stop that fails (for example the recorder was not running): the error is swallowed on purpose
   *   (the file is a throwaway pre-roll), and the counter is still lowered, so a failed stop can't hold
   *   an update back for good.
   * - Stopping the same recorder twice: callers clear `_warmRecorder` before calling this, so each
   *   recorder is stopped once.
   */
  private _stopWarmRecorder(warm: AudioRecorder): void {
    this._savesInFlight++
    const path = this._warmFiles.get(warm)
    this._warmFiles.delete(warm)
    warm
      .stop({ fast: true })
      .catch(() => {})
      .finally(() => {
        this._savesInFlight--
      })
      // After the stop has settled, and not counted by isBusy: deleting the file is clean-up. An app
      // update that quits inside the retry window leaves the file for the start-up sweep.
      .then(() => (path ? removeTempWav(path) : 'gone'))
      .then((result) => {
        if (result === 'left') log(`[Splitter] warm recorder: could not delete ${path}; the start-up sweep will`)
        // Not silent: a file of ours refused for its name or folder would otherwise stay with no trace.
        else if (result === 'refused') log(`[Splitter] warm recorder: refused to delete ${path}: not one of our temp files in the temp folder`)
      })
      .catch(() => {})
  }

  /**
   * Schedule a warm-recorder restart with a 1 s backoff.
   * Deduplicated — calling this multiple times queues only one restart. When the timer fires the
   * warm recorder is not restarted if it was stopped for lack of music in the meantime (`_warmIdle`):
   * it comes back when music plays.
   */
  private _scheduleWarmRestart(delayMs = 1_000): void {
    if (this._warmRestartTimer !== null || !this._active) return
    this._warmRestartTimer = setTimeout(() => {
      this._warmRestartTimer = null
      if (this._active && !this._warmIdle) this._startWarmRecorder()
    }, delayMs)
  }

  /**
   * Let a recorder run on until the audio up to `until` (epoch ms) is in its file. Returns the file's
   * path when the recorder ended by itself meanwhile, else null (it is still running).
   *
   * Robustness / pitfalls guarded against:
   * - Waiting on a wrong clock or position: the wait is at most CUT_TAIL_MAX_MS, whatever `until` says.
   * - ffmpeg dying during the wait: stop() would then refuse ("not running") and the song would be
   *   lost although its file is there. The path from 'stopped' is returned, so it can still be saved.
   * - Leftovers: the timer and the listener are both removed, whichever ends the wait.
   */
  private _keepCapturing(recorder: AudioRecorder, until: number): Promise<string | null> {
    const waitMs = Math.min(CUT_TAIL_MAX_MS, until + CUT_TAIL_MARGIN_MS - Date.now())
    if (!(waitMs > 0)) return Promise.resolve(null)
    return new Promise((resolve) => {
      const onStopped = (path: string): void => {
        clearTimeout(timer)
        resolve(path)
      }
      const timer = setTimeout(() => {
        recorder.off('stopped', onStopped)
        resolve(null)
      }, waitMs)
      recorder.once('stopped', onStopped)
    })
  }

  /**
   * Stop a specific recorder instance and finalize its recording independently
   * of the currently active recorder. Safe to fire-and-forget with `void`.
   *
   * Robustness / pitfalls guarded against:
   * - An app update quitting while this song's ffmpeg is still stopping: the caller has already
   *   swapped in a new recorder and cleared the open-stop marker, so neither `_recorder.isRunning` nor
   *   `_stopInFlight` shows this stop. The save counter is raised before the wait and lowered in
   *   `finally`, so `isBusy` stays true from the song change until the file is saved or has failed.
   * - The end of the song missing: with `stopAt` still ahead, the recorder is kept running until then
   *   (see _keepCapturing). The next song has its own recorder, so it is not held up.
   * - The player correcting when the next song began: the cut can move while this waits for it, so it
   *   is read again after every wait. It moves only right after a change, which bounds the loop (and
   *   Object.is, so that a cut that is no number can't look changed for ever).
   */
  private async _stopAndFinalizeDetached(
    recorder: AudioRecorder,
    track: GsmtcTrack | null,
    startedAt: number,
    options: {
      entryId: string
      /** When the song began to be recorded; `startedAt` is when its recorder was started. */
      recordedAt: number
      dropIfShortOnTrackChange?: boolean
      fastStop?: boolean
      trimSec?: number
      stopAt?: Cut
      startedLateMs?: number
      missingStartMs?: number
      songMs?: number
      endedBy?: EndedBy
    }
  ): Promise<void> {
    if (!recorder.isRunning) return
    if (!track) return
    const settings = this._settings!
    const { entryId, recordedAt } = options
    log(`[Splitter] _stopAndFinalizeDetached: stopping "${track.title}" fast=${options.fastStop} trimSec=${options.trimSec ?? 0}`)
    this._savesInFlight++
    try {
      let stopRequestedAt = options.stopAt?.at ?? Date.now()
      let endedWav: string | null = null
      if (options.stopAt) {
        endedWav = await this._keepCapturing(recorder, stopRequestedAt)
        while (!Object.is(options.stopAt.at, stopRequestedAt)) {
          const later = options.stopAt.at > stopRequestedAt
          stopRequestedAt = options.stopAt.at
          if (later && endedWav === null) endedWav = await this._keepCapturing(recorder, stopRequestedAt)
        }
      }
      if (endedWav !== null) log(`[Splitter] _stopAndFinalizeDetached: the recorder of "${track.title}" ended by itself — saving what it has`)
      const tmpWav = endedWav ?? (await recorder.stop({ fast: options.fastStop === true }))
      // From here on in file time: the file begins `lagSec` after the recorder was launched.
      const lagSec = captureLagSec(tmpWav, startedAt)
      const trimSec = Math.max(0, (options.trimSec ?? 0) - lagSec)
      const preciseDurationSec = Math.max(0, (stopRequestedAt - startedAt) / 1000 - lagSec - trimSec)
      const durationSec = Math.round(preciseDurationSec)
      await this._finalizeStoppedRecording({
        entryId,
        settings,
        track,
        recordedAt,
        tmpWav,
        durationSec,
        dropIfShortOnTrackChange: options.dropIfShortOnTrackChange === true,
        trimSec,
        maxDurationSec: preciseDurationSec,
        startedLateMs: options.startedLateMs,
        missingStartMs: options.missingStartMs,
        songMs: options.songMs,
        endedBy: options.endedBy,
        dropTinyPiece: true
      })
    } catch (err) {
      const e = err instanceof Error && err.message.trim() ? err : new Error(describeError(err))
      this.emit('error', e)
      this.emit('recordingFinished', {
        id: entryId,
        artist: track.artist,
        title: track.title,
        album: track.album,
        filePath: '',
        albumArtFile: track.albumArtFile,
        albumArtMime: track.albumArtMime,
        durationSec: 0,
        status: 'error',
        error: e.message,
        startedAt: recordedAt
      } satisfies RecordingEntry)
    } finally {
      this._savesInFlight--
    }
  }

  /**
   * Stop the current recording and wait until it is saved. Other callers that arrive while a stop is
   * open wait for that stop instead of starting a second one.
   *
   * Robustness / pitfalls guarded against:
   * - An older stop wiping a newer one's marker: a song change forgets the open stop (the outgoing
   *   recorder is finalized on its own), so a later pause can begin a second stop while the first is
   *   still closing ffmpeg. The first one's `finally` used to clear the marker unconditionally, which
   *   erased the second stop's. A resume then saw no stop in flight, found the recorder still running
   *   and did not record. A stop now clears the marker only while the marker is still its own.
   * - A marker that never clears: every stop clears its own on every exit (including a throw), so
   *   once the latest stop ends the marker is empty again.
   * - A waiter that never wakes: `_stopRecordingCore` handles its own failures, and the marker is
   *   cleared in `finally`, so waiting on it always ends.
   */
  private async _stopRecording(options?: {
    dropIfShortOnTrackChange?: boolean
    finalizeInBackground?: boolean
    fastStop?: boolean
    dropTinyPiece?: boolean
    /** When the song ended, if that was before now (epoch ms). */
    stopAt?: number
  }): Promise<void> {
    if (this._stopInFlight) {
      await this._stopInFlight
      return
    }
    if (!this._recorder.isRunning) {
      // Recorder died unexpectedly (e.g. ffmpeg crash). Clear stale state so
      // the next _startRecording doesn't operate against a ghost track.
      if (this._currentTrack) {
        log(`[Splitter] _stopRecording: recorder not running but currentTrack="${this._currentTrack.title}" — clearing stale state`)
        this._currentTrack = null
        this._recordingStartedAt = 0
        this._trimSec = 0
        this._startedLateMs = 0
        this._missingStartMs = 0
        this._songMs = 0
        this._clearLengthTimer()
        this._pendingMetadataUpdate = false
      }
      // Nothing is capturing, so nothing needs the machine kept awake — even when the blocker
      // was taken for a recording that died without going through a normal stop.
      this._releasePowerSaveBlocker()
      return
    }

    const stopTask = this._stopRecordingCore(options)
    this._stopInFlight = stopTask
    try {
      await stopTask
    } finally {
      // A song change may have cleared this stop's marker, and a later stop may have set its own.
      if (this._stopInFlight === stopTask) this._stopInFlight = null
    }
  }

  private async _stopRecordingCore(options?: {
    dropIfShortOnTrackChange?: boolean
    finalizeInBackground?: boolean
    fastStop?: boolean
    dropTinyPiece?: boolean
    /** When the song ended, if that was before now (epoch ms). */
    stopAt?: number
  }): Promise<void> {
    const settings = this._settings!
    const track = this._currentTrack
    if (!track) {
      log('[Splitter] _stopRecordingCore: no currentTrack, aborting')
      return
    }
    const entryId = this._entryId
    const startedAt = this._recordingStartedAt
    const recordedAt = this._songRecordedAt
    const cutInSec = this._trimSec
    const startedLateMs = this._startedLateMs
    const missingStartMs = this._missingStartMs
    const songMs = this._songMs
    log(`[Splitter] _stopRecordingCore: stopping "${track.title}" fast=${options?.fastStop} finalizeBg=${options?.finalizeInBackground}`)

    // Clear current state immediately so a new track can start right after stop().
    this._currentTrack = null
    this._recordingStartedAt = 0
    this._trimSec = 0
    this._startedLateMs = 0
    this._missingStartMs = 0
    this._songMs = 0
    this._clearLengthTimer()

    try {
      const stopRequestedAt = options?.stopAt ?? Date.now()
      const tmpWav = await this._recorder.stop({ fast: options?.fastStop === true })
      this._releasePowerSaveBlocker()
      const lagSec = captureLagSec(tmpWav, startedAt)
      const trimSec = Math.max(0, cutInSec - lagSec)
      const preciseDurationSec = Math.max(0, (stopRequestedAt - startedAt) / 1000 - lagSec - trimSec)
      const durationSec = Math.round(preciseDurationSec)

      const finalizeTask = this._finalizeStoppedRecording({
        entryId,
        settings,
        track,
        recordedAt,
        tmpWav,
        durationSec,
        dropIfShortOnTrackChange: options?.dropIfShortOnTrackChange === true,
        trimSec,
        maxDurationSec: preciseDurationSec,
        // No other song follows in this file, so the last moments before ffmpeg stopped are kept too,
        // unless the song had ended before the stop was made.
        keepToEnd: options?.stopAt === undefined,
        startedLateMs,
        missingStartMs,
        songMs,
        // Stopped by the stop button, a pause or a problem: the player did not move to another song.
        endedBy: 'stopped',
        dropTinyPiece: options?.dropTinyPiece === true
      })

      if (options?.finalizeInBackground) {
        void finalizeTask.catch((err) => {
          const e = err instanceof Error && err.message.trim() ? err : new Error(describeError(err))
          this.emit('error', e)
          this.emit('recordingFinished', {
            id: entryId,
            artist: track.artist,
            title: track.title,
            album: track.album,
            filePath: '',
            albumArtFile: track.albumArtFile,
            albumArtMime: track.albumArtMime,
            durationSec,
            status: 'error',
            error: e.message,
            startedAt: recordedAt
          } satisfies RecordingEntry)
        })
        return
      }

      await finalizeTask
    } catch (err) {
      this._releasePowerSaveBlocker()
      // Whatever was thrown becomes an Error, so the row always carries a message (a string or
      // other non-Error rejection used to leave `error` undefined, shown as "no reason given").
      const e = err instanceof Error && err.message.trim() ? err : new Error(describeError(err))
      this.emit('error', e)
      this.emit('recordingFinished', {
        id: entryId,
        artist: track?.artist ?? '',
        title: track?.title ?? '',
        album: track?.album ?? '',
        filePath: '',
        albumArtFile: track?.albumArtFile,
        albumArtMime: track?.albumArtMime,
        durationSec: 0,
        status: 'error',
        error: e.message,
        startedAt: recordedAt
      } satisfies RecordingEntry)
    }
  }

  /**
   * Robustness / pitfalls guarded against:
   * - The minSaveSeconds check compares against `maxDurationSec` (the
   *   unrounded precise duration), never the rounded
   *   `durationSec`. Rounding before comparing lets a recording that's
   *   actually shorter than the minimum (e.g. 4.501s against a 5s minimum)
   *   round up and slip past the check.
   * - Files of 0 seconds: a player that loads a song can report it as playing, paused and playing
   *   again within a moment, and each piece used to be saved. A piece under MIN_PIECE_SEC is dropped
   *   when the player ended it (`dropTinyPiece`), whatever the minimum in the settings; one that the
   *   user stopped is kept. With "skip duplicates" such a file also kept the real song from being saved.
   * - Throwing away or moving a recording on a guess: only a song that is KNOWN to be incomplete (a
   *   start missing for more than the mid-song threshold, or an end missing by more than the
   *   tolerance of a confirmed length) is touched by `partialSongs`. Without a confirmed length the
   *   end can't be judged, so such a song counts only through its start, and any value other than
   *   exactly 'folder' or 'skip' counts as 'keep'.
   * - What 'skip' removes: only this recording's own temporary file, never a file already saved. The
   *   row says "Not saved" and why, so nothing disappears silently.
   * - Losing music to a normal action: a recording the user ended with stop or pause is moved to
   *   _partial under 'skip' instead of deleted, so pausing 60 s into a song never destroys the first half.
   *   That holds without a known song length too. Only a song known to have played to its end is dropped
   *   for its missing start, although a stop or a pause came after it.
   * - Losing the old song to a failed save: with duplicateAction 'overwrite' it stays until the new file is
   *   complete, and is then replaced in one step (see replaceSong).
   * - Losing the new song because the old one can't be replaced (a player has it open): it is saved under
   *   the next free number, and its row has that path and says so (`oldFileKept`, see placeSong).
   * - A WAV song with the song before it in the file, shown as an ordinary one: the uncut recording is saved only
   *   when cutting it or moving the cut file has failed for good, because the alternative is to lose it. Its row
   *   then says so (`savedUncut`).
   * - Duplicate checks at the start of a recording look at the normal folder only (they cannot know
   *   yet whether the song will end up partial), so with duplicateAction 'skip' a whole copy that
   *   already exists also stops a partial recording of the same song from starting.
   * - Two songs being saved at once: every row this recording can end in has the id that was announced
   *   when the save began (`entryId`), also when the save throws and the caller reports it, so one
   *   song finishing can't be taken for the other and none is left as "saving" for ever.
   * - A partial copy hiding a whole one, or the reverse: duplicates are judged separately inside
   *   "_partial" (see resolveOutputPath), so replaying a song can still produce the whole version.
   */
  private async _finalizeStoppedRecordingCore(args: FinalizeArgs): Promise<RecordingEntry | null> {
    const { entryId, settings, track, recordedAt, tmpWav, durationSec, dropIfShortOnTrackChange } = args
    const { trimSec = 0, maxDurationSec } = args
    const cutLengthSec = args.keepToEnd ? undefined : maxDurationSec
    const startedLateSec = args.startedLateMs && args.startedLateMs > 0 ? Math.round(args.startedLateMs / 1000) : 0
    // Whether the whole song is here: the length the player gave against what was recorded. Without
    // a confirmed length nothing is claimed either way (see assessEnd).
    const end = assessEnd({
      songMs: args.songMs,
      missingStartMs: args.missingStartMs ?? 0,
      recordedMs: (maxDurationSec ?? durationSec) * 1000
    })
    const endedEarlySec = end.endedEarlyMs > 0 ? Math.max(1, Math.round(end.endedEarlyMs / 1000)) : 0
    const completenessFields = {
      ...(startedLateSec > 0 ? { startedLateSec } : {}),
      ...(end.checked && args.songMs ? { songDurationSec: Math.round(args.songMs / 1000) } : {}),
      ...(endedEarlySec > 0 ? { endedEarlySec, endedBy: args.endedBy ?? ('stopped' as const) } : {})
    }

      log(`[Splitter] _finalize: "${track.title}" durationSec=${durationSec} minSave=${settings.minSaveSeconds} hasTitle=${!!track.title}`)

      // Placeholder recording whose metadata never updated — discard silently.
      // Also the exit path for a duplicate detected by _onTrackMetadataUpdated
      // (see _startRecordingImmediate's doc comment): it stops the recorder
      // without ever promoting _currentTrack past this empty-title placeholder,
      // so the duplicate's temp WAV lands here and is unlinked pre-encode.
      if (!track.title || (track.sourceAppId && track.title === track.sourceAppId)) {
        log(`[Splitter] _finalize: DISCARD — no real title (title="${track.title}" sourceAppId="${track.sourceAppId}")`)
        try { unlinkSync(tmpWav) } catch { /* ignore */ }
        return null
      }

      const minSaveSeconds = Number.isFinite(settings.minSaveSeconds)
        ? Math.max(0, Math.floor(settings.minSaveSeconds))
        : TrackSplitter.DEFAULT_MIN_SAVE_SECONDS

      // Compare against the unrounded precise duration, not the rounded
      // durationSec — see "Robustness / pitfalls guarded against" above.
      const preciseDurationForThreshold = maxDurationSec ?? durationSec

      // Nothing is left when a song is changed or stopped before the moment it is cut in (the one
      // before ran out less than about a second ago). ffmpeg fails on an empty range, so the song is
      // skipped, not reported as an error. A stopped song with no cut-in keeps whatever was captured.
      const nothingLeft = maxDurationSec !== undefined && maxDurationSec <= 0 && (!args.keepToEnd || trimSec > 0)
      const tinyPiece = args.dropTinyPiece === true && preciseDurationForThreshold < MIN_PIECE_SEC
      const shouldDropPartial = preciseDurationForThreshold < minSaveSeconds || nothingLeft || tinyPiece

      if (shouldDropPartial) {
        log(`[Splitter] _finalize: DISCARD — too short (${durationSec}s < ${minSaveSeconds}s) dropIfShortOnTrackChange=${dropIfShortOnTrackChange}`)
        try { unlinkSync(tmpWav) } catch { /* ignore */ }
        const reason = nothingLeft && minSaveSeconds === 0
          ? 'The song ended before anything of it was recorded'
          : preciseDurationForThreshold >= minSaveSeconds
          ? 'Less than a second of the song was recorded'
          : dropIfShortOnTrackChange
          ? `Dropped short partial on track change (< ${minSaveSeconds}s)`
          : `Dropped recording below minimum duration (< ${minSaveSeconds}s)`
        this.emit('recordingFinished', {
          id: entryId,
          artist: track.artist,
          title: track.title,
          album: track.album,
          filePath: '',
          albumArtFile: track.albumArtFile,
          albumArtMime: track.albumArtMime,
          durationSec,
          status: 'skipped',
          error: reason,
          startedAt: recordedAt
        } satisfies RecordingEntry)
        return null
      }

      // A song that is known to be missing its start or its end. A missing start is a fact without
      // the song's length; a missing end needs it (see assessEnd), so an unknown length never adds
      // an "end missing" on its own.
      const missingStart = startedLateSec > 0
      const missingEnd = endedEarlySec > 0
      const isPartial = missingStart || missingEnd
      // A recording that ended because the user stopped or paused is never thrown away by 'skip':
      // that would turn a normal pause into the loss of the first half of a song. It is moved to
      // _partial instead, where it can still be found, also when its start is missing too. 'skip'
      // drops what the player moved past and songs that start partway through and run on.
      // Without the song's length nobody knows whether the end is missing, so it counts as ended early.
      const endedByUser = (endedEarlySec > 0 || !end.checked) && (args.endedBy ?? 'stopped') === 'stopped'
      const partialChoice =
        isPartial ? (settings.partialSongs === 'skip' && endedByUser ? 'folder' : settings.partialSongs) : undefined

      if (partialChoice === 'skip') {
        const what =
          missingStart && missingEnd
            ? 'the start and the end of the song are missing'
            : missingStart
              ? 'the start of the song is missing'
              : 'the end of the song is missing'
        log(`[Splitter] _finalize: DISCARD — incomplete song "${track.title}" (${what}), partialSongs=skip`)
        try { unlinkSync(tmpWav) } catch { /* ignore */ }
        this.emit('recordingFinished', {
          id: entryId,
          artist: track.artist,
          title: track.title,
          album: track.album,
          filePath: '',
          albumArtFile: track.albumArtFile,
          albumArtMime: track.albumArtMime,
          durationSec,
          status: 'skipped',
          error: `Not saved: ${what} (Settings → Songs → Incomplete songs)`,
          startedAt: recordedAt
        } satisfies RecordingEntry)
        return null
      }

      // Re-resolve the path (in case settings changed or the pending track updated it)
      const target = {
        partial: partialChoice === 'folder',
        outputDir: settings.outputDir,
        artist: track.artist,
        title: track.title,
        album: track.album,
        // When the song began to be recorded, so the date folder is the same one the
        // earlier duplicate checks looked in even if the track ran past midnight.
        recordedAt: recordedAt || Date.now(),
        folderTemplate: settings.folderTemplate,
        format: settings.format,
        reservedPaths: this._songFiles
      }
      const outputPath = resolveOutputPath({ ...target, duplicateAction: settings.duplicateAction })

      if (!outputPath) {
        log(`[Splitter] _finalize: DISCARD — resolveOutputPath returned null (duplicate) for "${track.title}"`)
        try { unlinkSync(tmpWav) } catch { /* ignore */ }
        // A pause stopped this song and it is still the one playing: remember it, so resuming does
        // not report the same duplicate again. When a different song has already taken over (a
        // track change), there is nothing to remember.
        if (this._active && !this._currentTrack && !this._recorder.isRunning && this._isSameSong(this._gsmtc.currentTrack, track)) {
          this._rememberSkipped(track, recordedAt || Date.now())
        }
        this.emit('recordingFinished', {
          id: entryId,
          artist: track.artist,
          title: track.title,
          album: track.album,
          filePath: '',
          albumArtFile: track.albumArtFile,
          albumArtMime: track.albumArtMime,
          durationSec,
          status: 'skipped',
          error: TrackSplitter.DUPLICATE_SKIP_REASON,
          startedAt: recordedAt
        } satisfies RecordingEntry)
        return null
      }

      // Past the discard/duplicate checks — an encode or disk write is about to
      // start and, for a long recording, may take a perceptible moment (mp3
      // encode isn't instant; wav trim/rename is normally fast but not free).
      this.emit('recordingFinalizing', { ...track, entryId } satisfies SavingTrack)

      // Claim outputPath for the duration of the write, and release it no matter
      // how the write ends — see resolveOutputPath's doc comment for the race
      // this closes (two detached finalizes for the same artist+title, e.g. a
      // replayed song, otherwise both resolving to the same not-yet-on-disk
      // candidate and clobbering each other instead of getting distinct names).
      // With 'overwrite' they do share it: the later one waits, then replaces the earlier (#72).
      let savedPath = outputPath
      let oldFileKept = false
      let savedUncut = false
      const placeWith = (how: typeof placeSong) => (from: string, to: string): void => {
        savedPath = how(from, to, () => resolveOutputPath({ ...target, duplicateAction: 'increment' }))
        oldFileKept = savedPath !== to
        this._songFiles.replaced(savedPath)
      }
      const place = placeWith(placeSong)
      const savedFields = (): Pick<RecordingEntry, 'filePath' | 'oldFileKept' | 'savedUncut'> => ({
        filePath: savedPath,
        ...(oldFileKept ? { oldFileKept } : {}),
        ...(savedUncut ? { savedUncut } : {})
      })
      return this._songFiles.save(outputPath, async (): Promise<RecordingEntry> => {
        // Subfolders are only created now, once the recording is certain to be saved — not
        // when the path was first worked out, which would leave empty folders behind for
        // recordings that are then skipped or discarded.
        ensureParentDir(outputPath)
        const formatSpec = getAudioFormat(settings.format)
        if (formatSpec.encoded) {
          log(`[Splitter] _finalize: SAVING ${formatSpec.id} "${track.title}" (${durationSec}s trimSec=${trimSec.toFixed(3)})`)
          // swapExtension is a no-op here in practice — resolveOutputPath already
          // built outputPath with this format's extension — but encodedPath is the
          // actual write target, so the reservation above must continue to key on
          // the same value this stays equal to.
          const encodedPath = swapExtension(outputPath, formatSpec.id)
          // One ffmpeg run writes the audio, the tags and the cover; nothing touches the file after. It only
          // ever writes a temp file and removes it when it fails, so there is no half-written song to clean up.
          await encodeRecording({
            format: formatSpec.id,
            input: tmpWav,
            output: encodedPath,
            bitrateKbps: settings.bitrate,
            startSec: trimSec,
            durationSec: cutLengthSec,
            tags: buildEncodeTags(track)
          }, place)
          if (formatSpec.lossy) {
            // Kept for a quick retrim from the original instead of the lossy file; the cache deletes it.
            LosslessSourceCache.register(savedPath, tmpWav, trimSec, cutLengthSec)
          } else {
            // A lossless file is its own source, so nothing will read this WAV again.
            try { unlinkSync(tmpWav) } catch { /* ignore */ }
          }
        } else {
          log(`[Splitter] _finalize: SAVING wav "${track.title}" (${durationSec}s trimSec=${trimSec.toFixed(3)})`)
          if (trimSec > 0 || maxDurationSec !== undefined) {
            // Trim pre-roll / clamp duration via stream-copy (no re-encode).
            try {
              await AudioRecorder.trimWav(tmpWav, outputPath, trimSec, cutLengthSec, place)
            } catch (cutErr) {
              // Fallback: save untrimmed if trim failed, but never over an old song.
              logError(`[Splitter] _finalize: "${track.title}" could not be cut, saving the whole recording`, cutErr)
              await moveIntoPlace(tmpWav, outputPath, placeWith(placeUncut))
              savedUncut = true
            }
            try { unlinkSync(tmpWav) } catch { /* ignore */ }
          } else {
            await moveIntoPlace(tmpWav, outputPath, place)
          }
        }
        return {
          id: entryId,
          artist: track.artist,
          title: track.title,
          album: track.album,
          ...savedFields(),
          albumArtFile: track.albumArtFile,
          albumArtMime: track.albumArtMime,
          durationSec,
          status: 'ok',
          startedAt: recordedAt,
          ...completenessFields
        }
      })
  }
}

/**
 * Types shared between the main and renderer processes — the shape of data
 * that actually crosses the IPC boundary (via preload's contextBridge).
 * Defined once here and re-exported from both sides so the two processes
 * can't silently drift apart.
 */

import type { EndedBy } from './completeness'
import type { MediaFormat } from './audioFormats'

export type { EndedBy } from './completeness'
export type { MediaFormat } from './audioFormats'

export type DuplicateAction = 'skip' | 'overwrite' | 'increment'

/** What to do when recording starts while the song is already well into it (see TrackSplitter). */
export type MidSongStart = 'ask' | 'restart' | 'wait' | 'here'
/** The three answers the "ask" prompt offers. */
export type MidSongChoice = 'restart' | 'wait' | 'here'

/**
 * What to do with a song that is missing its start or its end (see shared/completeness.ts):
 * save it like any other, put it in the "_partial" folder, or don't save it. A song whose length
 * is unknown can only be partial through its start: its end can't be checked.
 */
export type PartialSongs = 'keep' | 'folder' | 'skip'

export interface GsmtcTrack {
  artist: string
  title: string
  album: string
  albumArtFile: string
  albumArtMime?: string
  sourceAppId?: string
  /**
   * Where the player is in the song, in ms. The helper adds the time since the player last
   * reported it, so this is the position as of the moment the line was written.
   */
  positionMs?: number
  /** Song length in ms; absent or 0 when the player doesn't say (live radio, some browsers). */
  durationMs?: number
  /** True when the player lets another app jump to a position. Absent means unknown (no). */
  canSeek?: boolean
  isPlaying: boolean
}

export interface UserSettings {
  outputDir: string
  format: MediaFormat
  bitrate: number
  deviceId: string
  duplicateAction: DuplicateAction
  sessionFilter: string
  minSaveSeconds: number
  /**
   * Folder pattern for saved files, relative to outputDir — e.g. "{artist}/{album}" or "{date}".
   * Empty string = everything in outputDir itself. See shared/folderTemplate.ts.
   */
  folderTemplate: string
  /** Explicit path to the ffmpeg binary. Empty string = auto-detect. */
  ffmpegPath: string
  /** What to do when REC is pressed more than a few seconds into a song. */
  midSongStart: MidSongStart
  /** What to do with a song that is missing its start or its end. */
  partialSongs: PartialSongs
  /**
   * Where two songs are cut apart, in seconds after the player began the new one: when the old song
   * ran out, and when it was changed by hand. See shared/cutCalibration.ts for limits and defaults.
   */
  cutAfterRanOutSec: number
  cutAfterByHandSec: number
  /** Look for a newer version in the background (on start, then every few hours). */
  autoCheckUpdates: boolean
}

/**
 * Where the app's self-update stands, pushed to the window so it always shows the real state.
 * - 'unsupported': this copy was not installed by the updater (a dev run, or an older installer),
 *   so it can't update itself
 * - 'installing': the updater was told to take over and the app is quitting; the result is only
 *   known after the next start
 * - 'error': `during` says which step failed, so a failed background check can stay quiet while a
 *   failed download or install is shown
 */
export type UpdateState =
  | { kind: 'unsupported'; reason: string }
  | { kind: 'idle'; lastCheckedAt: number | null }
  | { kind: 'checking' }
  | { kind: 'up-to-date'; checkedAt: number }
  | { kind: 'available'; version: string; sizeBytes: number; notes?: string }
  | { kind: 'downloading'; version: string; percent: number }
  | { kind: 'ready'; version: string; notes?: string }
  | { kind: 'installing'; version: string }
  | { kind: 'error'; during: 'check' | 'download' | 'install'; message: string }

/** What asking to install an update did: started, or why not (busy with a song, nothing downloaded, the updater failed to start). */
export type UpdateInstallResult = 'started' | 'busy' | 'not-ready' | 'failed'

/** The outcome of the last install attempt, read on the next start (see UpdateService). */
export type UpdateOutcome =
  | { kind: 'updated'; from: string; to: string }
  | { kind: 'failed'; from: string; to: string }

export interface SourceSessionOption {
  sourceAppId: string
  title: string
  artist: string
  isPlaying: boolean
  hasArtwork: boolean
}

export interface AudioDevice {
  id: string
  name: string
  /**
   * Only on the "Automatic" entry, and only when the list is not the whole list: the search was cut
   * short, or the devices could not be read. A device that is missing then may still be there.
   */
  listing?: 'incomplete' | 'failed'
}

/** A song whose recording has ended and is being written to disk. */
export interface SavingTrack extends GsmtcTrack {
  /** The id its RecordingEntry will have, so the two can be matched while other songs are saved too. */
  entryId: string
}

export interface RecordingEntry {
  id: string
  artist: string
  title: string
  /** Album as the source app reported it; absent on entries made before this was recorded. */
  album?: string
  filePath: string
  albumArtFile?: string
  albumArtMime?: string
  durationSec: number
  status: 'ok' | 'skipped' | 'error'
  error?: string
  startedAt: number
  /**
   * Set when recording began this many seconds into the song, so the start is missing. Absent for
   * a song recorded from its beginning.
   */
  startedLateSec?: number
  /**
   * The song's length as the player reported it, in seconds. Absent when it didn't say (live radio,
   * some browsers) or it could not be confirmed — then the end of the song was not checked.
   */
  songDurationSec?: number
  /** Set when recording ended this many seconds before the song did. See completenessOf(). */
  endedEarlySec?: number
  /** Why it ended early: the player moved to another song, or something else stopped recording. */
  endedBy?: EndedBy
  /** The old file could not be replaced as the settings ask, so it is still there and this one has a number. */
  oldFileKept?: boolean
  /** The recording could not be cut to its song (WAV), so the file can also hold sound from before it. */
  savedUncut?: boolean
  /** For a song that could not be saved: where its whole recording is kept instead (see UnsavedRecordings). */
  keptFile?: string
}

/** How much of the song playing now has been recorded. */
export interface RecordingProgress {
  /** The id its RecordingEntry will have. It tells one recording from the next, also of the same song. */
  entryId: string
  recordedMs: number
  /** Set when recording began this far into the song, so the start is missing; otherwise 0. */
  startedLateMs: number
}

/** Where the player is in its song, asked for by the window about once a second. */
export interface Playback {
  /** Null while no player has said where it is, for example when the link to it is restarting. */
  positionMs: number | null
  /** Song length in ms; 0 when the player doesn't say. */
  durationMs: number
  /** Null while no song is being recorded (idle, a prompt, a wait, a skipped song). */
  recording: RecordingProgress | null
}

/** The song shown in the "ask" prompt. */
export interface MidSongPrompt {
  title: string
  artist: string
  /** How far into the song recording was pressed, in ms. */
  positionMs: number
  /** False when the player can't jump back, so "Restart this song" is left out. */
  canRestart: boolean
}

/**
 * What the recorder is doing beyond plain recording or idle, pushed to the window so it always
 * shows the real state:
 * - 'choosing': the prompt is up and nothing is being saved yet
 * - 'restarting': asked the player to jump to 0:00 and checking that it did
 * - 'waiting': this song is being let go; recording starts at the next song
 * - 'normal': none of those
 */
export interface RecorderPhase {
  phase: 'normal' | 'choosing' | 'restarting' | 'waiting'
  prompt?: MidSongPrompt
  /** A line to show with the phase, e.g. why a restart fell back to waiting. */
  note?: string
}

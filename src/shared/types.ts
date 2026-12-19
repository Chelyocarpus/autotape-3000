/**
 * Types shared between the main and renderer processes — the shape of data
 * that actually crosses the IPC boundary (via preload's contextBridge).
 * Defined once here and re-exported from both sides so the two processes
 * can't silently drift apart.
 */

export type MediaFormat = 'mp3' | 'wav'
export type DuplicateAction = 'skip' | 'overwrite' | 'increment'

/** What to do when recording starts while the song is already well into it (see TrackSplitter). */
export type MidSongStart = 'ask' | 'restart' | 'wait' | 'here'
/** The three answers the "ask" prompt offers. */
export type MidSongChoice = 'restart' | 'wait' | 'here'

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
}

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

/**
 * Types shared between the main and renderer processes — the shape of data
 * that actually crosses the IPC boundary (via preload's contextBridge).
 * Defined once here and re-exported from both sides so the two processes
 * can't silently drift apart.
 */

export type MediaFormat = 'mp3' | 'wav'
export type DuplicateAction = 'skip' | 'overwrite' | 'increment'

export interface GsmtcTrack {
  artist: string
  title: string
  album: string
  albumArtFile: string
  albumArtMime?: string
  sourceAppId?: string
  positionMs?: number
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
}

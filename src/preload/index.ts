import { contextBridge, ipcRenderer } from 'electron'
import type {
  AudioDevice,
  GsmtcTrack,
  SavingTrack,
  MidSongChoice,
  Playback,
  RecorderPhase,
  RecordingEntry,
  SourceSessionOption,
  UpdateInstallResult,
  UpdateOutcome,
  UpdateState,
  UserSettings
} from '../shared/types'
import type { CutClip } from '../shared/cutCalibration'

// The renderer imports `ElectronAPI` (inferred from `api` below) to type
// `window.electronAPI` — see useIpc.ts — so this object's shape is the one
// and only source of truth for what's exposed across the contextBridge.
const api = {
  // App metadata
  getAppVersion: () => ipcRenderer.invoke('app:get-version') as Promise<string>,

  // Updates. The calls start a step and return the state at that moment; the window follows
  // onUpdateState for what happens next.
  getUpdateState: () => ipcRenderer.invoke('update:get-state') as Promise<UpdateState>,
  getUpdateOutcome: () => ipcRenderer.invoke('update:get-outcome') as Promise<UpdateOutcome | null>,
  checkForUpdates: () => ipcRenderer.invoke('update:check') as Promise<UpdateState>,
  downloadUpdate: () => ipcRenderer.invoke('update:download') as Promise<UpdateState>,
  installUpdate: () => ipcRenderer.invoke('update:install') as Promise<UpdateInstallResult>,
  onUpdateState: (cb: (state: UpdateState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: UpdateState) => cb(state)
    ipcRenderer.on('update:state', handler)
    return (): void => void ipcRenderer.off('update:state', handler)
  },

  // Theme — main resolves persisted-choice-or-OS-preference before the
  // window is even created, so its initial title bar overlay never flashes
  // the wrong color. The renderer persists its choice back via saveTheme.
  getTheme: () => ipcRenderer.invoke('theme:get') as Promise<'dark' | 'light'>,
  saveTheme: (theme: 'dark' | 'light') => ipcRenderer.invoke('theme:save', theme) as Promise<void>,

  // GSMTC events (main → renderer pushes)
  onTrackChanged: (cb: (track: GsmtcTrack) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, track: GsmtcTrack) => cb(track)
    ipcRenderer.on('gsmtc:track-changed', handler)
    return (): void => void ipcRenderer.off('gsmtc:track-changed', handler)
  },

  onPlayStateChanged: (cb: (isPlaying: boolean) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, isPlaying: boolean) => cb(isPlaying)
    ipcRenderer.on('gsmtc:play-state', handler)
    return (): void => void ipcRenderer.off('gsmtc:play-state', handler)
  },

  onArtworkUpdated: (cb: (track: GsmtcTrack) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, track: GsmtcTrack) => cb(track)
    ipcRenderer.on('gsmtc:artwork-updated', handler)
    return (): void => void ipcRenderer.off('gsmtc:artwork-updated', handler)
  },

  getCurrentTrack: () => ipcRenderer.invoke('gsmtc:get-current') as Promise<GsmtcTrack>,
  getPlayback: () => ipcRenderer.invoke('gsmtc:get-playback') as Promise<Playback | null>,
  listSessions: () => ipcRenderer.invoke('gsmtc:list-sessions') as Promise<SourceSessionOption[]>,

  // Recording
  startRecording: () => ipcRenderer.invoke('recorder:start') as Promise<void>,
  // `afterTrack`: let the song being recorded finish first. Resolves 'pending' while it waits,
  // or 'stopped' once recording is off.
  stopRecording: (options?: { afterTrack?: boolean }) =>
    ipcRenderer.invoke('recorder:stop', options) as Promise<'pending' | 'stopped'>,

  // Answer the "recording started mid-song" prompt. 'stale' = the prompt was already gone.
  resolveMidSong: (choice: MidSongChoice) =>
    ipcRenderer.invoke('recorder:resolve-mid-song', choice) as Promise<'ok' | 'stale'>,

  // The prompt / restart / wait state of the recorder.
  onRecorderPhase: (cb: (phase: RecorderPhase) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, phase: RecorderPhase) => cb(phase)
    ipcRenderer.on('recorder:phase', handler)
    return (): void => void ipcRenderer.off('recorder:phase', handler)
  },

  // Recording ended on its own (a "stop after this song" request finished).
  onRecordingEnded: (cb: () => void) => {
    const handler = () => cb()
    ipcRenderer.on('recorder:ended', handler)
    return (): void => void ipcRenderer.off('recorder:ended', handler)
  },

  onRecordingStarted: (cb: (track: GsmtcTrack) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, track: GsmtcTrack) => cb(track)
    ipcRenderer.on('recorder:started', handler)
    return (): void => void ipcRenderer.off('recorder:started', handler)
  },

  onRecordingFinished: (cb: (entry: RecordingEntry) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, entry: RecordingEntry) => cb(entry)
    ipcRenderer.on('recorder:finished', handler)
    return (): void => void ipcRenderer.off('recorder:finished', handler)
  },

  onRecordingFinalizing: (cb: (track: SavingTrack) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, track: SavingTrack) => cb(track)
    ipcRenderer.on('recorder:finalizing', handler)
    return (): void => void ipcRenderer.off('recorder:finalizing', handler)
  },

  onSilenceWarning: (cb: () => void) => {
    const handler = () => cb()
    ipcRenderer.on('recorder:silence-warning', handler)
    return (): void => void ipcRenderer.off('recorder:silence-warning', handler)
  },

  onAudioDetected: (cb: () => void) => {
    const handler = () => cb()
    ipcRenderer.on('recorder:audio-detected', handler)
    return (): void => void ipcRenderer.off('recorder:audio-detected', handler)
  },

  // Settings
  getSettings: () => ipcRenderer.invoke('settings:get') as Promise<UserSettings>,
  saveSettings: (s: UserSettings) => ipcRenderer.invoke('settings:save', s) as Promise<void>,

  // The sound around the last few song changes, for setting where songs are cut
  getCutClips: () => ipcRenderer.invoke('cut-clips:list') as Promise<CutClip[]>,
  onCutClipsChanged: (cb: () => void) => {
    const handler = () => cb()
    ipcRenderer.on('cut-clips:changed', handler)
    return (): void => void ipcRenderer.off('cut-clips:changed', handler)
  },

  // Audio devices
  getAudioDevices: () => ipcRenderer.invoke('audio:devices') as Promise<AudioDevice[]>,

  // ffmpeg binary path
  detectFfmpeg: () => ipcRenderer.invoke('ffmpeg:detect') as Promise<string>,
  getFfmpegPath: () => ipcRenderer.invoke('ffmpeg:get-path') as Promise<string>,

  // File dialog
  pickOutputDir: () => ipcRenderer.invoke('dialog:pick-output-dir') as Promise<string | null>,

  // Shell
  openPath: (path: string) => ipcRenderer.invoke('shell:open-path', path) as Promise<void>,

  // Title bar overlay (native Windows min/max/close buttons)
  setTitleBarOverlay: (overlay: { color: string; symbolColor: string }) =>
    ipcRenderer.invoke('window:set-titlebar-overlay', overlay) as Promise<void>,

  // ─── Trim ──────────────────────────────────────────────────────────────
  trimApply: (filePath: string, startSec: number, endSec: number) =>
    ipcRenderer.invoke('trim:apply', filePath, startSec, endSec) as Promise<{ durationSec: number }>,

  trimHasLosslessSource: (filePath: string) =>
    ipcRenderer.invoke('trim:has-lossless-source', filePath) as Promise<boolean>,

  // Raw audio bytes for the trim preview's waveform decode (see main/index.ts
  // for why this goes over IPC instead of fetch() against autotape-audio://).
  readAudioFile: (filePath: string) =>
    ipcRenderer.invoke('audio:read-file', filePath) as Promise<Uint8Array>
}

export type ElectronAPI = typeof api

contextBridge.exposeInMainWorld('electronAPI', api)

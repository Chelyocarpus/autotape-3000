import '@testing-library/jest-dom/vitest'
import { beforeEach } from 'vitest'

// jsdom has no ResizeObserver; SongTrimModal and other components use it.
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub

// jsdom never lays elements out, so offsetHeight/clientHeight are always 0.
// @tanstack/react-virtual (RecordingLog's row virtualization) reads
// offsetHeight to size its visible window — left at 0, getVirtualItems()
// always returns empty and no rows would ever render in tests.
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, value: 600 })
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, value: 400 })

// jsdom doesn't implement 2D canvas contexts; SongTrimModal's drawWaveform()
// already no-ops when getContext() returns null, so returning null here (vs.
// jsdom's noisy "Not implemented" console error) matches what real headless
// test/CI environments without the optional `canvas` package actually get.
HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext

// The real API is injected by the preload script via contextBridge; tests run
// without Electron, so every renderer test gets a fresh no-op/resolved-promise
// stand-in it can override per-test with vi.spyOn(window.electronAPI, ...).
function makeElectronApiMock(): Window['electronAPI'] {
  return {
    getAppVersion: () => Promise.resolve('0.0.0-test'),

    getUpdateState: () => Promise.resolve({ kind: 'unsupported' as const, reason: 'test' }),
    getUpdateOutcome: () => Promise.resolve(null),
    checkForUpdates: () => Promise.resolve({ kind: 'unsupported' as const, reason: 'test' }),
    downloadUpdate: () => Promise.resolve({ kind: 'unsupported' as const, reason: 'test' }),
    installUpdate: () => Promise.resolve('not-ready' as const),
    onUpdateState: () => () => {},

    getTheme: () => Promise.resolve('dark' as const),
    saveTheme: () => Promise.resolve(),

    onTrackChanged: () => () => {},
    onPlayStateChanged: () => () => {},
    onArtworkUpdated: () => () => {},
    getCurrentTrack: () => Promise.resolve({
      artist: '', title: '', album: '', albumArtFile: '', isPlaying: false
    }),
    getPlayback: () => Promise.resolve(null),
    listSessions: () => Promise.resolve([]),

    startRecording: () => Promise.resolve(),
    stopRecording: () => Promise.resolve('stopped' as const),
    resolveMidSong: () => Promise.resolve('ok' as const),
    onRecorderPhase: () => () => {},
    onRecordingEnded: () => () => {},
    onRecordingStarted: () => () => {},
    onRecordingFinished: () => () => {},
    onRecordingFinalizing: () => () => {},
    onSilenceWarning: () => () => {},
    onAudioDetected: () => () => {},

    getSettings: () => Promise.resolve({
      outputDir: 'C:\\Music',
      format: 'mp3',
      bitrate: 320,
      deviceId: 'default',
      duplicateAction: 'increment',
      sessionFilter: 'auto',
      minSaveSeconds: 0,
      folderTemplate: '',
      ffmpegPath: '',
      midSongStart: 'ask', partialSongs: 'keep', cutAfterRanOutSec: 1.2, cutAfterByHandSec: 0.25, autoCheckUpdates: true
    }),
    saveSettings: () => Promise.resolve(),

    getCutClips: () => Promise.resolve([]),
    onCutClipsChanged: () => () => {},

    getAudioDevices: () => Promise.resolve([]),

    detectFfmpeg: () => Promise.resolve(''),
    getFfmpegPath: () => Promise.resolve(''),

    pickOutputDir: () => Promise.resolve(null),

    openPath: () => Promise.resolve(),

    setTitleBarOverlay: () => Promise.resolve(),

    trimApply: () => Promise.resolve({ durationSec: 0 }),
    trimHasLosslessSource: () => Promise.resolve(true),
    readAudioFile: () => Promise.resolve(new Uint8Array(8))
  }
}

beforeEach(() => {
  ;(window as unknown as { electronAPI: Window['electronAPI'] }).electronAPI = makeElectronApiMock()
})

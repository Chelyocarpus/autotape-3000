/**
 * A stand-in for `window.electronAPI` (the object src/preload/index.ts exposes), serving made-up
 * data. The capture host loads the real, built window against it, so the pictures show the app's
 * actual interface without a player, a recording device or a saved library.
 *
 * Every method of the real API must exist here, or the window would throw on a missing call:
 * scripts/media/media.test.mjs compares the two lists of names.
 *
 * `emit(channel, payload)` plays the part of the main process pushing an event to the window
 * (a track change, a finished recording, an update state). The channel names are the real ones.
 */

const LISTENER_CHANNELS = {
  onUpdateState: 'update:state',
  onTrackChanged: 'gsmtc:track-changed',
  onPlayStateChanged: 'gsmtc:play-state',
  onArtworkUpdated: 'gsmtc:artwork-updated',
  onRecorderPhase: 'recorder:phase',
  onRecordingEnded: 'recorder:ended',
  onRecordingStarted: 'recorder:started',
  onRecordingFinished: 'recorder:finished',
  onRecordingFinalizing: 'recorder:finalizing',
  onSilenceWarning: 'recorder:silence-warning',
  onAudioDetected: 'recorder:audio-detected',
  onCutClipsChanged: 'cut-clips:changed'
}

const playbackOf = (track) => ({ positionMs: track.positionMs ?? 0, durationMs: track.durationMs ?? 0, recording: null })

function createDemoApi({ fixtures, readAudio, theme = 'light' }) {
  const listeners = new Map()
  const state = {
    track: fixtures.nowPlaying,
    playback: playbackOf(fixtures.nowPlaying),
    update: { kind: 'up-to-date', checkedAt: fixtures.now - 60_000 },
    settings: {
      outputDir: fixtures.outputDir,
      format: 'mp3',
      bitrate: 320,
      deviceId: 'player',
      duplicateAction: 'increment',
      sessionFilter: 'auto',
      minSaveSeconds: 0,
      folderTemplate: '{artist}',
      ffmpegPath: '',
      midSongStart: 'ask',
      partialSongs: 'keep',
      cutAfterRanOutSec: 1.3,
      cutAfterByHandSec: 0.25,
      autoCheckUpdates: true
    }
  }

  function emit(channel, payload) {
    if (channel === 'gsmtc:track-changed') {
      state.track = payload
      state.playback = playbackOf(payload)
    }
    // Not a real channel: the window asks for this, so the scene says what the next answer is.
    if (channel === 'demo:playback') state.playback = { ...state.playback, ...payload }
    if (channel === 'update:state') state.update = payload
    for (const cb of listeners.get(channel) ?? []) cb(payload)
  }

  /** The on... subscriptions: register a callback for a channel, return the function that removes it. */
  const subscribe = (channel) => (cb) => {
    const set = listeners.get(channel) ?? new Set()
    set.add(cb)
    listeners.set(channel, set)
    return () => set.delete(cb)
  }

  const ok = (value) => Promise.resolve(value)
  const ffmpegPath = 'C:\\Users\\Alex\\AppData\\Local\\Autotape3000\\current\\resources\\ffmpeg\\ffmpeg.exe'

  const api = {
    getAppVersion: () => ok(fixtures.update.installedVersion),

    getUpdateState: () => ok(state.update),
    getUpdateOutcome: () => ok(null),
    checkForUpdates: () => ok(state.update),
    downloadUpdate: () => ok(state.update),
    installUpdate: () => ok('not-ready'),

    getTheme: () => ok(theme),
    saveTheme: () => ok(undefined),

    getCurrentTrack: () => ok(state.track),
    getPlayback: () => ok(state.playback),
    listSessions: () =>
      ok([
        {
          sourceAppId: 'MusicPlayer.exe',
          title: state.track.title,
          artist: state.track.artist,
          isPlaying: true,
          hasArtwork: true
        },
        { sourceAppId: 'WebBrowser.exe', title: 'Late night radio', artist: 'Browser tab', isPlaying: false, hasArtwork: false }
      ]),

    startRecording: () => ok(undefined),
    stopRecording: (options) => ok(options && options.afterTrack === true ? 'pending' : 'stopped'),
    resolveMidSong: () => ok('ok'),

    getSettings: () => ok({ ...state.settings }),
    saveSettings: (settings) => {
      state.settings = { ...settings }
      return ok(undefined)
    },

    getCutClips: () =>
      ok(fixtures.cutClips.map(({ pcmBase64, ...clip }) => ({ ...clip, pcm: new Uint8Array(Buffer.from(pcmBase64, 'base64')) }))),

    getAudioDevices: () =>
      ok([
        { id: 'player', name: 'Music player only' },
        { id: 'CABLE Output (VB-Audio Virtual Cable)', name: 'CABLE Output (VB-Audio Virtual Cable)' },
        { id: 'Stereo Mix (Realtek Audio)', name: 'Stereo Mix (Realtek Audio)' },
        { id: 'Microphone (USB Audio Device)', name: 'Microphone (USB Audio Device)' }
      ]),

    detectFfmpeg: () => ok(ffmpegPath),
    getFfmpegPath: () => ok(ffmpegPath),

    pickOutputDir: () => ok(null),
    openPath: () => ok(undefined),
    setTitleBarOverlay: () => ok(undefined),

    trimApply: (_filePath, startSec, endSec) => ok({ durationSec: Math.round(endSec - startSec) }),
    trimHasLosslessSource: () => ok(true),
    readAudioFile: () => readAudio().then((bytes) => new Uint8Array(bytes))
  }

  for (const [method, channel] of Object.entries(LISTENER_CHANNELS)) api[method] = subscribe(channel)

  return { api, emit }
}

module.exports = { createDemoApi }

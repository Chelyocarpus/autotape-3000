import { useEffect, useState, useCallback, useRef } from 'react'
import type { GsmtcTrack, UserSettings, RecordingEntry, AudioDevice, SourceSessionOption } from '../types'
import type { ElectronAPI } from '../../../preload'

// The electronAPI is injected by the preload script via contextBridge — its
// shape is defined once in preload/index.ts and imported here so the two
// can't drift apart.
declare global {
  interface Window {
    electronAPI: ElectronAPI
  }
}

/** Subscribe to GSMTC track changes from the Electron main process */
export function useGsmtcTrack(): GsmtcTrack {
  const [track, setTrack] = useState<GsmtcTrack>({
    artist: '',
    title: '',
    album: '',
    albumArtFile: '',
    isPlaying: false
  })

  useEffect(() => {
    // Fetch initial state
    window.electronAPI.getCurrentTrack().then(setTrack).catch(() => {})

    // Subscribe to updates
    const unsub = window.electronAPI.onTrackChanged(setTrack)
    const unsubPlay = window.electronAPI.onPlayStateChanged((isPlaying) => {
      setTrack((t) => ({ ...t, isPlaying }))
    })
    const unsubArt = window.electronAPI.onArtworkUpdated((track) => {
      setTrack((t) => ({ ...t, albumArtFile: track.albumArtFile, albumArtMime: track.albumArtMime }))
    })

    return () => {
      unsub()
      unsubPlay()
      unsubArt()
    }
  }, [])

  return track
}

/** Recording state */
export function useRecording(onEntry: (e: RecordingEntry) => void) {
  const [isRecording, setIsRecording] = useState(false)
  const [currentTrack, setCurrentTrack] = useState<GsmtcTrack | null>(null)
  const [elapsed, setElapsed] = useState(0)
  const [silenceWarning, setSilenceWarning] = useState(false)
  // Best-effort "a stopped recording is being written to disk" indicator — not
  // matched to a specific entry by id, just cleared on the next finish/error so
  // it can't get stuck showing if a finalize fails.
  const [finalizingTrack, setFinalizingTrack] = useState<GsmtcTrack | null>(null)
  const startTimeRef = useRef<number>(0)

  const start = useCallback(async () => {
    await window.electronAPI.startRecording()
    setIsRecording(true)
    setSilenceWarning(false)
    startTimeRef.current = Date.now()
    setElapsed(0)
  }, [])

  const stop = useCallback(async () => {
    await window.electronAPI.stopRecording()
    setIsRecording(false)
    setCurrentTrack(null)
    setElapsed(0)
    setSilenceWarning(false)
  }, [])

  useEffect(() => {
    const unsubStarted = window.electronAPI.onRecordingStarted((track) => {
      setCurrentTrack(track)
      setSilenceWarning(false)
      startTimeRef.current = Date.now()
      setElapsed(0)
    })
    const unsubFinished = window.electronAPI.onRecordingFinished((entry) => {
      setFinalizingTrack(null)
      onEntry(entry)
    })
    const unsubFinalizing = window.electronAPI.onRecordingFinalizing((track) => {
      setFinalizingTrack(track)
    })
    const unsubSilence = window.electronAPI.onSilenceWarning(() => setSilenceWarning(true))
    const unsubAudio = window.electronAPI.onAudioDetected(() => setSilenceWarning(false))
    return () => {
      unsubStarted()
      unsubFinished()
      unsubFinalizing()
      unsubSilence()
      unsubAudio()
    }
  }, [onEntry])

  // Elapsed timer — computed from wall-clock time to survive window throttling
  useEffect(() => {
    if (!isRecording) return
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - startTimeRef.current) / 1000)), 1000)
    return () => clearInterval(id)
  }, [isRecording])

  return { isRecording, currentTrack, elapsed, silenceWarning, finalizingTrack, start, stop }
}

/** Read the running app's version (from package.json via Electron) */
export function useAppVersion(): string {
  const [version, setVersion] = useState('')
  useEffect(() => {
    window.electronAPI.getAppVersion().then(setVersion).catch(() => {})
  }, [])
  return version
}

// ─── Settings store ─────────────────────────────────────────────────────────
// Settings are read from the main process over IPC. Every mount of the Settings tab (or the
// setup wizard) used to fetch them again, so each visit flashed "Loading settings…". They are now
// fetched once — prefetchSettings() runs at startup — and kept here, so any later mount has them
// on its very first render.
//
// Robustness / pitfalls guarded against:
// - One store shared by every consumer (Settings tab + setup wizard), updated in one place
//   (save), so two mounted at once can never show or write different values.
// - A slow initial fetch that finishes AFTER a save must not overwrite the newer saved value:
//   the fetch result only fills an empty cache.
// - Concurrent callers share one in-flight fetch instead of each asking the main process.
// - A failed fetch is not cached as "loaded" (nothing to fall back to — guessing defaults here
//   could later be saved over the user's real settings): the error is surfaced with a retry.
let settingsCache: UserSettings | null = null
let settingsInflight: Promise<UserSettings> | null = null
const settingsListeners = new Set<(s: UserSettings) => void>()

/** Fetch settings once (safe to call repeatedly). Resolves with the cached value if present. */
export function prefetchSettings(): Promise<UserSettings> {
  if (settingsCache) return Promise.resolve(settingsCache)
  if (!settingsInflight) {
    const run: Promise<UserSettings> = window.electronAPI
      .getSettings()
      .then((s) => {
        // A save may have landed while this was in flight; it is newer, keep it.
        if (!settingsCache) settingsCache = s
        return settingsCache
      })
      .finally(() => {
        if (settingsInflight === run) settingsInflight = null
      })
    settingsInflight = run
  }
  return settingsInflight
}

/** Drop the cached settings. For tests, so cases don't leak state into each other. */
export function resetSettingsCache(): void {
  settingsCache = null
  settingsInflight = null
  settingsListeners.clear()
}

/** Load and save settings */
export function useSettings() {
  // Starts with the cached value when there is one, so a remount never renders "no settings".
  const [settings, setSettings] = useState<UserSettings | null>(settingsCache)
  const [loadError, setLoadError] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let alive = true
    const onChange = (s: UserSettings) => {
      if (alive) setSettings(s)
    }
    settingsListeners.add(onChange)

    setLoadError(false)
    prefetchSettings()
      .then((s) => {
        if (alive) setSettings(s)
      })
      .catch(() => {
        if (alive) setLoadError(true)
      })

    return () => {
      alive = false
      settingsListeners.delete(onChange)
    }
  }, [attempt])

  const save = useCallback(async (s: UserSettings) => {
    settingsCache = s
    for (const notify of settingsListeners) notify(s)
    await window.electronAPI.saveSettings(s)
  }, [])

  const retry = useCallback(() => setAttempt((n) => n + 1), [])

  return { settings, save, loadError, retry }
}

/** Load audio devices list */
export function useAudioDevices(): AudioDevice[] {
  const [devices, setDevices] = useState<AudioDevice[]>([])
  useEffect(() => {
    window.electronAPI.getAudioDevices().then(setDevices).catch(() => {})
  }, [])
  return devices
}

/** Load available source sessions from GSMTC */
export function useSourceSessions(): SourceSessionOption[] {
  const [sessions, setSessions] = useState<SourceSessionOption[]>([])

  useEffect(() => {
    let mounted = true
    const load = () => {
      window.electronAPI.listSessions().then((items) => {
        if (mounted) setSessions(items)
      }).catch(() => {})
    }

    load()
    const id = setInterval(load, 2000)
    return () => {
      mounted = false
      clearInterval(id)
    }
  }, [])

  return sessions
}

/** Read the currently resolved ffmpeg path and provide a callback to auto-detect */
export function useFfmpegPath() {
  const [resolvedPath, setResolvedPath] = useState<string>('')
  const [detecting, setDetecting] = useState(false)

  useEffect(() => {
    window.electronAPI.getFfmpegPath().then(setResolvedPath).catch(() => {})
  }, [])

  const detect = useCallback(async () => {
    setDetecting(true)
    try {
      const path = await window.electronAPI.detectFfmpeg()
      setResolvedPath(path)
      return path
    } finally {
      setDetecting(false)
    }
  }, [])

  return { resolvedPath, detecting, detect }
}

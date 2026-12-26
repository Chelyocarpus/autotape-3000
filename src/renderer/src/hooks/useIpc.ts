import { useEffect, useState, useCallback, useRef } from 'react'
import type {
  GsmtcTrack,
  UserSettings,
  RecordingEntry,
  SavingTrack,
  AudioDevice,
  SourceSessionOption,
  MidSongChoice,
  RecorderPhase,
  UpdateState,
  UpdateOutcome
} from '../types'
import type { ElectronAPI } from '../../../preload'
import type { CutClip } from '../../../shared/cutCalibration'
import { AUTO_DEVICE_ID, PLAYER_DEVICE_ID, PLAYER_DEVICE_NAME } from '../../../shared/audioDevice'
import { describeError } from '../../../shared/errors'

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
  // What the recorder is doing besides recording: the mid-song prompt, a restart, a wait. Pushed by
  // the main process, so the window shows the real state rather than a guess.
  const [phase, setPhase] = useState<RecorderPhase>({ phase: 'normal' })
  // A first click on Stop is waiting for the current song to finish; a second click stops now.
  const [stopPending, setStopPendingState] = useState(false)
  // The same value, readable by a click handler that React has not re-rendered yet (see stop()).
  const stopPendingRef = useRef(false)
  const setStopPending = useCallback((value: boolean) => {
    stopPendingRef.current = value
    setStopPendingState(value)
  }, [])
  // Best-effort "a stopped recording is being written to disk" indicator — not
  // matched to a specific entry by id, just cleared on the next finish/error so
  // it can't get stuck showing if a finalize fails.
  // Songs being written to disk, oldest first. Saves overlap when a short song follows a long one.
  const [finalizingTracks, setFinalizingTracks] = useState<SavingTrack[]>([])
  const startTimeRef = useRef<number>(0)
  // Set synchronously (state would lag a render behind a fast second click) while a start or stop
  // request is in flight.
  const busyRef = useRef(false)

  // A failed start/stop is shown as an error row in the recordings list: it is the one place that
  // is already announced to screen readers and that the user is looking at.
  const reportFailure = useCallback(
    (what: string, err: unknown) => {
      onEntry({
        id: `local-${Date.now()}`,
        artist: '',
        title: what,
        filePath: '',
        durationSec: 0,
        status: 'error',
        error: describeError(err),
        startedAt: Date.now()
      })
    },
    [onEntry]
  )

  /**
   * Start or stop recording.
   *
   * Robustness / pitfalls guarded against:
   * - A second click while the first request is pending (start waits on the ffmpeg probe): ignored,
   *   so only one request is sent and the button can't flip the state twice.
   * - A rejected request: the busy flag is released in `finally` so the user can retry, the UI
   *   state stays what it was (recording only flips after the main process says so), and the
   *   failure is shown instead of being an unhandled rejection.
   */
  const start = useCallback(async () => {
    if (busyRef.current) return
    busyRef.current = true
    try {
      await window.electronAPI.startRecording()
      setIsRecording(true)
      setStopPending(false)
      setSilenceWarning(false)
      startTimeRef.current = Date.now()
      setElapsed(0)
    } catch (err) {
      reportFailure('Couldn’t start recording', err)
    } finally {
      busyRef.current = false
    }
  }, [reportFailure, setStopPending])

  /**
   * Stop recording, in two steps: the first click lets the song being recorded finish (and be
   * saved) before recording stops; a second click, while that is waiting, stops right away.
   *
   * Robustness / pitfalls guarded against:
   * - Same as start(): a click while a request is pending is ignored, and a rejected request frees
   *   the busy flag and is reported instead of leaving the button stuck.
   * - Believing a wait that never started: the "waiting" state is only entered when the main
   *   process answers 'pending'. Any other answer (nothing was being recorded, so it stopped at
   *   once) goes straight to idle.
   * - A rejected stop-now keeps the waiting state, so the second click can be tried again.
   * - A second click before React has re-rendered with the new waiting state: the mode is read from
   *   a ref that is updated at the same moment as the state, so it can't send "after the song"
   *   again and waste the click.
   */
  const stop = useCallback(async () => {
    if (busyRef.current) return
    busyRef.current = true
    try {
      const result = stopPendingRef.current
        ? await window.electronAPI.stopRecording()
        : await window.electronAPI.stopRecording({ afterTrack: true })
      if (result === 'pending') {
        setStopPending(true)
        return
      }
      setIsRecording(false)
      setStopPending(false)
      setCurrentTrack(null)
      setElapsed(0)
      setSilenceWarning(false)
      setPhase({ phase: 'normal' })
    } catch (err) {
      reportFailure('Couldn’t stop recording', err)
    } finally {
      busyRef.current = false
    }
  }, [reportFailure, setStopPending])

  /**
   * Answer the "recording started mid-song" prompt.
   *
   * Robustness / pitfalls guarded against:
   * - A second click while the answer is in flight: ignored (the same busy flag as start/stop), so
   *   one answer is sent.
   * - A prompt that is already gone ('stale': the song changed, the music paused): nothing to do;
   *   the phase the main process pushes is what the window follows, not this reply.
   * - A rejected request: reported in the list like a failed start, and the prompt stays up so the
   *   user can answer again.
   */
  const chooseMidSong = useCallback(
    async (choice: MidSongChoice) => {
      if (busyRef.current) return
      busyRef.current = true
      try {
        await window.electronAPI.resolveMidSong(choice)
      } catch (err) {
        reportFailure('Couldn’t apply that choice', err)
      } finally {
        busyRef.current = false
      }
    },
    [reportFailure]
  )

  useEffect(() => {
    const unsubPhase = window.electronAPI.onRecorderPhase((next) => {
      setPhase(next)
      // No song is being recorded in any phase but 'normal' (a prompt, a wait, or a recorder that
      // stopped): a "no sound is coming in" warning raised before then is about a recording that is
      // gone, and the dialog for it would say "Recording".
      if (next.phase !== 'normal') setSilenceWarning(false)
    })
    const unsubStarted = window.electronAPI.onRecordingStarted((track) => {
      setCurrentTrack(track)
      setSilenceWarning(false)
      startTimeRef.current = Date.now()
      setElapsed(0)
    })
    const unsubFinished = window.electronAPI.onRecordingFinished((entry) => {
      // Only this song: another one may still be saving.
      setFinalizingTracks((prev) => prev.filter((t) => t.entryId !== entry.id))
      onEntry(entry)
    })
    const unsubFinalizing = window.electronAPI.onRecordingFinalizing((track) => {
      setFinalizingTracks((prev) => [...prev.filter((t) => t.entryId !== track.entryId), track])
    })
    // The song finished while a stop was waiting for it: recording is off, back to idle.
    const unsubEnded = window.electronAPI.onRecordingEnded(() => {
      setIsRecording(false)
      setStopPending(false)
      setCurrentTrack(null)
      setElapsed(0)
      setSilenceWarning(false)
      setPhase({ phase: 'normal' })
    })
    const unsubSilence = window.electronAPI.onSilenceWarning(() => setSilenceWarning(true))
    const unsubAudio = window.electronAPI.onAudioDetected(() => setSilenceWarning(false))
    return () => {
      unsubPhase()
      unsubStarted()
      unsubFinished()
      unsubFinalizing()
      unsubEnded()
      unsubSilence()
      unsubAudio()
    }
  }, [onEntry, setStopPending])

  // Elapsed timer — computed from wall-clock time to survive window throttling
  useEffect(() => {
    if (!isRecording) return
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - startTimeRef.current) / 1000)), 1000)
    return () => clearInterval(id)
  }, [isRecording])

  return {
    isRecording,
    stopPending: isRecording && stopPending,
    // Only meaningful while recording; a stale phase can't show on an idle button.
    phase: isRecording ? phase : ({ phase: 'normal' } as RecorderPhase),
    currentTrack,
    elapsed,
    silenceWarning,
    finalizingTracks,
    start,
    stop,
    chooseMidSong
  }
}

/** Read the running app's version (from package.json via Electron) */
export function useAppVersion(): string {
  const [version, setVersion] = useState('')
  useEffect(() => {
    window.electronAPI.getAppVersion().then(setVersion).catch(() => {})
  }, [])
  return version
}

/**
 * The app's update state, kept current by pushes from the main process.
 *
 * Robustness / pitfalls guarded against:
 * - A stale first answer overwriting a newer push: the window subscribes first and the fetched state
 *   only fills in when no push has arrived yet.
 * - Updating an unmounted panel: both the subscription and the fetch are dropped on unmount.
 */
export function useUpdates(): { state: UpdateState | null; outcome: UpdateOutcome | null } {
  const [state, setState] = useState<UpdateState | null>(null)
  const [outcome, setOutcome] = useState<UpdateOutcome | null>(null)
  useEffect(() => {
    let live = true
    const off = window.electronAPI.onUpdateState((s) => {
      if (live) setState(s)
    })
    window.electronAPI.getUpdateState().then((s) => live && setState((prev) => prev ?? s)).catch(() => {})
    window.electronAPI.getUpdateOutcome().then((o) => live && setOutcome(o)).catch(() => {})
    return () => {
      live = false
      off()
    }
  }, [])
  return { state, outcome }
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

  /**
   * Save settings: show the new value at once, then ask the main process to persist it.
   *
   * Robustness / pitfalls guarded against:
   * - A save that fails looking like it worked: the shared value is put back (and every consumer
   *   told) when the main process rejects, and the error is rethrown so the caller can say so.
   *   Otherwise a later Settings visit would show a value the disk never got.
   * - A newer save landing meanwhile: the rollback only happens if this save's value is still the
   *   shared one, so a failure of an older save can't undo a newer, successful one.
   * - Nothing to roll back to (settings were never loaded): the cache is cleared rather than
   *   notifying listeners with null, and the next mount fetches again.
   */
  const save = useCallback(async (s: UserSettings) => {
    const previous = settingsCache
    settingsCache = s
    for (const notify of settingsListeners) notify(s)
    try {
      await window.electronAPI.saveSettings(s)
    } catch (err) {
      if (settingsCache === s) {
        // A copy, not `previous` itself: React may batch "new value" and "old value" into one
        // render, and putting back the very same object would then look like no change at all,
        // leaving a screen on the value that was never stored.
        const restored = previous ? { ...previous } : null
        settingsCache = restored
        if (restored) for (const notify of settingsListeners) notify(restored)
      }
      throw err
    }
  }, [])

  const retry = useCallback(() => setAttempt((n) => n + 1), [])

  return { settings, save, loadError, retry }
}

/** The sound around the last few song changes, kept up to date while the caller is on screen. */
export function useCutClips(): { clips: CutClip[]; loading: boolean; failed: boolean } {
  const [state, setState] = useState<{ clips: CutClip[]; loading: boolean; failed: boolean }>({ clips: [], loading: true, failed: false })
  useEffect(() => {
    let latest = 0
    const load = (): void => {
      // Two changes close together: only the answer to the newest question counts.
      const mine = ++latest
      window.electronAPI.getCutClips().then(
        (clips) => {
          if (mine === latest) setState({ clips, loading: false, failed: false })
        },
        () => {
          if (mine === latest) setState((s) => ({ ...s, loading: false, failed: true }))
        }
      )
    }
    const unsubscribe = window.electronAPI.onCutClipsChanged(load)
    load()
    return () => {
      latest = -1
      unsubscribe()
    }
  }, [])
  return state
}

/**
 * Stands in for the list when asking for it failed: these need no list, and the status says why. Whether
 * this PC can record the player alone isn't known here, so that is only offered when it is the setting.
 */
async function unreadDevices(): Promise<AudioDevice[]> {
  const deviceId = await window.electronAPI.getSettings().then((s) => s.deviceId).catch(() => null)
  return [
    ...(deviceId === PLAYER_DEVICE_ID ? [{ id: PLAYER_DEVICE_ID, name: PLAYER_DEVICE_NAME }] : []),
    { id: AUTO_DEVICE_ID, name: 'Automatic (your devices couldn’t be read)', listing: 'failed' }
  ]
}

/** Load audio devices list. It is empty only while it is loading. */
export function useAudioDevices(): AudioDevice[] {
  const [devices, setDevices] = useState<AudioDevice[]>([])
  useEffect(() => {
    window.electronAPI.getAudioDevices().catch(unreadDevices).then(setDevices)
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

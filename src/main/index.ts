import { app, shell, BrowserWindow, ipcMain, dialog, protocol, net, screen, nativeTheme, Notification } from 'electron'
import type { IpcMainInvokeEvent } from 'electron'
import type { Playback } from '../shared/types'
import { join, dirname, extname, resolve, sep } from 'path'
import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'fs'
import { readFile } from 'fs/promises'
import { pathToFileURL } from 'url'
import { release, tmpdir } from 'os'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { GithubSource, UpdateManager, VelopackApp } from 'velopack'
import { GsmtcService } from './services/GsmtcService'
import { UpdateService } from './services/UpdateService'
import { TrackSplitter } from './services/TrackSplitter'
import { CutClips } from './services/CutClips'
import { AudioRecorder } from './services/AudioRecorder'
import { SongFiles } from './services/SongFiles'
import { UnsavedRecordings } from './services/UnsavedRecordings'
import { finishBeforeQuit } from './services/quitWait'
import { trimSong } from './services/SongTrim'
import { AUDIO_FORMATS } from '../shared/audioFormats'
import { LosslessSourceCache, markKept, sweepOrphanedLosslessSources } from './services/LosslessSourceCache'
import { startArtworkTempCleanup } from './services/ArtworkTempCleanup'
import { listAudioDevices } from './services/AudioDevices'
import { loadSettings, saveSettings } from './services/SettingsStore'
import { setFfmpegOverride, redetectFfmpegPath, resolveFfmpegPath } from './services/FfmpegResolver'
import { loadTheme, saveTheme, type Theme } from './services/ThemeStore'
import { sanitizeSettings } from './services/settingsValidation'
import { flushLog, initLogFile, log, logDebug, logError, logWarn, setLogLevel } from './services/log'
import { isKnownRecording, registerRecording } from './services/RecordingRegistry'
import {
  assertValidTrimRange,
  isSafeExternalUrl,
  isTrustedSender,
  type TrustedFrames
} from './services/security'
import { isAbsoluteWindowsPath } from '../shared/paths'
import { canCapturePlayer } from './services/PlayerHelper'
import { AUTO_DEVICE_ID, PLAYER_DEVICE_ID } from '../shared/audioDevice'
import { fitWindowSize, MIN_WINDOW_HEIGHT } from './windowSize'
import { resolvePortableDataDir } from './portableData'

// Velopack's startup hook. It must run before anything else: when the installer or the updater
// starts this exe to install, update or uninstall, it does that work here and exits. In a normal
// start (and in `pnpm dev`, which was not installed by Velopack) it returns and does nothing.
// Its log lines are delivered later on the event loop, so they reach the log file set up below.
// Updating is not worth a failed start: if Velopack's native module can't load (for example a
// security tool removed it), the app starts anyway and Settings → App says updates are off.
try {
  VelopackApp.build()
    .setLogger((level, msg) => {
      if (level === 'warn' || level === 'error') logWarn(`[Velopack] ${msg}`)
      else logDebug(`[Velopack] ${msg}`)
    })
    // A downloaded update is installed only when the user presses "Restart to update", never by a
    // later start on its own.
    .setAutoApplyOnStartup(false)
    .run()
} catch (err) {
  logWarn('[Velopack] The startup hook failed; updates are off for this run', err)
}

// Must be called before app.whenReady() — marks the scheme as safe for fetch() in the renderer.
protocol.registerSchemesAsPrivileged([
  { scheme: 'autotape-audio', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }
])

// ─── Logging ───────────────────────────────────────────────────────────────
// Set up before anything else can fail, so a startup crash is in the file too. The packaged app
// has no console, so this file (<userData>\logs\autotape.log) is where a bug report starts.
setLogLevel(is.dev ? 'debug' : 'info')

/** Where updates come from: the GitHub releases of this repository. */
const RELEASES_URL = 'https://github.com/Chelyocarpus/autotape-3000'

/** A Velopack manager for this copy. Throws when it was not installed by Velopack (dev run, old installer). */
function createUpdateManager(): UpdateManager {
  // Never go to a lower version: a retracted release must not push users backwards.
  return new UpdateManager(new GithubSource(RELEASES_URL), { AllowVersionDowngrade: false, MaximumDeltasBeforeFallback: 10 })
}

/**
 * The folder holding the portable download (the one with Update.exe), or undefined when this is
 * not a portable copy. The app runs from `<root>\current\`, which an update replaces, so data kept
 * there would be lost: it goes beside it, in `<root>`.
 */
function velopackPortableRoot(): string | undefined {
  try {
    return createUpdateManager().isPortable() ? dirname(dirname(process.execPath)) : undefined
  } catch {
    return undefined // not installed by Velopack: keep Electron's default data folder
  }
}

// Portable build: keep settings, logs and browser data in a folder next to the exe instead of
// %APPDATA%. This must run before the first app.getPath('userData') (the log file just below) and
// before the app is ready, or part of the data lands in the default folder.
const portableData = resolvePortableDataDir(
  { PORTABLE_EXECUTABLE_DIR: velopackPortableRoot() },
  { mkdirSync, writeFileSync, unlinkSync },
  process.pid
)
if (portableData.kind === 'portable') {
  app.setPath('userData', portableData.dir)
  app.setPath('sessionData', join(portableData.dir, 'session'))
}

initLogFile(join(app.getPath('userData'), 'logs'))
log(
  `[App] Autotape 3000 v${app.getVersion()} starting (electron ${process.versions.electron}, ` +
    `Windows ${release()}, ${is.dev ? 'dev' : 'packaged'})`
)
if (portableData.kind === 'portable') log(`[App] Portable mode: data is stored in ${portableData.dir}`)
else if (portableData.kind === 'fallback') {
  logWarn(`[App] Portable mode off, using the default data folder: ${portableData.reason}`)
}

// "Monitor" only observes: Electron's own crash dialog and exit behaviour stay as they were.
process.on('uncaughtExceptionMonitor', (err, origin) => {
  logError(`[App] Uncaught exception (${origin})`, err)
  flushLog()
})
process.on('unhandledRejection', (reason) => {
  logError('[App] Unhandled promise rejection', reason)
})
app.on('render-process-gone', (_event, _webContents, details) => {
  logError(`[App] Window process gone: ${details.reason} (exit code ${details.exitCode})`)
  flushLog()
})
app.on('child-process-gone', (_event, details) => {
  logError(`[App] ${details.type} process gone: ${details.reason} (exit code ${details.exitCode})`)
  flushLog()
})

let mainWindow: BrowserWindow | null = null
let _flushWindowState: (() => void) | null = null
const gsmtcService = new GsmtcService()
/** Shared, so a save and a trim of the same song never run at once. */
const songFiles = new SongFiles()
/** Where the recording of a song goes that could not be saved. In portable mode this is next to the exe. */
const unsavedRecordings = new UnsavedRecordings(join(app.getPath('userData'), 'unsaved'))
const trackSplitter = new TrackSplitter(gsmtcService, songFiles, (wavPath, song) => unsavedRecordings.keep(wavPath, song))
/** A song or a trim is being written, or recording is on: the app must not quit now. */
const isBusy = (): boolean => trackSplitter.isBusy || songFiles.isTrimming
const cutClips = new CutClips()

const updateService = new UpdateService({
  createManager: createUpdateManager,
  currentVersion: app.getVersion(),
  isBusy,
  quit: () => app.quit(),
  pending: {
    read: () => {
      const file = join(app.getPath('userData'), 'update-pending.json')
      return existsSync(file) ? readFileSync(file, 'utf-8') : null
    },
    write: (text) => writeFileSync(join(app.getPath('userData'), 'update-pending.json'), text, 'utf-8'),
    remove: () => {
      const file = join(app.getPath('userData'), 'update-pending.json')
      if (existsSync(file)) unlinkSync(file)
    }
  }
})

// ─── Window state persistence ──────────────────────────────────────────────

interface WindowState {
  x?: number
  y?: number
  width: number
  height: number
  isMaximized: boolean
}

const DEFAULT_WINDOW_STATE: WindowState = {
  width: 860,
  height: MIN_WINDOW_HEIGHT,
  isMaximized: false
}

function windowStatePath(): string {
  const dir = app.getPath('userData')
  mkdirSync(dir, { recursive: true })
  return join(dir, 'window-state.json')
}

function loadWindowState(): WindowState {
  const p = windowStatePath()
  if (!existsSync(p)) return { ...DEFAULT_WINDOW_STATE }
  try {
    const raw = readFileSync(p, 'utf-8')
    const parsed = JSON.parse(raw) as Partial<WindowState>
    // Sizes are fitted to the display in createWindow (fitWindowSize), not here.
    return { ...DEFAULT_WINDOW_STATE, ...parsed }
  } catch {
    return { ...DEFAULT_WINDOW_STATE }
  }
}

function saveWindowState(state: WindowState): void {
  writeFileSync(windowStatePath(), JSON.stringify(state, null, 2), 'utf-8')
}

/**
 * Check whether a rectangle is at least partially visible on any connected display.
 * Prevents the window from opening off-screen when a monitor is disconnected.
 */
function boundsAreVisible(x: number, y: number, width: number, height: number): boolean {
  // Require at least a 100×100 px sliver to be visible
  const MIN_VISIBLE = 100
  return screen.getAllDisplays().some((display) => {
    const { x: dx, y: dy, width: dw, height: dh } = display.bounds
    const overlapX = Math.max(0, Math.min(x + width, dx + dw) - Math.max(x, dx))
    const overlapY = Math.max(0, Math.min(y + height, dy + dh) - Math.max(y, dy))
    return overlapX >= MIN_VISIBLE && overlapY >= MIN_VISIBLE
  })
}

/**
 * Wire up window move/resize/maximize listeners with debounced persistence.
 * Returns a cleanup function that flushes the final state synchronously
 * (call on app quit while the window still exists).
 */
function trackWindowState(win: BrowserWindow): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null

  const persist = (): void => {
    if (!win || win.isDestroyed()) return
    const isMaximized = win.isMaximized()
    // When maximized, save the normal (unmaximized) bounds so we can restore
    // that size on next launch even if the user quits while maximized.
    const bounds = isMaximized ? win.getNormalBounds() : win.getBounds()
    saveWindowState({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      isMaximized
    })
  }

  // Debounced persist — fires 300ms after the last resize/move event stops
  const debouncedPersist = (): void => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(persist, 300)
  }

  win.on('resize', debouncedPersist)
  win.on('move', debouncedPersist)

  // Maximize/unmaximize: persist immediately so the flag is always in sync
  win.on('maximize', () => persist())
  win.on('unmaximize', () => persist())

  // Return a cleanup that does a final synchronous save
  return () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    persist()
  }
}

/**
 * Confines `autotape-art://` and `autotape-audio://` requests to os.tmpdir(),
 * the only place their source paths (GSMTC-extracted album art, in-progress
 * recording WAVs) are ever legitimately written.
 *
 * Robustness / pitfalls guarded against:
 * - Path traversal / arbitrary-file-read: a compromised renderer controls the
 *   `path` query param directly (it's not restricted by contextIsolation), so
 *   this must reject anything outside the temp dir rather than trust the caller.
 * - Prefix bypass: comparing raw strings would let a sibling directory like
 *   `${tmpdir()}-evil` pass a naive `startsWith(tmpdir())` check, so the temp
 *   dir is compared with a trailing separator appended.
 * - `..` segments and relative paths: resolved via `resolve()` before compare,
 *   so `<tmpdir>/../secret` normalizes to outside the allowed root and is caught.
 * - Case-insensitive filesystems (Windows/macOS default): compare lower-cased.
 */
const TEMP_DIR_WITH_SEP = resolve(tmpdir()).toLowerCase() + sep

function isWithinTempDir(filePath: string): boolean {
  const resolvedWithSep = resolve(filePath).toLowerCase() + sep
  return resolvedWithSep.startsWith(TEMP_DIR_WITH_SEP)
}

function registerArtProtocol(): void {
  protocol.handle('autotape-art', async (request) => {
    try {
      const url = new URL(request.url)
      const filePathParam = url.searchParams.get('path')
      if (!filePathParam) {
        return new Response('Missing path', { status: 400 })
      }
      if (!isWithinTempDir(filePathParam)) {
        logWarn(`[ArtProtocol] Rejected path outside temp dir: ${filePathParam}`)
        return new Response('Forbidden', { status: 403 })
      }

      const fileUrl = pathToFileURL(filePathParam).toString()
      return net.fetch(fileUrl)
    } catch (error) {
      logError('[ArtProtocol] Failed to serve album art', error)
      return new Response('Failed to load art', { status: 500 })
    }
  })

  // Serve local audio files for the trim preview modal
  protocol.handle('autotape-audio', async (request) => {
    try {
      const url = new URL(request.url)
      const filePathParam = url.searchParams.get('path')
      if (!filePathParam) {
        return new Response('Missing path', { status: 400 })
      }
      if (!isWithinTempDir(filePathParam)) {
        logWarn(`[AudioProtocol] Rejected path outside temp dir: ${filePathParam}`)
        return new Response('Forbidden', { status: 403 })
      }
      const fileUrl = pathToFileURL(filePathParam).toString()
      return net.fetch(fileUrl, { headers: request.headers })
    } catch (error) {
      logError('[AudioProtocol] Failed to serve audio', error)
      return new Response('Failed to load audio', { status: 500 })
    }
  })
}

// ─── Theme / title bar overlay colors ──────────────────────────────────────
// Mirrors the color pairs App.tsx uses for the in-page theme toggle, so the
// native title bar buttons never visibly mismatch the rest of the UI.
const TITLEBAR_OVERLAY: Record<Theme, { color: string; symbolColor: string }> = {
  dark: { color: '#120d0a', symbolColor: '#c2ae9b' },
  light: { color: '#f3ebe2', symbolColor: '#664f42' }
}

/** The user's last explicitly-chosen theme, falling back to the OS preference. */
function resolveInitialTheme(): Theme {
  return loadTheme() ?? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
}

function createWindow(): void {
  const savedState = loadWindowState()
  const initialTheme = resolveInitialTheme()

  // Only restore position if the saved x/y are real numbers and the bounds are still visible
  // on a display. The size is first checked against the plain minimums, then fitted to the
  // display the window will open on (its usable height may be below the 600px minimum).
  const savedPos =
    Number.isFinite(savedState.x) && Number.isFinite(savedState.y)
      ? { x: savedState.x as number, y: savedState.y as number }
      : null
  const plainSize = fitWindowSize(savedState.width, savedState.height, DEFAULT_WINDOW_STATE, null)
  const hasValidPosition =
    savedPos !== null && boundsAreVisible(savedPos.x, savedPos.y, plainSize.width, plainSize.height)
  const display =
    hasValidPosition && savedPos
      ? screen.getDisplayMatching({ ...savedPos, width: plainSize.width, height: plainSize.height })
      : screen.getPrimaryDisplay()
  const size = fitWindowSize(savedState.width, savedState.height, DEFAULT_WINDOW_STATE, display.workArea)

  mainWindow = new BrowserWindow({
    ...(hasValidPosition && savedPos ? savedPos : {}),
    width: size.width,
    height: size.height,
    minWidth: size.minWidth,
    minHeight: size.minHeight,
    show: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      ...TITLEBAR_OVERLAY[initialTheme],
      height: 32
    },
    autoHideMenuBar: true,
    icon: join(__dirname, '../../resources/icon.png'),
    backgroundColor: TITLEBAR_OVERLAY[initialTheme].color,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  // Restore maximized state after the window is ready (avoids visual flicker)
  if (savedState.isMaximized) {
    mainWindow.once('ready-to-show', () => {
      mainWindow?.maximize()
    })
  }

  mainWindow.on('ready-to-show', () => {
    mainWindow!.show()
  })

  mainWindow.on('closed', () => {
    // Flush final window state before the window object is destroyed
    if (_flushWindowState) {
      _flushWindowState()
      _flushWindowState = null
    }
    mainWindow = null
  })

  // Links open in the default browser, never in a new app window — and only plain web links:
  // openExternal launches whatever handles a URL's scheme (file:, ms-msdt:, custom handlers).
  mainWindow.webContents.setWindowOpenHandler((details) => {
    if (isSafeExternalUrl(details.url)) {
      void shell.openExternal(details.url)
    } else {
      logWarn(`[Window] Refused to open a non-web link: ${details.url.slice(0, 200)}`)
    }
    return { action: 'deny' }
  })

  // The window's own errors and warnings (failed saves, React crashes) end up in the log file
  // too; a packaged build has no dev tools open to show them. Plain info/debug output stays out.
  mainWindow.webContents.on('console-message', (details) => {
    if (details.level !== 'error' && details.level !== 'warning') return
    const where = details.sourceId ? ` (${details.sourceId.split(/[\\/]/).pop()}:${details.lineNumber})` : ''
    const text = `[Window] ${details.message}${where}`
    if (details.level === 'error') logError(text)
    else logWarn(text)
  })
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    // -3 is a navigation that was cancelled on purpose (ERR_ABORTED), not a failure.
    if (errorCode === -3) return
    logError(`[Window] Failed to load ${isMainFrame ? 'the app page' : 'a frame'}: ${errorDescription} (${errorCode}) ${validatedURL}`)
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

// ─── GSMTC event wiring ────────────────────────────────────────────────────
function wireGsmtc(): void {
  gsmtcService.on('trackChanged', (oldTrack, newTrack) => {
    mainWindow?.webContents.send('gsmtc:track-changed', newTrack)
    // Also push old track for debugging
    void oldTrack
  })

  // After a position-reset sentinel (empty title) the real title/artist arrives as
  // trackMetadataUpdated, not trackChanged. Forward it on the same channel so the
  // renderer replaces the sentinel instead of staying on "Nothing playing".
  gsmtcService.on('trackMetadataUpdated', (track) => {
    mainWindow?.webContents.send('gsmtc:track-changed', track)
  })

  // While GsmtcService waits to see whether the metadata changes (a repeated song never changes
  // it), it sends the unchanged title for display only. The recorder does not listen to this.
  gsmtcService.on('trackDisplayUpdated', (track) => {
    mainWindow?.webContents.send('gsmtc:track-changed', track)
  })

  gsmtcService.on('playStateChanged', (isPlaying) => {
    mainWindow?.webContents.send('gsmtc:play-state', isPlaying)
  })

  gsmtcService.on('artworkUpdated', (track) => {
    mainWindow?.webContents.send('gsmtc:artwork-updated', track)
  })

  gsmtcService.on('error', (err) => {
    if (gsmtcService.isFailed) {
      logError('[GSMTC] permanently stopped', err)
    } else {
      logWarn('[GSMTC] error', err)
    }
  })
}

// ─── TrackSplitter event wiring ────────────────────────────────────────────
function wireSplitter(): void {
  trackSplitter.on('recordingStarted', (track) => {
    mainWindow?.webContents.send('recorder:started', track)
  })

  trackSplitter.on('recordingFinished', (entry) => {
    // Registered before the renderer hears about it, so the file is already trimmable by the time
    // its row appears. Only files this app saved can later be trimmed or read over IPC.
    if (entry.status === 'ok' && entry.filePath) registerRecording(entry.filePath)
    mainWindow?.webContents.send('recorder:finished', entry)
  })

  // The prompt / restart / wait state, so the window always shows what the recorder is doing.
  trackSplitter.on('phaseChanged', (phase) => {
    mainWindow?.webContents.send('recorder:phase', phase)
  })

  trackSplitter.on('recordingFinalizing', (track) => {
    mainWindow?.webContents.send('recorder:finalizing', track)
  })

  // A "stop after this song" request finished by itself — the window needs to go back to idle.
  trackSplitter.on('sessionEnded', () => {
    mainWindow?.webContents.send('recorder:ended')
  })

  trackSplitter.on('error', (err) => {
    logError('[Splitter] error', err)
  })

  trackSplitter.on('songSwitched', (change) => void cutClips.capture(change))
  cutClips.on('changed', () => {
    mainWindow?.webContents.send('cut-clips:changed')
  })

  trackSplitter.on('silenceWarning', () => {
    mainWindow?.webContents.send('recorder:silence-warning')

    // The in-app modal is invisible if the user is tabbed away — pair it with
    // a native toast and a taskbar flash so the warning isn't silent too.
    if (mainWindow && !mainWindow.isFocused()) {
      mainWindow.flashFrame(true)
    }

    if (Notification.isSupported()) {
      new Notification({
        title: 'Autotape 3000',
        body: 'No audio detected — the current recording may be silent.',
        icon: join(__dirname, '../../resources/icon.png')
      }).show()
    }
  })

  trackSplitter.on('audioDetected', () => {
    mainWindow?.webContents.send('recorder:audio-detected')
    mainWindow?.flashFrame(false)
  })
}

// ─── IPC handlers ──────────────────────────────────────────────────────────

/** What counts as "the app's own page" for an IPC sender: the dev server, or the bundled index.html. */
function trustedFrames(): TrustedFrames {
  return {
    devOrigin: is.dev ? process.env['ELECTRON_RENDERER_URL'] : undefined,
    indexFileUrl: pathToFileURL(join(__dirname, '../renderer/index.html')).href
  }
}

/**
 * ipcMain.handle, but the handler only runs for messages from the main window's own page.
 *
 * Robustness / pitfalls guarded against:
 * - A handler reachable from some other web contents or frame (a child window, a page the window
 *   was navigated to): every channel is registered through here, so none can be forgotten.
 * - Silent failure: a rejected call throws (the renderer's invoke() rejects) and is logged once,
 *   here, with the channel name and the original error (so handlers don't each need to log).
 * - Logging breaking the call: logging never throws, and the original error is rethrown unchanged.
 */
function handleTrusted(
  channel: string,
  // Handlers declare their own argument types; they are validated at runtime below, since
  // TypeScript types don't exist across the IPC boundary.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  listener: (event: IpcMainInvokeEvent, ...args: any[]) => unknown
): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isTrustedSender(event, mainWindow, trustedFrames())) {
      logWarn(`[IPC] Rejected "${channel}" from an untrusted sender: ${event.senderFrame?.url}`)
      throw new Error(`Rejected IPC call "${channel}" from an untrusted sender`)
    }
    const logFailure = (err: unknown): never => {
      logError(`[IPC] "${channel}" failed`, err)
      throw err
    }
    try {
      const result = listener(event, ...args)
      return result instanceof Promise ? result.catch(logFailure) : result
    } catch (err) {
      return logFailure(err)
    }
  })
}

function registerIpcHandlers(): void {
  // App metadata
  handleTrusted('app:get-version', () => app.getVersion())

  // Updates. The window shows `update:state` pushes; these calls only start a step and return the
  // state at that moment, so a long download never holds an IPC call open.
  handleTrusted('update:get-state', () => updateService.state)
  handleTrusted('update:get-outcome', () => updateService.lastOutcome)
  handleTrusted('update:check', () => {
    void updateService.check({ manual: true })
    return updateService.state
  })
  handleTrusted('update:download', () => {
    void updateService.download()
    return updateService.state
  })
  // Robustness / pitfalls guarded against (quits the app and replaces it):
  // - Untrusted caller: no argument is read, so there is nothing to forge. The update is the one
  //   the service downloaded, never a path or version sent from the window.
  // - Cutting off a recording or a save: the service re-checks that nothing is being recorded,
  //   saved or trimmed at this moment and answers 'busy' without doing anything.
  // - Repeats: the service answers 'started' while the install is under way and never launches a
  //   second updater.
  handleTrusted('update:install', () => updateService.install())

  // Theme — lets the renderer persist its choice so the next launch's
  // initial title bar overlay (set before any renderer JS runs) matches.
  handleTrusted('theme:get', () => resolveInitialTheme())
  handleTrusted('theme:save', (_event, theme: Theme) => {
    if (theme !== 'dark' && theme !== 'light') throw new Error('Invalid theme')
    saveTheme(theme)
  })

  // GSMTC
  handleTrusted('gsmtc:get-current', () => gsmtcService.currentTrack)
  handleTrusted('gsmtc:get-playback', (): Playback | null => {
    const positionMs = gsmtcService.estimatePositionMs()
    const recording = trackSplitter.recordingProgress
    // The recorder carries on while the link to the player restarts, so the two are told apart.
    if (positionMs === null && !recording) return null
    return { positionMs, durationMs: gsmtcService.latestDurationMs, recording }
  })
  handleTrusted('gsmtc:list-sessions', async () => gsmtcService.listSessions())

  // Recording
  handleTrusted('recorder:start', async () => {
    // The app is about to quit for an update; a recording started now would be cut off.
    if (updateService.isInstalling) throw new Error('Autotape 3000 is restarting to finish an update')
    // Look up the device "Automatic" records from before starting. probe() shares the probe that is
    // running. Pressing record looks again even when a device is known (a listing is short), so a
    // cable that was unplugged since is noticed here instead of failing every song. A named device
    // doesn't use the lookup, so a start with one never waits for it.
    if (loadSettings().deviceId === AUTO_DEVICE_ID) await AudioRecorder.probe({ refresh: true })
    // An update may have started to install while the probe was pending.
    if (updateService.isInstalling) throw new Error('Autotape 3000 is restarting to finish an update')
    const settings = loadSettings()
    if (settings.deviceId === PLAYER_DEVICE_ID && !canCapturePlayer()) {
      throw new Error('Recording only the music player needs Windows 11. Choose another audio device in Settings.')
    }
    // "Automatic" with no device to record from is reported now, to the person who clicked, rather
    // than as a failed song at every song change. A named device needs no probe.
    if (settings.deviceId === AUTO_DEVICE_ID) {
      const problem = AudioRecorder.autoDeviceProblem()
      if (problem) throw new Error(problem)
    }
    await trackSplitter.beginRecording({
      outputDir: settings.outputDir,
      format: settings.format,
      bitrate: settings.bitrate,
      deviceId: settings.deviceId,
      duplicateAction: settings.duplicateAction,
      sessionFilter: settings.sessionFilter,
      minSaveSeconds: settings.minSaveSeconds,
      folderTemplate: settings.folderTemplate,
      midSongStart: settings.midSongStart,
      partialSongs: settings.partialSongs,
      cutAfterRanOutSec: settings.cutAfterRanOutSec,
      cutAfterByHandSec: settings.cutAfterByHandSec
    })
  })

  // The answer to the "recording started mid-song" prompt.
  //
  // Robustness / pitfalls guarded against:
  // - Untrusted payload: only the three known answers are passed on; anything else is 'stale'
  //   (nothing happens), never a guess.
  // - A late or repeated click: the splitter answers 'stale' when no prompt is open any more
  //   (song changed, music paused, stopped), so it can't start or restart anything.
  handleTrusted('recorder:resolve-mid-song', (_event, choice: unknown): 'ok' | 'stale' => {
    if (choice !== 'restart' && choice !== 'wait' && choice !== 'here') return 'stale'
    return trackSplitter.resolveMidSong(choice)
  })

  // Robustness / pitfalls guarded against:
  // - Untrusted payload: only a literal `{ afterTrack: true }` asks for the gentle stop; anything
  //   else (missing, malformed, truthy-but-not-true) is the plain immediate stop, never a no-op
  //   that leaves recording running.
  // - Reporting what happened: the result says whether recording is still running ('pending',
  //   waiting for the song to end) or off ('stopped'), so the window never guesses.
  handleTrusted('recorder:stop', async (_event, options: unknown): Promise<'pending' | 'stopped'> => {
    const afterTrack =
      typeof options === 'object' && options !== null && (options as { afterTrack?: unknown }).afterTrack === true
    if (afterTrack) return trackSplitter.stopAfterTrack()
    await trackSplitter.stopListening()
    return 'stopped'
  })

  // Settings
  handleTrusted('settings:get', () => loadSettings())
  // Robustness / pitfalls guarded against (writes settings.json and re-points ffmpeg):
  // - Untrusted values: the payload is re-validated field by field (sanitizeSettings) instead of
  //   being written as-is; in particular ffmpegPath is executed, so only an .exe path gets through.
  // - Losing good settings over one bad field: an invalid field keeps its stored value while the
  //   rest of the save goes through (rejections are logged by sanitizeSettings). The Settings
  //   screen applies the same rules (shared/paths.ts) to tell the user a value wasn't accepted.
  // - Acting on what was saved, not what was sent: everything after the write uses the sanitized
  //   object, so the recorder and ffmpeg override can never differ from what's on disk.
  handleTrusted('settings:save', (_event, input: unknown): void => {
    const { settings } = sanitizeSettings(input, loadSettings())
    saveSettings(settings)
    gsmtcService.setSourceFilter(settings.sessionFilter)
    // Apply user-configured ffmpeg path override; empty string = auto-detect
    const ffmpegOverride = settings.ffmpegPath.trim() || null
    // Only a changed ffmpeg path can change what a probe finds, so only then is the device forgotten.
    // Any other save keeps the device that was found (a song change while listening must not be left
    // without one) and only lets a failed probe run again. Either way the lookup is started now, so a
    // device is known again before the next song needs it; when one is known this resolves at once.
    if (setFfmpegOverride(ffmpegOverride)) AudioRecorder.resetProbe()
    else AudioRecorder.forgetProbeProblem()
    void AudioRecorder.probe()
    // Update splitter settings without stopping
    trackSplitter.updateSettings(settings)
  })

  // The sound around the last few song changes, for the window that sets the cut by eye.
  handleTrusted('cut-clips:list', () => cutClips.list)

  // ffmpeg path detection — clears any override, re-runs detection, returns resolved path
  handleTrusted('ffmpeg:detect', async () => {
    setFfmpegOverride(null)
    AudioRecorder.resetProbe()
    const resolved = await redetectFfmpegPath()
    void AudioRecorder.probe()
    return resolved
  })

  // Current resolved ffmpeg path (override or auto-detected)
  handleTrusted('ffmpeg:get-path', () => resolveFfmpegPath())

  // Audio devices
  handleTrusted('audio:devices', () => listAudioDevices())

  // File dialog
  handleTrusted('dialog:pick-output-dir', async () => {
    if (!mainWindow) return null
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openDirectory', 'createDirectory'],
      title: 'Select Output Folder'
    })
    return result.canceled ? null : result.filePaths[0]
  })

  // Shell
  handleTrusted('shell:open-path', (_event, filePath: string) => {
    // Only reveals the item in Explorer (never opens or runs it); still refuse non-paths.
    if (!isAbsoluteWindowsPath(filePath)) throw new Error('Invalid path')
    shell.showItemInFolder(filePath)
  })

  // Title bar overlay (min/max/close buttons are drawn natively by Windows so
  // Snap Layouts works; keep their color in sync with the app's light/dark theme)
  handleTrusted(
    'window:set-titlebar-overlay',
    (_event, overlay: { color: string; symbolColor: string }) => {
      const isHex = (c: unknown): c is string => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c)
      if (!isHex(overlay?.color) || !isHex(overlay?.symbolColor)) throw new Error('Invalid title bar colors')
      mainWindow?.setTitleBarOverlay({ color: overlay.color, symbolColor: overlay.symbolColor, height: 32 })
    }
  )

  // ─── Trim handlers ──────────────────────────────────────────────────────

  // Read an audio file's raw bytes for the trim preview's waveform decode.
  // The renderer can't fetch() the autotape-audio:// protocol directly in a
  // packaged build: Chromium hard-blocks fetch() from a file:// origin (which
  // is what mainWindow.loadFile() produces) to any non-http(s)/data/chrome
  // scheme, regardless of registerSchemesAsPrivileged — so this goes over the
  // same IPC channel every other main<->renderer data transfer already uses.
  const READABLE_AUDIO_EXTENSIONS = new Set<string>(AUDIO_FORMATS.map((f) => f.extension))
  handleTrusted('audio:read-file', async (_event, filePath: string) => {
    if (!isKnownRecording(filePath) || !READABLE_AUDIO_EXTENSIONS.has(extname(filePath).toLowerCase())) {
      throw new Error('Unsupported file')
    }
    songFiles.shown(filePath)
    return new Uint8Array(await readFile(filePath))
  })

  // Apply a trim in-place to an already-saved file: re-encodes from startSec to endSec.
  // Passes the retained lossless source WAV (if any) so an MP3 retrim shortly after
  // recording avoids a second lossy generation.
  //
  // Robustness / pitfalls guarded against (rewrites an audio file in place):
  // - Rewriting a file this app never recorded: the path must be one saved in this session
  //   (RecordingRegistry) and one of the formats we save (audioFormats.ts), so a bad or compromised caller can't point the
  //   re-encode at an arbitrary file.
  // - Nonsense ranges (NaN, negative, end before start, enormous): rejected before ffmpeg runs.
  // - Another trim or a save of the same file at once, or a file that was recorded again since the
  //   window opened: refused with a message (SongFiles).
  // - Reporting success that didn't happen: the result is only returned after trimSong resolves;
  //   a failure propagates as a rejection, and the file is always free again afterwards.
  handleTrusted('trim:apply', async (_event, filePath: string, startSec: number, endSec: number) => {
    if (!isKnownRecording(filePath) || !READABLE_AUDIO_EXTENSIONS.has(extname(filePath).toLowerCase())) {
      throw new Error('That file can’t be trimmed')
    }
    assertValidTrimRange(startSec, endSec)
    await songFiles.trim(filePath, () => trimSong(filePath, startSec, endSec))
    return { durationSec: Math.round(endSec - startSec) }
  })

  // Whether a lossless source WAV is still retained for this output path — used by
  // SongTrimModal to warn the user before a trim falls back to a lossy re-encode.
  handleTrusted('trim:has-lossless-source', (_event, filePath: string) => {
    return isKnownRecording(filePath) && LosslessSourceCache.get(filePath) !== null
  })
}

// ─── App lifecycle ─────────────────────────────────────────────────────────
app.whenReady().then(() => {
  sweepOrphanedLosslessSources()
  startArtworkTempCleanup()
  electronApp.setAppUserModelId('com.autotape3000.app')
  registerArtProtocol()

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  registerIpcHandlers()
  const settings = loadSettings()
  // Apply saved ffmpeg path override before any detection
  setFfmpegOverride(settings.ffmpegPath?.trim() || null)
  gsmtcService.setSourceFilter(settings.sessionFilter)
  wireGsmtc()
  wireSplitter()
  updateService.onChange((state) => mainWindow?.webContents.send('update:state', state))
  createWindow()
  _flushWindowState = trackWindowState(mainWindow!)

  // Pre-warm ffmpeg capability detection asynchronously to avoid blocking
  // the event loop (and freezing the UI) when the user first presses Record.
  void AudioRecorder.probe()

  // Start GSMTC polling once window is created (very fast cadence to minimize split lag)
  gsmtcService.start()

  // Look for updates in the background (first check after 30 s). Read each time, so the setting
  // takes effect without a restart.
  updateService.start(() => loadSettings().autoCheckUpdates)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
      _flushWindowState = trackWindowState(mainWindow!)
    }
  })
})

app.on('window-all-closed', async () => {
  // An earlier song can still be saving in the background. There is no window by now, so this can't be seen.
  if (!(await finishBeforeQuit(() => trackSplitter.stopListening(), isBusy))) {
    // Quitting cuts these saves off, so their recordings must outlast the next start.
    for (const wavPath of trackSplitter.recordingsBeingSaved) markKept(wavPath)
  }
  gsmtcService.stop()
  // Window state is already flushed in mainWindow.on('closed') above
  if (process.platform !== 'darwin') app.quit()
})

// Safety net alongside window-all-closed's graceful stop above: covers quit paths
// that reach here without going through a window close first (OS session logoff,
// or any future app.quit()/app.exit() call), so a live dshow capture process is
// force-killed rather than left running past app exit. Idempotent with the
// graceful stop — killing an already-exited process is a no-op. This can't help
// against a hard kill of the Electron process itself (Task Manager "End task",
// a crash) since that terminates before any JS runs; only an OS-level Job Object
// closes that gap, which is out of scope here.
app.on('before-quit', () => {
  updateService.stop()
  AudioRecorder.killAll()
  log('[App] Quitting')
  flushLog()
})

import type { UpdateInfo, VelopackAsset } from 'velopack'
import type { UpdateInstallResult, UpdateOutcome, UpdateState } from '../../shared/types'
import { log, logWarn } from './log'

/**
 * Keeps the app up to date through Velopack: looks for a newer version, downloads it on request,
 * and hands over to the updater when the user restarts. Velopack's own module is not imported here
 * (only its types), so tests run with a fake and never load the native code.
 *
 * What the user sees follows `state`; every change goes through `_set`, which tells the listeners.
 */

/** First background check this long after start, so it never competes with the app starting up. */
export const START_DELAY_MS = 30_000
/** Background checks repeat this often. Well under GitHub's 60 requests an hour for one address. */
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
/** Velopack's own requests have no timeout, so a check that never answers is given up on here. */
export const CHECK_TIMEOUT_MS = 60_000
/** A manual check this soon after the last one is answered with what is already known. */
export const MANUAL_COOLDOWN_MS = 15_000
/** The updater waits 60 s for the app to exit; if the app is still here after this, the update did not start. */
export const INSTALL_WATCHDOG_MS = 90_000
/** The release notes passed to the window are cut to this many characters (the feed's text is not ours). */
export const NOTES_MAX_CHARS = 8_000
const NOTES_CUT_NOTICE = '(The rest of the notes is in the changelog on GitHub.)'
/** An install note older than this is not about the last update, so it is dropped unread. */
const OUTCOME_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/**
 * The release notes from the feed, made safe to pass to the window: only text, line endings made
 * the same, and no longer than NOTES_MAX_CHARS. Anything else (missing, empty, not a string) is no notes.
 *
 * Robustness / pitfalls guarded against:
 * - A feed field of the wrong type or missing: no notes, never a thrown error that would fail a check.
 * - An enormous note: it is cut at the last whole line within the limit (or at the last space when a
 *   single line is longer than the limit, and never in the middle of an emoji) and says so, so the
 *   window never has to lay out megabytes and the reader knows the text is not the whole of it.
 */
export function cleanReleaseNotes(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const text = raw.replace(/\r\n/g, '\n').trim()
  if (text === '') return undefined
  if (text.length <= NOTES_MAX_CHARS) return text
  let head = text.slice(0, NOTES_MAX_CHARS)
  const lastBreak = head.lastIndexOf('\n')
  if (lastBreak > 0) {
    head = head.slice(0, lastBreak)
  } else {
    const lastSpace = head.lastIndexOf(' ')
    if (lastSpace > 0) head = head.slice(0, lastSpace)
    // A cut between the two halves of a character outside the basic plane would leave half of it.
    const last = head.charCodeAt(head.length - 1)
    if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1)
  }
  const kept = head.trimEnd()
  return `${kept}\n\n${NOTES_CUT_NOTICE}`
}

/** The part of Velopack's UpdateManager this service uses. */
export interface UpdateManagerLike {
  isPortable(): boolean
  checkForUpdatesAsync(): Promise<UpdateInfo | null>
  downloadUpdateAsync(update: UpdateInfo, progress?: (perc: number) => void): Promise<void>
  waitExitThenApplyUpdate(
    update: UpdateInfo | VelopackAsset,
    silent?: boolean,
    restart?: boolean,
    restartArgs?: string[]
  ): void
}

/** Where the "an update was started" note lives (a small file in the data folder). */
export interface PendingUpdateStore {
  /** The file's text, or null when there is none. */
  read(): string | null
  write(text: string): void
  remove(): void
}

export interface UpdateServiceDeps {
  /** Builds the Velopack manager. Throws when this copy was not installed by Velopack. */
  createManager: () => UpdateManagerLike
  /** The running version (app.getVersion()). */
  currentVersion: string
  /** True while a song is being recorded or saved, so an install would cut it off. */
  isBusy: () => boolean
  /** Quit the app so the updater can replace it. */
  quit: () => void
  pending: PendingUpdateStore
  now?: () => number
}

const CHECK_FAILED = 'Couldn’t check for updates. Check your connection and try again.'
const DOWNLOAD_FAILED = 'The download didn’t finish. Try again.'
const INSTALL_FAILED = 'Couldn’t start the update. Try again.'
const NOT_INSTALLED = 'Updates only work in a copy of Autotape 3000 that was set up with its installer or portable download.'

function withTimeout<T>(task: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer after ${ms / 1000} s`)), ms)
  })
  return Promise.race([task, timeout]).finally(() => clearTimeout(timer))
}

export class UpdateService {
  private _manager: UpdateManagerLike | null = null
  private _state: UpdateState
  /** What check() found; the one thing download() and install() act on. */
  private _info: UpdateInfo | null = null
  private _lastCheckedAt: number | null = null
  private _lastCheckEndedAt = 0
  private _outcome: UpdateOutcome | null = null
  private readonly _listeners = new Set<(state: UpdateState) => void>()
  private _scheduleTimer: ReturnType<typeof setTimeout> | null = null
  private _watchdog: ReturnType<typeof setTimeout> | null = null
  private _isEnabled: (() => boolean) | null = null
  /** Counts download attempts, so a progress report from an earlier attempt can't touch a later one. */
  private _downloadAttempt = 0

  constructor(private readonly _deps: UpdateServiceDeps) {
    try {
      this._manager = _deps.createManager()
      this._state = { kind: 'idle', lastCheckedAt: null }
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err)
      log(`[Update] Updates are off for this copy: ${why}`)
      this._state = { kind: 'unsupported', reason: NOT_INSTALLED }
    }
    if (this._manager) this._outcome = this._readOutcome()
  }

  get state(): UpdateState {
    return this._state
  }

  /** True once the user has asked to install and the app is on its way out. */
  get isInstalling(): boolean {
    return this._state.kind === 'installing'
  }

  /** Whether this is a portable copy; null when this copy can't tell (not installed by Velopack). */
  get isPortable(): boolean | null {
    try {
      return this._manager ? this._manager.isPortable() : null
    } catch {
      return null
    }
  }

  /** What happened to the update started last time, or null. Read once at startup. */
  get lastOutcome(): UpdateOutcome | null {
    return this._outcome
  }

  onChange(listener: (state: UpdateState) => void): () => void {
    this._listeners.add(listener)
    return () => void this._listeners.delete(listener)
  }

  /**
   * Starts the background checks: one shortly after start, then one every few hours. `isEnabled` is
   * asked each time, so switching the setting off takes effect without a restart. A check is skipped
   * while another step is under way or an update is already waiting for the user.
   *
   * Robustness / pitfalls guarded against:
   * - Checks piling up: each tick is a one-shot timer that schedules the next only after this one
   *   is handled, never an interval, so a slow check can't overlap the following one.
   * - Starting twice: a second call replaces the timer instead of adding another.
   * - Keeping the process alive: the timer is unref'd, so it never holds the app open at quit.
   */
  start(isEnabled: () => boolean): void {
    if (!this._manager) return
    this._isEnabled = isEnabled
    this._schedule(START_DELAY_MS)
  }

  stop(): void {
    if (this._scheduleTimer) clearTimeout(this._scheduleTimer)
    this._scheduleTimer = null
    if (this._watchdog) clearTimeout(this._watchdog)
    this._watchdog = null
    this._isEnabled = null
  }

  private _schedule(delayMs: number): void {
    if (this._scheduleTimer) clearTimeout(this._scheduleTimer)
    this._scheduleTimer = setTimeout(() => {
      this._scheduleTimer = null
      const current = this._state
      // A failed download or install is waiting for the user's retry; a background check would wipe it.
      const idle =
        current.kind === 'idle' || current.kind === 'up-to-date' || (current.kind === 'error' && current.during === 'check')
      const run = idle && this._isEnabled?.() === true ? this.check({ manual: false }) : Promise.resolve()
      void run.finally(() => {
        if (this._isEnabled) this._schedule(CHECK_INTERVAL_MS)
      })
    }, delayMs)
    this._scheduleTimer.unref?.()
  }

  /**
   * Looks for a newer version. A background check that fails stays quiet (it is logged and the
   * state returns to idle); a manual one shows the error.
   *
   * Robustness / pitfalls guarded against:
   * - Two checks at once: the state moves to 'checking' before anything is awaited, and a check is
   *   refused in any state that already has a step under way or an update waiting.
   * - A check that never answers: Velopack's requests have no timeout, so the wait is capped at
   *   CHECK_TIMEOUT_MS and reported as a failure.
   * - Hammering the server: a manual check right after one that said "up to date" returns that answer
   *   without a request. After a failure the user's retry always goes out, so a button never does nothing.
   * - A feed that offers nothing newer: the same version as the running one, or a downgrade, is
   *   reported as up to date.
   */
  async check(options: { manual: boolean }): Promise<void> {
    const manager = this._manager
    if (!manager) return
    const kind = this._state.kind
    if (kind === 'checking' || kind === 'downloading' || kind === 'ready' || kind === 'installing') return
    if (
      options.manual &&
      kind === 'up-to-date' &&
      this._lastCheckEndedAt > 0 &&
      this._now() - this._lastCheckEndedAt < MANUAL_COOLDOWN_MS
    ) {
      return
    }

    this._set({ kind: 'checking' })
    log(`[Update] Checking for updates (${options.manual ? 'asked by the user' : 'background'}), running v${this._deps.currentVersion}`)
    try {
      const info = await withTimeout(manager.checkForUpdatesAsync(), CHECK_TIMEOUT_MS)
      const checkedAt = this._now()
      this._lastCheckedAt = checkedAt
      this._lastCheckEndedAt = checkedAt
      const target = info?.TargetFullRelease
      if (!info || !target || info.IsDowngrade || target.Version === this._deps.currentVersion) {
        log(`[Update] Nothing newer${target ? ` (the feed offers v${target.Version}${info?.IsDowngrade ? ', a downgrade' : ''})` : ''}`)
        this._info = null
        this._set({ kind: 'up-to-date', checkedAt })
        return
      }
      this._info = info
      const sizeBytes = info.DeltasToTarget.length > 0 ? info.DeltasToTarget.reduce((sum, d) => sum + d.Size, 0) : target.Size
      log(`[Update] v${target.Version} is available (${sizeBytes} bytes to download, ${info.DeltasToTarget.length > 0 ? 'delta' : 'full'})`)
      const notes = cleanReleaseNotes(target.NotesMarkdown)
      this._set({ kind: 'available', version: target.Version, sizeBytes, ...(notes ? { notes } : {}) })
    } catch (err) {
      this._lastCheckEndedAt = this._now()
      logWarn('[Update] Check failed', err)
      if (options.manual) this._set({ kind: 'error', during: 'check', message: CHECK_FAILED })
      else this._set({ kind: 'idle', lastCheckedAt: this._lastCheckedAt })
    }
  }

  /**
   * Downloads the update that check() found. Velopack fetches only what changed when it can, and
   * the whole package otherwise.
   *
   * Robustness / pitfalls guarded against (writes the downloaded package to the app's data folder):
   * - A download of something that was never offered: it only runs from 'available' (or after a
   *   failed download of that same update), using the update check() stored, never anything a caller sends.
   * - Two downloads at once: the state moves to 'downloading' before the first await; Velopack also
   *   takes its own lock, so a clash would fail rather than corrupt.
   * - Progress that jumps around, repeats or is not a number: the percent is clamped to 0–100 and
   *   rounded, a value that is not a number is ignored, and only an increase is passed on, so the bar
   *   never goes backwards and the window is not flooded.
   * - A late progress report after the download ended, or from an earlier attempt that failed: it is
   *   ignored once the state has moved on or a newer attempt has started.
   * - Reporting success too early: 'ready' is set only after Velopack's call resolves.
   * - A download that cannot be cancelled: there is no cancel call; the step ends when Velopack's
   *   call does (known limitation).
   */
  async download(): Promise<void> {
    const manager = this._manager
    const info = this._info
    const s = this._state
    const retry = s.kind === 'error' && s.during === 'download'
    if (!manager || !info || (s.kind !== 'available' && !retry)) return

    const version = info.TargetFullRelease.Version
    let lastPercent = 0 // the 0 % shown below counts as already reported
    const attempt = ++this._downloadAttempt
    this._set({ kind: 'downloading', version, percent: 0 })
    try {
      await manager.downloadUpdateAsync(info, (perc) => {
        if (attempt !== this._downloadAttempt || this._state.kind !== 'downloading') return
        if (!Number.isFinite(perc)) return
        const percent = Math.min(100, Math.max(0, Math.round(perc)))
        if (percent <= lastPercent) return
        lastPercent = percent
        this._set({ kind: 'downloading', version, percent })
      })
      log(`[Update] v${version} downloaded`)
      const notes = cleanReleaseNotes(info.TargetFullRelease.NotesMarkdown)
      this._set({ kind: 'ready', version, ...(notes ? { notes } : {}) })
    } catch (err) {
      logWarn(`[Update] Download of v${version} failed`, err)
      this._set({ kind: 'error', during: 'download', message: DOWNLOAD_FAILED })
    }
  }

  /**
   * Quits the app and lets the updater replace it, then start the new version.
   *
   * Robustness / pitfalls guarded against (replaces the running app):
   * - Cutting off a song: the check is made here, at the point of mutation, not only by the disabled
   *   button — if a song is being recorded or saved the answer is 'busy' and nothing happens.
   * - Installing something that was not downloaded: only from 'ready' (or after an install that
   *   failed to start, when the same package is still on disk), and only the update check() stored;
   *   any other state answers 'not-ready'.
   * - A second click or call: the state moves to 'installing' before the updater is started, so a
   *   repeat is answered 'started' (the install is under way, which is true) and a second updater is
   *   never launched. Answering 'not-ready' would show the user a failure while the app restarts.
   * - Not knowing how it ended: the app quits, so the result can't be seen from here. A note with the
   *   old and new version is written first; the next start compares it with the version that runs
   *   (see lastOutcome). If the note can't be written the update still goes ahead, and the outcome
   *   is then simply unknown.
   * - The updater failing to start: the note is removed, the app stays open and the state shows the error.
   * - The app never exiting: a watchdog ends the 'installing' state after INSTALL_WATCHDOG_MS (the
   *   updater itself gives up after 60 s), so the window doesn't wait forever.
   */
  install(): UpdateInstallResult {
    const manager = this._manager
    const info = this._info
    if (this._state.kind === 'installing') return 'started'
    const retry = this._state.kind === 'error' && this._state.during === 'install'
    if (!manager || !info || (this._state.kind !== 'ready' && !retry)) return 'not-ready'
    if (this._deps.isBusy()) return 'busy'

    const version = info.TargetFullRelease.Version
    try {
      this._deps.pending.write(JSON.stringify({ from: this._deps.currentVersion, to: version, at: this._now() }))
    } catch (err) {
      logWarn('[Update] Could not write the update note; the result will not be checked', err)
    }
    this._set({ kind: 'installing', version })
    try {
      manager.waitExitThenApplyUpdate(info, true, true)
    } catch (err) {
      logWarn(`[Update] Could not start the updater for v${version}`, err)
      this._removePending()
      this._set({ kind: 'error', during: 'install', message: INSTALL_FAILED })
      return 'failed'
    }
    log(`[Update] Updater started for v${version}; quitting`)
    this._watchdog = setTimeout(() => {
      this._watchdog = null
      if (this._state.kind !== 'installing') return
      logWarn(`[Update] The app was still running ${INSTALL_WATCHDOG_MS / 1000} s after the updater started`)
      this._removePending()
      this._set({ kind: 'error', during: 'install', message: INSTALL_FAILED })
    }, INSTALL_WATCHDOG_MS)
    this._watchdog.unref?.()
    this._deps.quit()
    return 'started'
  }

  /**
   * Reads and removes the note install() left, and compares it with the version now running.
   *
   * Robustness / pitfalls guarded against:
   * - A note read twice: it is removed as soon as it is read, so one update is reported once.
   * - An unreadable, malformed or very old note: it yields no outcome (never a guess).
   * - Claiming success without proof: 'updated' only when the running version is the one the note named.
   */
  private _readOutcome(): UpdateOutcome | null {
    let raw: string | null
    try {
      raw = this._deps.pending.read()
    } catch {
      return null
    }
    if (raw === null) return null
    this._removePending()
    try {
      const note = JSON.parse(raw) as { from?: unknown; to?: unknown; at?: unknown }
      if (typeof note.from !== 'string' || typeof note.to !== 'string' || typeof note.at !== 'number') return null
      const age = this._now() - note.at
      if (age < 0 || age > OUTCOME_MAX_AGE_MS) return null
      const kind = this._deps.currentVersion === note.to ? 'updated' : 'failed'
      if (kind === 'failed') logWarn(`[Update] The update from v${note.from} to v${note.to} did not install; still on v${this._deps.currentVersion}`)
      else log(`[Update] Updated from v${note.from} to v${note.to}`)
      return { kind, from: note.from, to: note.to }
    } catch {
      return null
    }
  }

  private _removePending(): void {
    try {
      this._deps.pending.remove()
    } catch {
      /* a note that can't be removed is stale at worst, and is dropped by age */
    }
  }

  private _now(): number {
    return (this._deps.now ?? Date.now)()
  }

  private _set(state: UpdateState): void {
    this._state = state
    for (const listener of [...this._listeners]) {
      try {
        listener(state)
      } catch (err) {
        logWarn('[Update] A state listener threw', err)
      }
    }
  }
}

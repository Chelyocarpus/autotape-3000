import { app } from 'electron'
import { constants, copyFileSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs'
import { createHash } from 'crypto'
import { join } from 'path'
import { homedir } from 'os'
import type { UserSettings } from '../../shared/types'
import { DEFAULT_CUT_AFTER_BY_HAND_SEC, DEFAULT_CUT_AFTER_RAN_OUT_SEC } from '../../shared/cutCalibration'
import { fitFormatAndBitrate } from './settingsValidation'
import { logWarn } from './log'
import { canCapturePlayer } from './PlayerHelper'
import { AUTO_DEVICE_ID, PLAYER_DEVICE_ID } from '../../shared/audioDevice'

export type { UserSettings } from '../../shared/types'

const DEFAULTS: UserSettings = {
  outputDir: join(homedir(), 'Music', 'Autotape 3000'),
  format: 'mp3',
  bitrate: 320,
  deviceId: canCapturePlayer() ? PLAYER_DEVICE_ID : AUTO_DEVICE_ID,
  duplicateAction: 'increment',
  sessionFilter: 'auto',
  minSaveSeconds: 0,
  folderTemplate: '',
  ffmpegPath: '',
  midSongStart: 'ask',
  partialSongs: 'keep',
  cutAfterRanOutSec: DEFAULT_CUT_AFTER_RAN_OUT_SEC,
  cutAfterByHandSec: DEFAULT_CUT_AFTER_BY_HAND_SEC,
  autoCheckUpdates: true
}

function settingsPath(): string {
  const dir = app.getPath('userData')
  mkdirSync(dir, { recursive: true })
  return join(dir, 'settings.json')
}

/** Content hashes of unreadable files already reported, so repeated loads don't repeat the log line. */
const reportedUnreadable = new Set<string>()

/**
 * Keeps a copy of a settings file the app could not read, then says so in the log. The copy's name
 * comes from the file's content, so the same bad file is saved once however often it is loaded and
 * a different bad file gets its own copy. Never throws: loading settings must still fall back to
 * the defaults.
 *
 * Robustness / pitfalls guarded against:
 * - A later save replacing the user's only copy: the bad file is copied beside it first, with
 *   COPYFILE_EXCL so an existing backup is never overwritten.
 * - Backup piling up on every launch or every `settings:get`: the name comes from a hash of the
 *   file's bytes, so the same bytes map to the same backup, and once the copy exists the log line
 *   is written once per process per file. A file is marked as handled only then, so a failed copy
 *   (full disk, locked folder) is tried again, and logged again, on the next load or save.
 * - The backup failing (read-only folder, disk full): the error is logged and swallowed, so the
 *   app still starts with defaults.
 */
function reportUnreadable(file: string, bytes: Buffer, reason: unknown): void {
  const id = createHash('sha256').update(bytes).digest('hex').slice(0, 12)
  if (reportedUnreadable.has(id)) return
  const backup = `${file}.unreadable-${id}`
  try {
    copyFileSync(file, backup, constants.COPYFILE_EXCL)
    reportedUnreadable.add(id)
    logWarn(`[SettingsStore] settings.json can't be read; a copy is kept at ${backup}`, reason)
  } catch (copyErr) {
    if ((copyErr as NodeJS.ErrnoException)?.code === 'EEXIST') {
      reportedUnreadable.add(id)
      logWarn(`[SettingsStore] settings.json can't be read; a copy already exists at ${backup}`, reason)
    } else {
      logWarn(`[SettingsStore] settings.json can't be read and no copy could be kept`, copyErr)
    }
  }
}

/** Leading byte-order marks (added by some Windows editors and PowerShell 5.1) are not JSON. */
function stripBom(text: string): string {
  return text.replace(/^\uFEFF+/, '')
}

type ParsedFile = { ok: true; value: object } | { ok: false; reason: unknown }

/** Reads the bytes as a JSON object (BOM allowed). Never throws. */
function parseSettingsBytes(bytes: Buffer): ParsedFile {
  try {
    const parsed: unknown = JSON.parse(stripBom(bytes.toString('utf-8')))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ok: false, reason: new Error('settings.json does not hold a JSON object') }
    }
    return { ok: true, value: parsed }
  } catch (reason) {
    return { ok: false, reason }
  }
}

export function loadSettings(): UserSettings {
  const p = settingsPath()
  if (!existsSync(p)) return { ...DEFAULTS }
  let bytes: Buffer
  try {
    bytes = readFileSync(p)
  } catch (err) {
    logWarn("[SettingsStore] settings.json can't be read, using defaults", err)
    return { ...DEFAULTS }
  }
  const parsed = parseSettingsBytes(bytes)
  if (!parsed.ok) {
    reportUnreadable(p, bytes, parsed.reason)
    return { ...DEFAULTS }
  }
  return fitFormatAndBitrate({ ...DEFAULTS, ...parsed.value } as UserSettings)
}

/**
 * Writes settings.json, first making sure an unreadable file already there is not lost.
 *
 * Robustness / pitfalls guarded against:
 * - Replacing a file the user edited by hand and the app could not read: the existing file is
 *   checked first and copied by `reportUnreadable` (a no-op when `loadSettings` already kept
 *   it), so a failed copy at load time gets another try before the overwrite.
 * - The copy still failing: the save goes ahead, because refusing every save would lock the
 *   user out of Settings, and the failure is already in the log.
 * - A failure while checking the old file (it vanished, is locked): swallowed, since the check
 *   only protects the old content and must not stop the save.
 * - A partly written file after a crash mid-write: not guarded here. The next load finds it
 *   unreadable, logs it and keeps a copy.
 */
export function saveSettings(settings: UserSettings): void {
  const p = settingsPath()
  try {
    if (existsSync(p)) {
      const bytes = readFileSync(p)
      const parsed = parseSettingsBytes(bytes)
      if (!parsed.ok) reportUnreadable(p, bytes, parsed.reason)
    }
  } catch {
    // best-effort — see above
  }
  writeFileSync(p, JSON.stringify(settings, null, 2), 'utf-8')
}

import { parseCutSec } from '../../shared/cutCalibration'
import { AUTO_DEVICE_ID, PLAYER_DEVICE_ID } from '../../shared/audioDevice'
import { MAX_TEMPLATE_LENGTH } from '../../shared/folderTemplate'
import { isAbsoluteWindowsPath, isValidFfmpegPath } from '../../shared/paths'
import { MEDIA_FORMAT_IDS, getAudioFormat, nearestBitrate, usesBitrate } from '../../shared/audioFormats'
import type { DuplicateAction, MediaFormat, MidSongStart, PartialSongs, UserSettings } from '../../shared/types'
import { logWarn } from './log'
import { MAX_MIN_SAVE_SECONDS } from '../../shared/settingsLimits'

const FORMATS: readonly MediaFormat[] = MEDIA_FORMAT_IDS
const DUPLICATE_ACTIONS: readonly DuplicateAction[] = ['skip', 'overwrite', 'increment']
const MID_SONG_STARTS: readonly MidSongStart[] = ['ask', 'restart', 'wait', 'here']
const PARTIAL_SONGS: readonly PartialSongs[] = ['keep', 'folder', 'skip']
const MIN_BITRATE = 64
const MAX_BITRATE = 320
const MAX_SHORT_STRING = 512
const DEFAULT_FORMAT: MediaFormat = 'mp3'
const DEFAULT_BITRATE = 320

/**
 * Makes the format and bitrate agree: a format the app does not know becomes MP3, a bitrate that is
 * not a number becomes the default, and the bitrate moves to the closest choice the format offers
 * (320 kbps does not exist for Opus). FLAC and WAV have no bitrate, so theirs is only kept in range.
 * Used on the settings file as read (it can be edited by hand, or written by another version) and
 * on every save, so the Settings screen and the encoder never meet a pair they cannot handle.
 */
export function fitFormatAndBitrate(settings: UserSettings): UserSettings {
  const format = FORMATS.find((f) => f === settings.format) ?? DEFAULT_FORMAT
  const rawBitrate = typeof settings.bitrate === 'number' && Number.isFinite(settings.bitrate) ? settings.bitrate : DEFAULT_BITRATE
  const clamped = Math.min(MAX_BITRATE, Math.max(MIN_BITRATE, Math.round(rawBitrate)))
  const spec = getAudioFormat(format)
  return { ...settings, format, bitrate: usesBitrate(spec) ? nearestBitrate(spec, clamped) : clamped }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * Turn whatever the renderer sent for "save settings" into a valid UserSettings.
 *
 * Robustness / pitfalls guarded against:
 * - Untrusted input: the renderer's TypeScript types are erased at the IPC boundary, so a value can
 *   be any type, any length, or a field can be missing. Every field is re-checked here, and only
 *   the known fields are kept (extra keys are dropped, not written to disk).
 * - Code execution via ffmpegPath: it's executed, so it must be empty (auto-detect) or a full path
 *   to an .exe (see isValidFfmpegPath).
 * - Garbage into the recorder: a NaN/negative/huge bitrate or minimum length, or a device id that
 *   isn't one the app lists, would reach ffmpeg or the splitter; each is clamped or rejected.
 * - One bad field must not lose the rest: an invalid field keeps its current stored value instead
 *   of failing the whole save, and the rejected field names are returned (and logged) so the
 *   caller can say so — never a silent success.
 */
export function sanitizeSettings(
  input: unknown,
  current: UserSettings
): { settings: UserSettings; rejected: string[] } {
  const src = isRecord(input) ? input : {}
  const rejected: string[] = []
  const out: UserSettings = { ...current }

  function field<K extends keyof UserSettings>(key: K, parse: (v: unknown) => UserSettings[K] | undefined): void {
    if (!(key in src)) return // not sent: keep what is stored (not a rejection)
    const parsed = parse(src[key])
    if (parsed === undefined) rejected.push(key)
    else out[key] = parsed
  }

  const shortString = (v: unknown): string | undefined =>
    typeof v === 'string' && v.length <= MAX_SHORT_STRING ? v : undefined

  field('outputDir', (v) => {
    const s = typeof v === 'string' ? v.trim() : ''
    return isAbsoluteWindowsPath(s) ? s : undefined
  })
  field('format', (v) => FORMATS.find((f) => f === v))
  field('bitrate', (v) =>
    typeof v === 'number' && Number.isFinite(v)
      ? Math.min(MAX_BITRATE, Math.max(MIN_BITRATE, Math.round(v)))
      : undefined
  )
  field('deviceId', (v) => {
    const s = shortString(v)
    return s !== undefined && (s === AUTO_DEVICE_ID || s === PLAYER_DEVICE_ID || s.startsWith('dshow:audio=')) ? s : undefined
  })
  field('duplicateAction', (v) => DUPLICATE_ACTIONS.find((a) => a === v))
  field('sessionFilter', shortString)
  field('minSaveSeconds', (v) =>
    typeof v === 'number' && Number.isFinite(v)
      ? Math.min(MAX_MIN_SAVE_SECONDS, Math.max(0, Math.floor(v)))
      : undefined
  )
  field('midSongStart', (v) => MID_SONG_STARTS.find((m) => m === v))
  field('partialSongs', (v) => PARTIAL_SONGS.find((p) => p === v))
  field('cutAfterRanOutSec', parseCutSec)
  field('cutAfterByHandSec', parseCutSec)
  field('autoCheckUpdates', (v) => (typeof v === 'boolean' ? v : undefined))
  field('folderTemplate', (v) => (typeof v === 'string' && v.length <= MAX_TEMPLATE_LENGTH ? v : undefined))
  field('ffmpegPath', (v) => {
    const s = typeof v === 'string' ? v.trim() : undefined
    if (s === undefined) return undefined
    return s === '' || isValidFfmpegPath(s) ? s : undefined
  })

  if (rejected.length > 0) logWarn(`[Settings] ignored invalid value(s) for: ${rejected.join(', ')}`)
  return { settings: fitFormatAndBitrate(out), rejected }
}

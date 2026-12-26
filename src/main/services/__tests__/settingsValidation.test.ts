import { describe, expect, it, vi } from 'vitest'

vi.mock('../log', () => ({ log: vi.fn(), logWarn: vi.fn(), logError: vi.fn(), logDebug: vi.fn() }))

import { sanitizeSettings } from '../settingsValidation'
import type { UserSettings } from '../../../shared/types'

const current: UserSettings = {
  outputDir: 'C:\\Music\\Autotape 3000',
  format: 'mp3',
  bitrate: 320,
  deviceId: 'default',
  duplicateAction: 'increment',
  sessionFilter: 'auto',
  minSaveSeconds: 0,
  folderTemplate: '',
  ffmpegPath: '',
  midSongStart: 'ask',
  partialSongs: 'keep',
  cutAfterRanOutSec: 1.2,
  cutAfterByHandSec: 0.25,
  autoCheckUpdates: true
}

describe('sanitizeSettings', () => {
  it('keeps the cut times in range and refuses what is not a number', () => {
    const save = (v: unknown) => sanitizeSettings({ cutAfterRanOutSec: v }, current)
    expect(save(-4).settings.cutAfterRanOutSec).toBe(0)
    expect(save(99).settings.cutAfterRanOutSec).toBe(2.5)
    expect(save(1.23456).settings.cutAfterRanOutSec).toBe(1.235)
    for (const bad of [Number.NaN, '1', null]) {
      expect(save(bad)).toMatchObject({ rejected: ['cutAfterRanOutSec'], settings: { cutAfterRanOutSec: 1.2 } })
    }
  })

  it('passes a valid full settings object through unchanged', () => {
    const input: UserSettings = {
      outputDir: 'D:\\Tapes',
      format: 'wav',
      bitrate: 192,
      deviceId: 'dshow:audio=CABLE Output (VB-Audio Virtual Cable)',
      duplicateAction: 'skip',
      sessionFilter: 'Spotify.exe',
      minSaveSeconds: 30,
      folderTemplate: '{artist}/{album}',
      ffmpegPath: 'C:\\Tools\\ffmpeg.exe',
      midSongStart: 'wait',
      partialSongs: 'folder',
      cutAfterRanOutSec: 0.9,
      cutAfterByHandSec: 0.4,
      autoCheckUpdates: false
    }
    const { settings, rejected } = sanitizeSettings(input, current)
    expect(settings).toEqual(input)
    expect(rejected).toEqual([])
  })

  it('keeps the stored value, and reports the field, when one value is invalid', () => {
    const { settings, rejected } = sanitizeSettings({ ...current, bitrate: 128, ffmpegPath: 'calc.exe' }, current)
    expect(settings.bitrate).toBe(128) // the valid change still lands
    expect(settings.ffmpegPath).toBe('') // the invalid one does not
    expect(rejected).toEqual(['ffmpegPath'])
  })

  it('only accepts the four known mid-song choices, keeping the stored one otherwise', () => {
    for (const ok of ['ask', 'restart', 'wait', 'here'] as const) {
      expect(sanitizeSettings({ ...current, midSongStart: ok }, current).settings.midSongStart, ok).toBe(ok)
    }
    const stored = { ...current, midSongStart: 'wait' as const }
    for (const bad of ['', 'ASK', 'restart ', 'skip', 7, null, {}, ['ask']]) {
      const { settings, rejected } = sanitizeSettings({ ...stored, midSongStart: bad }, stored)
      expect(settings.midSongStart, String(bad)).toBe('wait')
      expect(rejected, String(bad)).toEqual(['midSongStart'])
    }
  })

  it('only accepts the three known choices for incomplete songs, keeping the stored one otherwise', () => {
    for (const ok of ['keep', 'folder', 'skip'] as const) {
      expect(sanitizeSettings({ ...current, partialSongs: ok }, current).settings.partialSongs, ok).toBe(ok)
    }
    const stored = { ...current, partialSongs: 'folder' as const }
    for (const bad of ['', 'KEEP', 'skip ', 'delete', 'discard', 7, null, {}, ['skip']]) {
      const { settings, rejected } = sanitizeSettings({ ...stored, partialSongs: bad }, stored)
      expect(settings.partialSongs, String(bad)).toBe('folder')
      expect(rejected, String(bad)).toEqual(['partialSongs'])
    }
  })

  it('keeps the stored choice for incomplete songs when the renderer does not send one', () => {
    const stored = { ...current, partialSongs: 'skip' as const }
    const { partialSongs: _omitted, ...withoutIt } = stored
    const { settings, rejected } = sanitizeSettings(withoutIt, stored)
    expect(settings.partialSongs).toBe('skip')
    expect(rejected).toEqual([])
  })

  it('only lets an .exe full path (or empty = auto-detect) through as ffmpegPath', () => {
    const stored = { ...current, ffmpegPath: 'C:\\ok\\ffmpeg.exe' }
    for (const p of ['ffmpeg', '.\\ffmpeg.exe', 'C:\\x\\run.bat', 'C:\\x\\ffmpeg.exe --evil', '\\\\?\\foo']) {
      const { settings, rejected } = sanitizeSettings({ ...current, ffmpegPath: p }, stored)
      expect(settings.ffmpegPath, p).toBe('C:\\ok\\ffmpeg.exe')
      expect(rejected, p).toEqual(['ffmpegPath'])
    }
    expect(sanitizeSettings({ ...current, ffmpegPath: '  ' }, stored).settings.ffmpegPath).toBe('')
  })

  it('rejects a relative or empty output folder', () => {
    for (const p of ['', 'Music', '..\\x', 'C:']) {
      const { settings, rejected } = sanitizeSettings({ ...current, outputDir: p }, current)
      expect(settings.outputDir, p).toBe(current.outputDir)
      expect(rejected, p).toEqual(['outputDir'])
    }
  })

  it('trims the output folder', () => {
    expect(sanitizeSettings({ ...current, outputDir: '  D:\\Tapes  ' }, current).settings.outputDir).toBe('D:\\Tapes')
  })

  it.each(['mp3', 'flac', 'opus', 'm4a', 'wav'])('accepts the %s format', (format) => {
    const { settings, rejected } = sanitizeSettings({ ...current, format }, current)
    expect(settings.format).toBe(format)
    expect(rejected).toEqual([])
  })

  it.each(['ogg', 'aac', 'MP3', '.mp3', '', 7, null])('rejects the format %j and keeps the stored one', (format) => {
    const { settings, rejected } = sanitizeSettings({ ...current, format }, current)
    expect(settings.format).toBe(current.format)
    expect(rejected).toEqual(['format'])
  })

  it('moves the bitrate to a choice the new format offers when only the format is sent', () => {
    const { settings } = sanitizeSettings({ format: 'opus' }, { ...current, bitrate: 320 })
    expect(settings).toMatchObject({ format: 'opus', bitrate: 192 })
  })

  it('moves a bitrate that is not on the stored format\'s list when only the bitrate is sent', () => {
    const { settings } = sanitizeSettings({ bitrate: 320 }, { ...current, format: 'opus', bitrate: 96 })
    expect(settings).toMatchObject({ format: 'opus', bitrate: 192 })
  })

  it('keeps the bitrate of a lossless format as sent, within range', () => {
    expect(sanitizeSettings({ format: 'flac', bitrate: 150 }, current).settings).toMatchObject({ format: 'flac', bitrate: 150 })
  })

  it('clamps the bitrate and the minimum save length to their limits', () => {
    // 1 is clamped to 64, then moved to the closest MP3 choice (128)
    expect(sanitizeSettings({ ...current, bitrate: 1 }, current).settings.bitrate).toBe(128)
    expect(sanitizeSettings({ ...current, bitrate: 9999 }, current).settings.bitrate).toBe(320)
    expect(sanitizeSettings({ ...current, bitrate: 191.6 }, current).settings.bitrate).toBe(192)
    expect(sanitizeSettings({ ...current, minSaveSeconds: -5 }, current).settings.minSaveSeconds).toBe(0)
    expect(sanitizeSettings({ ...current, minSaveSeconds: 1e9 }, current).settings.minSaveSeconds).toBe(3600)
    expect(sanitizeSettings({ ...current, minSaveSeconds: 4.9 }, current).settings.minSaveSeconds).toBe(4)
  })

  it('rejects NaN/Infinity numbers and wrong types without touching the stored value', () => {
    const { settings, rejected } = sanitizeSettings(
      { ...current, bitrate: NaN, minSaveSeconds: Infinity, format: 'ogg', duplicateAction: 'delete', deviceId: 42 },
      current
    )
    expect(settings).toEqual(current)
    expect([...rejected].sort()).toEqual(['bitrate', 'deviceId', 'duplicateAction', 'format', 'minSaveSeconds'])
  })

  it('only accepts device ids the app can list', () => {
    expect(sanitizeSettings({ ...current, deviceId: 'dshow:audio=Mic' }, current).settings.deviceId).toBe('dshow:audio=Mic')
    expect(sanitizeSettings({ ...current, deviceId: 'player' }, current).settings.deviceId).toBe('player')
    expect(sanitizeSettings({ ...current, deviceId: 'player:some.app' }, current).settings.deviceId).toBe('default')
    expect(sanitizeSettings({ ...current, deviceId: 'video=Camera' }, current).settings.deviceId).toBe('default')
    expect(sanitizeSettings({ ...current, deviceId: 'dshow:audio=' + 'x'.repeat(600) }, current).settings.deviceId).toBe('default')
  })

  it('bounds the folder template and session filter lengths', () => {
    expect(sanitizeSettings({ ...current, folderTemplate: 'x'.repeat(201) }, current).rejected).toEqual(['folderTemplate'])
    expect(sanitizeSettings({ ...current, sessionFilter: 'x'.repeat(513) }, current).rejected).toEqual(['sessionFilter'])
  })

  it('keeps stored values for fields that were not sent, and drops unknown keys', () => {
    const { settings, rejected } = sanitizeSettings({ bitrate: 128, evil: 'x' }, current)
    expect(settings).toEqual({ ...current, bitrate: 128 })
    expect(settings).not.toHaveProperty('evil')
    expect(rejected).toEqual([])
  })

  it('treats a non-object payload as "nothing sent"', () => {
    for (const input of [null, undefined, 'x', 5, [1, 2]]) {
      expect(sanitizeSettings(input, current)).toEqual({ settings: current, rejected: [] })
    }
  })

  it('accepts only a true or false for the update check, and keeps the stored value otherwise', () => {
    for (const ok of [true, false]) {
      expect(sanitizeSettings({ ...current, autoCheckUpdates: ok }, current).settings.autoCheckUpdates, String(ok)).toBe(ok)
    }
    const stored = { ...current, autoCheckUpdates: false }
    for (const bad of ['true', 1, 0, null, undefined, {}, []]) {
      const { settings, rejected } = sanitizeSettings({ ...stored, autoCheckUpdates: bad }, stored)
      expect(settings.autoCheckUpdates, String(bad)).toBe(false)
      expect(rejected, String(bad)).toEqual(['autoCheckUpdates'])
    }
  })
})

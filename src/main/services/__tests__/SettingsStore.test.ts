import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let userDataDir: string

vi.mock('electron', () => ({
  app: {
    getPath: () => userDataDir
  }
}))

describe('SettingsStore', () => {
  beforeEach(() => {
    userDataDir = mkdtempSync(join(tmpdir(), 'autotape-settings-'))
    vi.resetModules()
  })

  afterEach(() => {
    rmSync(userDataDir, { recursive: true, force: true })
  })

  it('returns defaults when no settings file exists yet', async () => {
    const { loadSettings } = await import('../SettingsStore')
    const settings = loadSettings()
    expect(settings.format).toBe('mp3')
    expect(settings.bitrate).toBe(320)
  })

  it('round-trips a save/load', async () => {
    const { loadSettings, saveSettings } = await import('../SettingsStore')
    const settings = loadSettings()
    saveSettings({ ...settings, bitrate: 192, outputDir: 'D:\\Music' })
    const reloaded = loadSettings()
    expect(reloaded.bitrate).toBe(192)
    expect(reloaded.outputDir).toBe('D:\\Music')
  })

  it('merges defaults over a settings file missing newer fields', async () => {
    // Simulates upgrading from an older version whose settings.json predates
    // a field that was added later (e.g. ffmpegPath).
    writeFileSync(join(userDataDir, 'settings.json'), JSON.stringify({ bitrate: 128 }), 'utf-8')
    const { loadSettings } = await import('../SettingsStore')
    const settings = loadSettings()
    expect(settings.bitrate).toBe(128)
    expect(settings.ffmpegPath).toBe('')
  })

  it('falls back to defaults when the settings file is corrupt', async () => {
    writeFileSync(join(userDataDir, 'settings.json'), '{not valid json', 'utf-8')
    const { loadSettings } = await import('../SettingsStore')
    expect(loadSettings().format).toBe('mp3')
  })

  describe('a settings file whose format and bitrate do not go together', () => {
    async function loadWith(stored: unknown) {
      writeFileSync(join(userDataDir, 'settings.json'), JSON.stringify(stored), 'utf-8')
      const { loadSettings } = await import('../SettingsStore')
      return loadSettings()
    }

    it('turns a format the app does not know into MP3, so Settings and the encoder still work', async () => {
      expect((await loadWith({ format: 'ogg', bitrate: 192 })).format).toBe('mp3')
      expect((await loadWith({ format: 7 })).format).toBe('mp3')
    })

    it('moves a bitrate Opus does not offer to the closest one it does', async () => {
      const s = await loadWith({ format: 'opus', bitrate: 320 })
      expect(s).toMatchObject({ format: 'opus', bitrate: 192 })
    })

    it('keeps a bitrate the format offers', async () => {
      expect(await loadWith({ format: 'opus', bitrate: 96 })).toMatchObject({ format: 'opus', bitrate: 96 })
    })

    it('replaces a bitrate that is not a number with the default', async () => {
      expect((await loadWith({ format: 'mp3', bitrate: 'high' })).bitrate).toBe(320)
      expect((await loadWith({ format: 'mp3', bitrate: null })).bitrate).toBe(320)
    })

    it('leaves a lossless format with its stored bitrate, in range', async () => {
      expect(await loadWith({ format: 'flac', bitrate: 192 })).toMatchObject({ format: 'flac', bitrate: 192 })
      expect((await loadWith({ format: 'wav', bitrate: 9999 })).bitrate).toBe(320)
    })
  })
})

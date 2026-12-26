import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let userDataDir: string

const logWarn = vi.fn()
vi.mock('../log', () => ({ logWarn }))

const copyFails = vi.hoisted(() => ({ on: false }))
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  // Calls through to the real copy unless a test makes it fail.
  const copyFileSync = (...args: Parameters<typeof actual.copyFileSync>) => {
    if (copyFails.on) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    return actual.copyFileSync(...args)
  }
  return { ...actual, copyFileSync, default: { ...actual, copyFileSync } }
})

vi.mock('electron', () => ({
  app: {
    getPath: () => userDataDir
  }
}))

const canCapturePlayer = vi.hoisted(() => vi.fn(() => true))
vi.mock('../PlayerHelper', () => ({ canCapturePlayer }))

describe('SettingsStore', () => {
  beforeEach(() => {
    userDataDir = mkdtempSync(join(tmpdir(), 'autotape-settings-'))
    logWarn.mockClear()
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

  it('records the player itself by default where Windows can do that, and keeps a saved choice', async () => {
    const { loadSettings, saveSettings } = await import('../SettingsStore')
    expect(loadSettings().deviceId).toBe('player')
    saveSettings({ ...loadSettings(), deviceId: 'default' })
    expect(loadSettings().deviceId).toBe('default')
  })

  it('keeps "Automatic" as the default on an older Windows', async () => {
    canCapturePlayer.mockReturnValueOnce(false)
    const { loadSettings } = await import('../SettingsStore')
    expect(loadSettings().deviceId).toBe('default')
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

  it('loads a settings file with more than one byte-order mark', async () => {
    writeFileSync(join(userDataDir, 'settings.json'), '\uFEFF\uFEFF' + JSON.stringify({ bitrate: 96, format: 'opus' }), 'utf-8')
    const { loadSettings } = await import('../SettingsStore')
    expect(loadSettings()).toMatchObject({ bitrate: 96, format: 'opus' })
  })

  it('loads a settings file that starts with a byte-order mark', async () => {
    // Windows PowerShell 5.1's `Set-Content -Encoding utf8` writes one.
    writeFileSync(join(userDataDir, 'settings.json'), '\uFEFF' + JSON.stringify({ bitrate: 128, format: 'opus' }), 'utf-8')
    const { loadSettings } = await import('../SettingsStore')
    expect(loadSettings()).toMatchObject({ bitrate: 128, format: 'opus' })
    expect(logWarn).not.toHaveBeenCalled()
    expect(readdirSync(userDataDir)).toEqual(['settings.json'])
  })

  describe('a settings file that cannot be read', () => {
    const settingsFile = () => join(userDataDir, 'settings.json')
    const backups = () => readdirSync(userDataDir).filter((n) => n.startsWith('settings.json.unreadable-'))

    it('falls back to defaults, logs why, and keeps a copy of the file', async () => {
      writeFileSync(settingsFile(), '{not valid json', 'utf-8')
      const { loadSettings } = await import('../SettingsStore')
      expect(loadSettings().format).toBe('mp3')
      expect(logWarn).toHaveBeenCalledTimes(1)
      expect(logWarn.mock.calls[0][1]).toBeInstanceOf(SyntaxError)
      expect(backups()).toHaveLength(1)
      expect(readFileSync(join(userDataDir, backups()[0]), 'utf-8')).toBe('{not valid json')
      expect(readFileSync(settingsFile(), 'utf-8')).toBe('{not valid json')
    })

    it('does not log or copy again when the same file is loaded again', async () => {
      writeFileSync(settingsFile(), '{not valid json', 'utf-8')
      const { loadSettings } = await import('../SettingsStore')
      loadSettings()
      loadSettings()
      expect(logWarn).toHaveBeenCalledTimes(1)
      expect(backups()).toHaveLength(1)
    })

    it('does not copy over a copy from an earlier run', async () => {
      writeFileSync(settingsFile(), '{not valid json', 'utf-8')
      await (await import('../SettingsStore')).loadSettings()
      const [name] = backups()
      writeFileSync(join(userDataDir, name), 'kept', 'utf-8')

      vi.resetModules() // a new run of the app
      await (await import('../SettingsStore')).loadSettings()
      expect(readFileSync(join(userDataDir, name), 'utf-8')).toBe('kept')
      expect(logWarn).toHaveBeenCalledTimes(2)
    })

    it('keeps a copy when a save would replace a file whose copy failed at load time', async () => {
      writeFileSync(settingsFile(), '{not valid json', 'utf-8')
      const { loadSettings, saveSettings } = await import('../SettingsStore')
      copyFails.on = true
      try {
        const settings = loadSettings()
        expect(backups()).toHaveLength(0)
        copyFails.on = false // the disk has room again
        saveSettings({ ...settings, bitrate: 192 })
      } finally {
        copyFails.on = false
      }
      expect(backups()).toHaveLength(1)
      expect(readFileSync(join(userDataDir, backups()[0]), 'utf-8')).toBe('{not valid json')
      expect(JSON.parse(readFileSync(settingsFile(), 'utf-8')).bitrate).toBe(192)
    })

    it('still saves when the copy fails and the file is replaced', async () => {
      writeFileSync(settingsFile(), '{not valid json', 'utf-8')
      const { loadSettings, saveSettings } = await import('../SettingsStore')
      copyFails.on = true
      try {
        saveSettings({ ...loadSettings(), bitrate: 128 })
      } finally {
        copyFails.on = false
      }
      expect(JSON.parse(readFileSync(settingsFile(), 'utf-8')).bitrate).toBe(128)
      expect(logWarn.mock.calls.some(([m]) => String(m).includes('no copy could be kept'))).toBe(true)
    })

    it('does not copy a valid file on save', async () => {
      const { loadSettings, saveSettings } = await import('../SettingsStore')
      saveSettings({ ...loadSettings(), bitrate: 192 })
      saveSettings({ ...loadSettings(), bitrate: 128 })
      expect(backups()).toHaveLength(0)
      expect(logWarn).not.toHaveBeenCalled()
    })

    it('tries the copy again on the next load after it failed', async () => {
      writeFileSync(settingsFile(), '{not valid json', 'utf-8')
      const { loadSettings } = await import('../SettingsStore')
      copyFails.on = true
      try {
        loadSettings()
      } finally {
        copyFails.on = false
      }
      expect(backups()).toHaveLength(0)
      loadSettings()
      expect(backups()).toHaveLength(1)
    })

    it('keeps separate copies of two bad files that decode to the same text', async () => {
      const { loadSettings } = await import('../SettingsStore')
      writeFileSync(settingsFile(), Buffer.from([0x7b, 0xe9]))
      loadSettings()
      writeFileSync(settingsFile(), Buffer.from([0x7b, 0xe8]))
      loadSettings()
      expect(backups()).toHaveLength(2)
    })

    it('gives a different bad file its own copy', async () => {
      const { loadSettings } = await import('../SettingsStore')
      writeFileSync(settingsFile(), '{first', 'utf-8')
      loadSettings()
      writeFileSync(settingsFile(), '{second', 'utf-8')
      loadSettings()
      expect(backups()).toHaveLength(2)
    })

    it('treats valid JSON that is not an object as unreadable', async () => {
      const { loadSettings } = await import('../SettingsStore')
      for (const text of ['null', '[1,2]', '5', '"x"']) {
        writeFileSync(settingsFile(), text, 'utf-8')
        expect(loadSettings().format).toBe('mp3')
      }
      expect(logWarn).toHaveBeenCalledTimes(4)
      expect(backups()).toHaveLength(4)
    })

    it('still returns the defaults when the copy cannot be made', async () => {
      writeFileSync(settingsFile(), '{not valid json', 'utf-8')
      copyFails.on = true
      try {
        const { loadSettings } = await import('../SettingsStore')
        expect(loadSettings().format).toBe('mp3')
        expect(logWarn).toHaveBeenCalledTimes(1)
        expect(String(logWarn.mock.calls[0][0])).toContain('no copy could be kept')
        expect(backups()).toHaveLength(0)
      } finally {
        copyFails.on = false
      }
    })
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

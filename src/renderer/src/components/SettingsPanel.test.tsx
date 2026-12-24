import { act, render, renderHook, screen, fireEvent, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { prefetchSettings, resetSettingsCache, useSettings } from '../hooks/useIpc'
import type { UserSettings } from '../types'
import { SettingsPanel } from './SettingsPanel'
import { TooltipProvider } from './ui/tooltip'

// SettingsPanel's folder-picker and ffmpeg-detect buttons use Radix Tooltip,
// which throws if rendered outside a TooltipProvider (the real app supplies
// one at the App root — see App.tsx).
function renderPanel() {
  return render(
    <TooltipProvider>
      <SettingsPanel />
    </TooltipProvider>
  )
}

describe('SettingsPanel', () => {
  beforeEach(() => resetSettingsCache())

  it('never shows "Loading settings…" — an empty placeholder until they arrive, then the form', async () => {
    renderPanel()
    // The old text-bearing loading state is gone entirely.
    expect(screen.queryByText(/loading settings/i)).not.toBeInTheDocument()

    expect(await screen.findByText('Output Folder')).toBeInTheDocument()
    expect(screen.getByText('Format')).toBeInTheDocument()
    expect(screen.getByText('Audio Device')).toBeInTheDocument()
    expect(screen.getByText('ffmpeg Binary')).toBeInTheDocument()
  })

  it('renders the form on the very first render when settings were prefetched (revisiting the tab)', async () => {
    await prefetchSettings()
    renderPanel()
    // No await: with a warm cache the form is there synchronously, so there is nothing to flash.
    expect(screen.getByText('Output Folder')).toBeInTheDocument()
    expect(screen.queryByText(/loading settings/i)).not.toBeInTheDocument()
  })

  it('says so and offers a retry when settings cannot be read, instead of waiting forever', async () => {
    window.electronAPI.getSettings = vi
      .fn()
      .mockRejectedValueOnce(new Error('ipc down'))
      .mockResolvedValue({
        outputDir: 'C:\Music', format: 'mp3', bitrate: 320, deviceId: 'default',
        duplicateAction: 'increment', sessionFilter: 'auto', minSaveSeconds: 0, folderTemplate: '', ffmpegPath: '', midSongStart: 'ask', partialSongs: 'keep', cutAfterRanOutSec: 1.2, cutAfterByHandSec: 0.25, autoCheckUpdates: true
      })
    renderPanel()

    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn.t load your settings/i)
    fireEvent.click(screen.getByRole('button', { name: /try again/i }))
    expect(await screen.findByText('Output Folder')).toBeInTheDocument()
  })

  it('shows the bitrate selector only for mp3 (the default format)', async () => {
    renderPanel()
    await screen.findByText('Output Folder')
    expect(screen.getByText('Bitrate')).toBeInTheDocument()
  })

  describe.each([
    ['mp3', true],
    ['opus', true],
    ['m4a', true],
    ['flac', false],
    ['wav', false]
  ] as const)('with the %s format', (format, hasBitrate) => {
    it(hasBitrate ? 'shows the Bitrate selector' : 'hides the Bitrate selector, which does not apply', async () => {
      window.electronAPI.getSettings = vi.fn().mockResolvedValue({
        outputDir: 'C:\\Music', format, bitrate: 128, deviceId: 'default',
        duplicateAction: 'increment', sessionFilter: 'auto', minSaveSeconds: 0, folderTemplate: '', ffmpegPath: '', midSongStart: 'ask', partialSongs: 'keep', cutAfterRanOutSec: 1.2, cutAfterByHandSec: 0.25, autoCheckUpdates: true
      })
      renderPanel()
      await screen.findByText('Output Folder')
      if (hasBitrate) expect(screen.getByText('Bitrate')).toBeInTheDocument()
      else expect(screen.queryByText('Bitrate')).not.toBeInTheDocument()
    })

    it('shows the extension in the folder example', async () => {
      window.electronAPI.getSettings = vi.fn().mockResolvedValue({
        outputDir: 'C:\\Music', format, bitrate: 128, deviceId: 'default',
        duplicateAction: 'increment', sessionFilter: 'auto', minSaveSeconds: 0, folderTemplate: '', ffmpegPath: '', midSongStart: 'ask', partialSongs: 'keep', cutAfterRanOutSec: 1.2, cutAfterByHandSec: 0.25, autoCheckUpdates: true
      })
      renderPanel()
      await screen.findByText('Output Folder')
      expect(screen.getByText(new RegExp(`One More Time\\.${format}`))).toBeInTheDocument()
    })
  })

  it('renders each section label as a real heading, not a plain div, so screen readers can navigate by heading', async () => {
    renderPanel()
    await screen.findByText('Output Folder')

    const headingNames = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)
    expect(headingNames).toEqual(['Output', 'Source', 'Behavior', 'Advanced', 'Updates'])
  })

  describe('values the app will not accept', () => {
    const settingsWith = (patch: Partial<UserSettings>): UserSettings => ({
      outputDir: 'D:\\Music', format: 'mp3', bitrate: 320, deviceId: 'default', duplicateAction: 'increment',
      sessionFilter: 'auto', minSaveSeconds: 0, folderTemplate: '', ffmpegPath: '', midSongStart: 'ask', partialSongs: 'keep', cutAfterRanOutSec: 1.2, cutAfterByHandSec: 0.25, autoCheckUpdates: true, ...patch
    })

    it('shows no warning for a full output folder and an empty or full .exe ffmpeg path', async () => {
      window.electronAPI.getSettings = vi.fn(() =>
        Promise.resolve(settingsWith({ ffmpegPath: 'C:\\Tools\\ffmpeg.exe' }))
      )
      renderPanel()
      await screen.findByText('Output Folder')
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('says a relative output folder is not saved', async () => {
      window.electronAPI.getSettings = vi.fn(() => Promise.resolve(settingsWith({ outputDir: 'Music' })))
      renderPanel()
      expect(await screen.findByRole('alert')).toHaveTextContent(/not saved.*full path/i)
    })

    it('says an ffmpeg path that is not a full .exe path is not saved', async () => {
      window.electronAPI.getSettings = vi.fn(() => Promise.resolve(settingsWith({ ffmpegPath: 'ffmpeg' })))
      renderPanel()
      expect(await screen.findByRole('alert')).toHaveTextContent(/not saved.*ffmpeg\.exe/i)
    })
  })

  describe('Media Source', () => {
    const withSource = (sessionFilter: string): void => {
      window.electronAPI.getSettings = vi.fn().mockResolvedValue({
        outputDir: 'C:\\Music', format: 'mp3', bitrate: 320, deviceId: 'default',
        duplicateAction: 'increment', sessionFilter, minSaveSeconds: 0, folderTemplate: '', ffmpegPath: '', midSongStart: 'ask', partialSongs: 'keep', cutAfterRanOutSec: 1.2, cutAfterByHandSec: 0.25, autoCheckUpdates: true
      })
    }

    it('names the app next to its song', async () => {
      withSource('Spotify.exe')
      window.electronAPI.listSessions = vi.fn().mockResolvedValue([
        { sourceAppId: 'Spotify.exe', title: 'One More Time', artist: 'Daft Punk', isPlaying: true, hasArtwork: true }
      ])
      renderPanel()
      expect(await screen.findByText('Spotify: Daft Punk — One More Time (Playing, Art)')).toBeInTheDocument()
    })

    it('still shows the chosen app while it is closed', async () => {
      withSource('Chromium.SQMKDU6YP47IOPXUYE7XS6SN3I')
      window.electronAPI.listSessions = vi.fn().mockResolvedValue([])
      renderPanel()
      expect(await screen.findByText('Chromium (Spotify or similar)')).toBeInTheDocument()
    })
  })

  describe('Save Into Folders', () => {
    const settingsWith = (folderTemplate: string): UserSettings => ({
      outputDir: 'D:\\Music', format: 'mp3', bitrate: 320, deviceId: 'default', duplicateAction: 'increment',
      sessionFilter: 'auto', minSaveSeconds: 0, folderTemplate, ffmpegPath: '', midSongStart: 'ask', partialSongs: 'keep', cutAfterRanOutSec: 1.2, cutAfterByHandSec: 0.25, autoCheckUpdates: true
    })

    it('defaults to one folder, with a preview showing the plain file path', async () => {
      window.electronAPI.getSettings = vi.fn(() => Promise.resolve(settingsWith('')))
      renderPanel()
      expect(await screen.findByText('Save Into Folders')).toBeInTheDocument()
      expect(screen.getByText('One folder (no subfolders)')).toBeInTheDocument()
      expect(screen.getByText('D:\\Music\\Daft Punk - One More Time.mp3')).toBeInTheDocument()
      expect(screen.queryByLabelText('Folder pattern')).not.toBeInTheDocument()
    })

    it('shows the chosen preset and a preview with the folders in it', async () => {
      window.electronAPI.getSettings = vi.fn(() => Promise.resolve(settingsWith('{artist}/{album}')))
      renderPanel()
      expect(await screen.findByText('By artist, then album')).toBeInTheDocument()
      expect(screen.getByText('D:\\Music\\Daft Punk\\Discovery\\Daft Punk - One More Time.mp3')).toBeInTheDocument()
      expect(screen.queryByLabelText('Folder pattern')).not.toBeInTheDocument()
    })

    it('a pattern that matches no preset opens in custom mode with its text editable and previewed', async () => {
      window.electronAPI.getSettings = vi.fn(() => Promise.resolve(settingsWith('{artist} ({year})')))
      renderPanel()
      const field = (await screen.findByLabelText('Folder pattern')) as HTMLInputElement
      expect(field.value).toBe('{artist} ({year})')
      expect(screen.getByText('Custom pattern…')).toBeInTheDocument()
      expect(screen.getByText(new RegExp(`Daft Punk \\(${new Date().getFullYear()}\\)`))).toBeInTheDocument()
    })

    it('editing the custom pattern saves it', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      try {
        const save = vi.fn(() => Promise.resolve())
        window.electronAPI.saveSettings = save
        window.electronAPI.getSettings = vi.fn(() => Promise.resolve(settingsWith('{artist} ({year})')))
        renderPanel()
        const field = await screen.findByLabelText('Folder pattern')
        fireEvent.change(field, { target: { value: '{date}/{artist}' } })
        await vi.advanceTimersByTimeAsync(1000) // the panel debounces saves
        expect(save).toHaveBeenCalledWith(expect.objectContaining({ folderTemplate: '{date}/{artist}' }))
      } finally {
        vi.useRealTimers()
      }
    })
  })
})

describe('SettingsPanel saving', () => {
  const stored: UserSettings = {
    outputDir: 'C:\\Music', format: 'mp3', bitrate: 320, deviceId: 'default', duplicateAction: 'increment',
    sessionFilter: 'auto', minSaveSeconds: 0, folderTemplate: '', ffmpegPath: '', midSongStart: 'ask', partialSongs: 'keep', cutAfterRanOutSec: 1.2, cutAfterByHandSec: 0.25, autoCheckUpdates: true
  }
  beforeEach(() => {
    resetSettingsCache()
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve(stored))
  })

  it('does not write an older device back after another screen (the setup wizard) saved a new one', async () => {
    const saveSettings = vi.fn(() => Promise.resolve())
    window.electronAPI.saveSettings = saveSettings
    renderPanel()
    const folder = await screen.findByDisplayValue('C:\\Music')

    // The wizard saves a different device while the panel stays mounted behind it.
    const wizard = renderHook(() => useSettings())
    await waitFor(() => expect(wizard.result.current.settings).not.toBeNull())
    await act(async () => {
      await wizard.result.current.save({ ...stored, deviceId: 'dshow:audio=CABLE Output' })
    })
    saveSettings.mockClear()

    fireEvent.change(folder, { target: { value: 'D:\\Tapes' } })
    await waitFor(() => expect(saveSettings).toHaveBeenCalledTimes(1), { timeout: 2000 })
    expect(saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({ outputDir: 'D:\\Tapes', deviceId: 'dshow:audio=CABLE Output' })
    )
  })

  it('says so and shows the stored value again when a save fails', async () => {
    window.electronAPI.saveSettings = vi.fn(() => Promise.reject(new Error('disk full')))
    renderPanel()
    const folder = await screen.findByDisplayValue('C:\\Music')

    fireEvent.change(folder, { target: { value: 'D:\\Tapes' } })

    expect(await screen.findByText(/couldn.t save your last change/i, undefined, { timeout: 2000 })).toBeInTheDocument()
    await waitFor(() => expect(screen.getByDisplayValue('C:\\Music')).toBeInTheDocument())

    // The next save that works clears the warning.
    window.electronAPI.saveSettings = vi.fn(() => Promise.resolve())
    fireEvent.change(screen.getByDisplayValue('C:\\Music'), { target: { value: 'E:\\Reels' } })
    await waitFor(() => expect(screen.queryByText(/couldn.t save your last change/i)).not.toBeInTheDocument(), {
      timeout: 2000
    })
  })
})


describe('SettingsPanel: incomplete songs', () => {
  const stored = (partialSongs?: UserSettings['partialSongs']): UserSettings =>
    ({
      outputDir: 'C:\\Music', format: 'mp3', bitrate: 320, deviceId: 'default', duplicateAction: 'increment',
      sessionFilter: 'auto', minSaveSeconds: 0, folderTemplate: '', ffmpegPath: '', midSongStart: 'ask',
      ...(partialSongs ? { partialSongs } : {})
    }) as UserSettings

  beforeEach(() => resetSettingsCache())

  it('shows the stored choice', async () => {
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve(stored('folder')))
    renderPanel()
    expect(await screen.findByText('Incomplete Songs')).toBeInTheDocument()
    expect(screen.getByText('Move them to a _partial folder')).toBeInTheDocument()
  })

  it('shows "keep" for settings saved before this option existed', async () => {
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve(stored()))
    renderPanel()
    await screen.findByText('Incomplete Songs')
    expect(screen.getByText('Keep them with the rest')).toBeInTheDocument()
  })

  it('shows the "don\'t save" choice', async () => {
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve(stored('skip')))
    renderPanel()
    await screen.findByText('Incomplete Songs')
    expect(screen.getByText("Don't save them")).toBeInTheDocument()
  })

  it('says a song with no known length is judged by its start, and what "don\'t save" also drops', async () => {
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve(stored('keep')))
    renderPanel()
    await screen.findByText('Incomplete Songs')
    expect(screen.getByText(/no known length is judged by its start alone/i)).toBeInTheDocument()
    expect(screen.getByText(/stop or pause yourself goes to the _partial folder/i)).toBeInTheDocument()
  })
})

describe('SettingsPanel: when recording starts mid-song', () => {
  const stored = (midSongStart?: UserSettings['midSongStart']): UserSettings =>
    ({
      outputDir: 'C:\\Music', format: 'mp3', bitrate: 320, deviceId: 'default', duplicateAction: 'increment',
      sessionFilter: 'auto', minSaveSeconds: 0, folderTemplate: '', ffmpegPath: '',
      ...(midSongStart ? { midSongStart } : {})
    }) as UserSettings

  beforeEach(() => resetSettingsCache())

  it('shows the stored choice', async () => {
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve(stored('restart')))
    renderPanel()
    expect(await screen.findByText('When Recording Starts Mid-Song')).toBeInTheDocument()
    expect(screen.getByText('Restart the song')).toBeInTheDocument()
  })

  it('shows "Ask me" for settings saved before this option existed', async () => {
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve(stored()))
    renderPanel()
    await screen.findByText('When Recording Starts Mid-Song')
    expect(screen.getByText('Ask me')).toBeInTheDocument()
  })

  it('warns that restarting is audible, and that "from here" files are marked', async () => {
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve(stored('ask')))
    renderPanel()
    await screen.findByText('When Recording Starts Mid-Song')
    expect(screen.getByText(/you will hear it/i)).toBeInTheDocument()
    expect(screen.getByText(/marked\s+as started late/i)).toBeInTheDocument()
  })
})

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

/** Opens a list the way the keyboard does; jsdom has no pointer capture, which a click needs. */
function openList(trigger: HTMLElement) {
  Element.prototype.scrollIntoView = () => {}
  fireEvent.keyDown(trigger, { key: 'ArrowDown' })
}

describe('SettingsPanel', () => {
  beforeEach(() => resetSettingsCache())

  it('never shows "Loading settings…" — an empty placeholder until they arrive, then the form', async () => {
    renderPanel()
    // The old text-bearing loading state is gone entirely.
    expect(screen.queryByText(/loading settings/i)).not.toBeInTheDocument()

    expect(await screen.findByText('Save to')).toBeInTheDocument()
    expect(screen.getByText('Format')).toBeInTheDocument()
    expect(screen.getByText('Audio device')).toBeInTheDocument()
    expect(screen.getByText('ffmpeg')).toBeInTheDocument()
  })

  it('renders the form on the very first render when settings were prefetched (revisiting the tab)', async () => {
    await prefetchSettings()
    renderPanel()
    // No await: with a warm cache the form is there synchronously, so there is nothing to flash.
    expect(screen.getByText('Save to')).toBeInTheDocument()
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
    expect(await screen.findByText('Save to')).toBeInTheDocument()
  })

  it('shows the bitrate selector only for mp3 (the default format)', async () => {
    renderPanel()
    await screen.findByText('Save to')
    expect(screen.getByRole('combobox', { name: 'Bitrate' })).toBeInTheDocument()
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
      await screen.findByText('Save to')
      if (hasBitrate) expect(screen.getByRole('combobox', { name: 'Bitrate' })).toBeInTheDocument()
      else expect(screen.queryByRole('combobox', { name: 'Bitrate' })).not.toBeInTheDocument()
    })

    it('shows the extension in the folder example', async () => {
      window.electronAPI.getSettings = vi.fn().mockResolvedValue({
        outputDir: 'C:\\Music', format, bitrate: 128, deviceId: 'default',
        duplicateAction: 'increment', sessionFilter: 'auto', minSaveSeconds: 0, folderTemplate: '', ffmpegPath: '', midSongStart: 'ask', partialSongs: 'keep', cutAfterRanOutSec: 1.2, cutAfterByHandSec: 0.25, autoCheckUpdates: true
      })
      renderPanel()
      await screen.findByText('Save to')
      expect(screen.getByText(new RegExp(`One More Time\\.${format}`))).toBeInTheDocument()
    })
  })

  it('renders each section label as a real heading, not a plain div, so screen readers can navigate by heading', async () => {
    renderPanel()
    await screen.findByText('Save to')

    const headingNames = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)
    expect(headingNames).toEqual(['Sound', 'Songs', 'Files', 'Look', 'App'])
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
      await screen.findByText('Save to')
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

  describe('Player to follow', () => {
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
      expect(await screen.findByText('Spotify: Daft Punk — One More Time')).toBeInTheDocument()
    })

    it('still shows the chosen app while it is closed', async () => {
      withSource('Chromium.SQMKDU6YP47IOPXUYE7XS6SN3I')
      window.electronAPI.listSessions = vi.fn().mockResolvedValue([])
      renderPanel()
      expect(await screen.findByText('Chromium-based app')).toBeInTheDocument()
    })
  })

  describe('Sort into folders', () => {
    const settingsWith = (folderTemplate: string): UserSettings => ({
      outputDir: 'D:\\Music', format: 'mp3', bitrate: 320, deviceId: 'default', duplicateAction: 'increment',
      sessionFilter: 'auto', minSaveSeconds: 0, folderTemplate, ffmpegPath: '', midSongStart: 'ask', partialSongs: 'keep', cutAfterRanOutSec: 1.2, cutAfterByHandSec: 0.25, autoCheckUpdates: true
    })

    it('defaults to one folder, with a preview showing the plain file path', async () => {
      window.electronAPI.getSettings = vi.fn(() => Promise.resolve(settingsWith('')))
      renderPanel()
      expect(await screen.findByText('Sort into folders')).toBeInTheDocument()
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
    expect(await screen.findByText('Incomplete songs')).toBeInTheDocument()
    expect(screen.getByText('Move to a _partial folder')).toBeInTheDocument()
  })

  it('shows "keep" for settings saved before this option existed', async () => {
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve(stored()))
    renderPanel()
    await screen.findByText('Incomplete songs')
    expect(screen.getByText('Keep with the rest')).toBeInTheDocument()
  })

  it('shows the "don\'t save" choice', async () => {
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve(stored('skip')))
    renderPanel()
    await screen.findByText('Incomplete songs')
    expect(screen.getByText('Don’t save them')).toBeInTheDocument()
  })

  it('says a song with no known length is judged by its start', async () => {
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve(stored('keep')))
    renderPanel()
    await screen.findByText('Incomplete songs')
    expect(screen.getByText(/no known length is judged by its\s+start alone/i)).toBeInTheDocument()
  })

  it('says what "don\'t save" drops, and what it keeps, before it is picked', async () => {
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve(stored('keep')))
    renderPanel()
    openList(await screen.findByRole('combobox', { name: 'Incomplete songs' }))
    const option = screen.getByRole('option', { name: 'Don’t save them' })
    expect(option).toHaveAccessibleDescription(/drops songs you skip past or start recording partway/i)
    expect(option).toHaveAccessibleDescription(/stop or pause the recording yourself, the song goes to _partial instead\.$/i)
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
    expect(await screen.findByText('Starting mid-song')).toBeInTheDocument()
    expect(screen.getByText('Restart the song')).toBeInTheDocument()
  })

  it('shows "Ask me" for settings saved before this option existed', async () => {
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve(stored()))
    renderPanel()
    await screen.findByText('Starting mid-song')
    expect(screen.getByText('Ask me')).toBeInTheDocument()
  })

  it('warns that restarting is audible, and that "from here" files are marked, before either is picked', async () => {
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve(stored('ask')))
    renderPanel()
    openList(await screen.findByRole('combobox', { name: 'Starting mid-song' }))
    expect(screen.getByRole('option', { name: 'Restart the song' })).toHaveAccessibleDescription(/you will hear it/i)
    expect(screen.getByRole('option', { name: 'Record from here' })).toHaveAccessibleDescription(/marked as started late/i)
  })
})

describe('SettingsPanel: every field can be told apart without seeing it', () => {
  const stored = (patch: Partial<UserSettings> = {}): UserSettings => ({
    outputDir: 'C:\\Music', format: 'mp3', bitrate: 320, deviceId: 'default', duplicateAction: 'increment',
    sessionFilter: 'auto', minSaveSeconds: 0, folderTemplate: '{artist} ({year})', ffmpegPath: '', midSongStart: 'ask',
    partialSongs: 'keep', cutAfterRanOutSec: 1.2, cutAfterByHandSec: 0.25, autoCheckUpdates: true, ...patch
  })
  beforeEach(() => {
    resetSettingsCache()
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve(stored()))
    window.electronAPI.getUpdateState = vi.fn(() => Promise.resolve({ kind: 'idle' as const, lastCheckedAt: null }))
  })

  it('gives every list, field, button and switch a name of its own', async () => {
    renderPanel()
    await screen.findByRole('switch')
    const controls = ['combobox', 'textbox', 'spinbutton', 'button', 'switch'].flatMap((role) => screen.getAllByRole(role))
    // jest-dom reports a control without a name by failing toHaveAccessibleName().
    for (const control of controls) expect(control).toHaveAccessibleName()
    for (const name of [
      'Audio device', 'Player to follow', 'Starting mid-song', 'Incomplete songs', 'Sort into folders', 'Format',
      'Bitrate', 'If the file already exists', 'Record button', 'Covers in the list'
    ]) {
      expect(screen.getByRole('combobox', { name })).toBeInTheDocument()
    }
    for (const name of ['Save to', 'Folder pattern', 'ffmpeg']) {
      expect(screen.getByRole('textbox', { name })).toBeInTheDocument()
    }
    expect(screen.getByRole('spinbutton', { name: /^skip recordings under/i })).toBeInTheDocument()
  })

  it('keeps a button\'s own name and describes it with the row it is in', async () => {
    renderPanel()
    const button = await screen.findByRole('button', { name: 'Calibrate cuts' })
    expect(button).toHaveAccessibleDescription(/where songs are cut.*set the cut by eye/i)
  })

  it('ties an error to the field it is about', async () => {
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve(stored({ outputDir: 'Music' })))
    renderPanel()
    const field = await screen.findByRole('textbox', { name: 'Save to' })
    expect(field).toBeInvalid()
    expect(field).toHaveAccessibleDescription(/not saved: enter a full path/i)
    expect(screen.getByRole('textbox', { name: 'ffmpeg' })).toBeValid()
  })

  it('keeps the help under "Skip recordings under" the same for every number, so its arrows stay put', async () => {
    renderPanel()
    const field = await screen.findByRole('spinbutton', { name: /^skip recordings under/i })
    const help = () => document.getElementById(field.getAttribute('aria-describedby')!)!.textContent
    const atZero = help()
    expect(atZero).toMatch(/shorter recordings are not saved/i)
    fireEvent.change(field, { target: { value: '1' } })
    expect(field).toHaveValue(1)
    expect(help()).toBe(atZero)
  })

  it('announces the example path when the folder settings change it', async () => {
    renderPanel()
    const folders = await screen.findByRole('combobox', { name: 'Sort into folders' })
    const example = document.getElementById('folder-example')!
    expect(example).toHaveAttribute('aria-live', 'polite')
    expect(example).toHaveTextContent(/C:\\Music\\Daft Punk \(\d{4}\)\\Daft Punk - One More Time\.mp3/)
    openList(folders)
    fireEvent.click(screen.getByRole('option', { name: 'By artist, then album' }))
    // The same element with a new text: a replaced element would not be read out.
    expect(document.getElementById('folder-example')).toBe(example)
    expect(example).toHaveTextContent('C:\\Music\\Daft Punk\\Discovery\\Daft Punk - One More Time.mp3')
  })

  it('describes the Bitrate list with the help of its row', async () => {
    renderPanel()
    expect(await screen.findByRole('combobox', { name: 'Bitrate' })).toHaveAccessibleDescription(
      /a higher bitrate sounds better and makes larger files/i
    )
  })

  it('puts the settings of a section in a named group', async () => {
    renderPanel()
    await screen.findByText('Save to')
    for (const name of ['Sound', 'Songs', 'Files', 'Look', 'App']) {
      expect(screen.getByRole('group', { name })).toBeInTheDocument()
    }
  })
})

describe('SettingsPanel: a choice says what it costs before it is picked', () => {
  const stored = (patch: Partial<UserSettings> = {}): UserSettings => ({
    outputDir: 'C:\\Music', format: 'mp3', bitrate: 320, deviceId: 'default', duplicateAction: 'increment',
    sessionFilter: 'auto', minSaveSeconds: 0, folderTemplate: '', ffmpegPath: '', midSongStart: 'ask',
    partialSongs: 'keep', cutAfterRanOutSec: 1.2, cutAfterByHandSec: 0.25, autoCheckUpdates: true, ...patch
  })
  beforeEach(() => {
    resetSettingsCache()
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve(stored()))
  })

  it('says that replacing a file deletes the older recording', async () => {
    renderPanel()
    openList(await screen.findByRole('combobox', { name: 'If the file already exists' }))
    expect(screen.getByRole('option', { name: 'Replace the old file' })).toHaveAccessibleDescription(
      'Permanently deletes the older recording once the new one is saved.'
    )
  })

  it.each([
    ['Starting mid-song', 4],
    ['Incomplete songs', 3],
    ['If the file already exists', 3],
    ['Format', 5]
  ])('describes every choice of "%s", not only some of them', async (name, count) => {
    renderPanel()
    openList(await screen.findByRole('combobox', { name }))
    const options = screen.getAllByRole('option')
    expect(options).toHaveLength(count)
    for (const option of options) expect(option).toHaveAccessibleDescription()
  })

  it('shows only the name of the choice in the closed list', async () => {
    renderPanel()
    expect(await screen.findByRole('combobox', { name: 'If the file already exists' })).toHaveTextContent(
      /^Save a numbered copy$/
    )
  })

  describe('the audio device', () => {
    const cable = { id: 'dshow:audio=CABLE Output (VB-Audio Virtual Cable)', name: 'CABLE Output (VB-Audio Virtual Cable)' }
    const mic = { id: 'dshow:audio=Microphone (USB)', name: 'Microphone (USB)' }

    it.each([
      ['a cable', cable.id, [{ id: 'default', name: `Automatic: ${cable.name}` }, cable, mic], /carries what your PC plays/i],
      ['a microphone', mic.id, [{ id: 'default', name: `Automatic: ${cable.name}` }, cable, mic], /may be a microphone, which records the room/i],
      ['Automatic, which stands for a cable', 'default', [{ id: 'default', name: `Automatic: ${cable.name}` }, mic, cable], /carries what your PC plays/i],
      // The label itself contains the words "virtual cable", which must not count as having one.
      ['Automatic, which stands for a microphone', 'default', [{ id: 'default', name: `Automatic: ${mic.name} (no virtual cable found)` }, mic], /may be a microphone, which records the room/i],
      ['Automatic with no devices', 'default', [{ id: 'default', name: 'Automatic (no capture device found)' }], /pick a device that carries your music/i],
      ['the player itself', 'player', [{ id: 'player', name: 'Music player only' }, { id: 'default', name: `Automatic: ${mic.name}` }, mic], /^records only the app that plays your music, and moves along/i],
      ['the player itself on a PC that cannot record it', 'player', [{ id: 'default', name: `Automatic: ${mic.name}` }, mic], /needs Windows 11/i],
      ['a device that is unplugged', 'dshow:audio=Gone', [{ id: 'default', name: `Automatic: ${cable.name}` }, cable], /isn’t in the list right now/i],
      ['an unplugged device when no other is left', 'dshow:audio=Gone', [{ id: 'default', name: 'Automatic (no capture device found)' }], /isn’t in the list right now/i],
      ['a device missing from a list that was cut short', 'dshow:audio=Gone', [{ id: 'default', name: 'Automatic', listing: 'incomplete' as const }, mic], /^the device search was cut short, so your device may be missing/i],
      ['a device that is in a list that was cut short', cable.id, [{ id: 'default', name: 'Automatic', listing: 'incomplete' as const }, cable], /carries what your PC plays/i],
      ['Automatic, which stands for a microphone because the list was cut short', 'default', [{ id: 'default', name: 'Automatic', listing: 'incomplete' as const }, mic], /may be a microphone, .* the device search was cut short, so a cable may be missing/i],
      ['a chosen device when the list could not be read', cable.id, [{ id: 'default', name: 'Automatic', listing: 'failed' as const }], /^autotape couldn’t read your audio devices/i],
      ['Automatic when the list could not be read', 'default', [{ id: 'default', name: 'Automatic', listing: 'failed' as const }], /^autotape couldn’t read your audio devices/i]
    ])('says what is known about the chosen device: %s', async (_case, deviceId, devices, says) => {
      window.electronAPI.getSettings = vi.fn(() => Promise.resolve(stored({ deviceId })))
      window.electronAPI.getAudioDevices = vi.fn(() => Promise.resolve(devices))
      renderPanel()
      const field = await screen.findByRole('combobox', { name: 'Audio device' })
      await waitFor(() => expect(field).toHaveAccessibleDescription(says))
    })

    it('says so when asking for the devices fails, and still offers Automatic', async () => {
      window.electronAPI.getSettings = vi.fn(() => Promise.resolve(stored({ deviceId: cable.id })))
      window.electronAPI.getAudioDevices = vi.fn(() => Promise.reject(new Error('no answer')))
      renderPanel()
      const field = await screen.findByRole('combobox', { name: 'Audio device' })
      await waitFor(() => expect(field).toHaveAccessibleDescription(/^autotape couldn’t read your audio devices/i))
      openList(field)
      expect(screen.getByRole('option', { name: /^automatic/i })).toBeInTheDocument()
    })

    it('does not call a device missing while the list is still loading', async () => {
      window.electronAPI.getSettings = vi.fn(() => Promise.resolve(stored({ deviceId: cable.id })))
      window.electronAPI.getAudioDevices = vi.fn(() => new Promise<never>(() => {}))
      renderPanel()
      expect(await screen.findByRole('combobox', { name: 'Audio device' })).toHaveAccessibleDescription(
        /^pick a device that carries your music/i
      )
    })
  })

  it('warns that "Record from here" is dropped when incomplete songs are not saved', async () => {
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve(stored({ partialSongs: 'skip' })))
    renderPanel()
    openList(await screen.findByRole('combobox', { name: 'Starting mid-song' }))
    expect(screen.getByRole('option', { name: 'Record from here' })).toHaveAccessibleDescription(/usually not saved/i)
  })

  it('lets "Skip recordings under" be empty while a new number is typed, and saves only numbers', async () => {
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve(stored({ minSaveSeconds: 30 })))
    window.electronAPI.saveSettings = vi.fn(() => Promise.resolve())
    const { unmount } = renderPanel()
    const field = await screen.findByRole('spinbutton', { name: /^skip recordings under/i })
    fireEvent.change(field, { target: { value: '' } })
    expect(field).toHaveValue(null)
    // Left empty: the stored number comes back, so the field never hides what is in force.
    fireEvent.blur(field)
    expect(field).toHaveValue(30)
    fireEvent.change(field, { target: { value: '' } })
    fireEvent.change(field, { target: { value: '45' } })
    expect(field).toHaveValue(45)
    unmount()
    expect(window.electronAPI.saveSettings).toHaveBeenCalledTimes(1)
    expect(window.electronAPI.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ minSaveSeconds: 45 }))
  })

  it('stops "Skip recordings under" at the longest time that is stored, so it never shows an unsaved number', async () => {
    const { unmount } = renderPanel()
    const field = await screen.findByRole('spinbutton', { name: /^skip recordings under/i })
    fireEvent.change(field, { target: { value: '99999' } })
    expect(field).toHaveValue(3600)
    window.electronAPI.saveSettings = vi.fn(() => Promise.resolve())
    unmount()
    expect(window.electronAPI.saveSettings).toHaveBeenLastCalledWith(expect.objectContaining({ minSaveSeconds: 3600 }))
  })

  it('says what a background update check shares, next to the switch that turns it off', async () => {
    window.electronAPI.getUpdateState = vi.fn(() => Promise.resolve({ kind: 'idle' as const, lastCheckedAt: null }))
    renderPanel()
    expect(await screen.findByRole('switch', { name: 'Check for updates automatically' })).toHaveAccessibleDescription(
      /contacts GitHub, which sees\s+your IP address/i
    )
  })
})

describe('SettingsPanel: finding ffmpeg', () => {
  const stored: UserSettings = {
    outputDir: 'C:\\Music', format: 'mp3', bitrate: 320, deviceId: 'default', duplicateAction: 'increment',
    sessionFilter: 'auto', minSaveSeconds: 0, folderTemplate: '', ffmpegPath: 'D:\\tools\\ffmpeg.exe', midSongStart: 'ask',
    partialSongs: 'keep', cutAfterRanOutSec: 1.2, cutAfterByHandSec: 0.25, autoCheckUpdates: true
  }
  beforeEach(() => {
    resetSettingsCache()
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve({ ...stored }))
    window.electronAPI.saveSettings = vi.fn(() => Promise.resolve())
  })

  it('keeps what was changed while the search was running', async () => {
    let found: (path: string) => void = () => {}
    window.electronAPI.detectFfmpeg = vi.fn(() => new Promise<string>((resolve) => { found = resolve }))
    const { unmount } = renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: 'Find ffmpeg automatically' }))
    fireEvent.change(screen.getByRole('spinbutton', { name: /^skip recordings under/i }), { target: { value: '30' } })
    await act(async () => found('C:\\found\\ffmpeg.exe'))
    expect(screen.getByRole('spinbutton', { name: /^skip recordings under/i })).toHaveValue(30)
    // Closing the page saves what is still waiting.
    unmount()
    expect(window.electronAPI.saveSettings).toHaveBeenLastCalledWith({ ...stored, minSaveSeconds: 30, ffmpegPath: '' })
  })

  it('keeps a path that was typed while the search was running', async () => {
    let found: (path: string) => void = () => {}
    window.electronAPI.detectFfmpeg = vi.fn(() => new Promise<string>((resolve) => { found = resolve }))
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: 'Find ffmpeg automatically' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'ffmpeg' }), { target: { value: 'E:\\new\\ffmpeg.exe' } })
    await act(async () => found('C:\\found\\ffmpeg.exe'))
    expect(screen.getByRole('textbox', { name: 'ffmpeg' })).toHaveValue('E:\\new\\ffmpeg.exe')
  })

  it('keeps your own path when the search finds nothing', async () => {
    window.electronAPI.detectFfmpeg = vi.fn(() => Promise.resolve(''))
    const { unmount } = renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: 'Find ffmpeg automatically' }))
    await act(async () => {})
    expect(screen.getByRole('textbox', { name: 'ffmpeg' })).toHaveValue('D:\\tools\\ffmpeg.exe')
    unmount()
    expect(window.electronAPI.saveSettings).not.toHaveBeenCalled()
  })

  it('says your own copy is used only when there is a path', async () => {
    renderPanel()
    const field = await screen.findByRole('textbox', { name: 'ffmpeg' })
    expect(field).toHaveAccessibleDescription(/using your own copy/i)
    fireEvent.change(field, { target: { value: '  ' } })
    expect(field).toHaveAccessibleDescription(/leave empty to find it automatically/i)
  })
})

describe('SettingsPanel: changing the format', () => {
  it('moves the bitrate to the closest one the new format offers', async () => {
    resetSettingsCache()
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve({
      outputDir: 'C:\\Music', format: 'mp3', bitrate: 320, deviceId: 'default', duplicateAction: 'increment',
      sessionFilter: 'auto', minSaveSeconds: 0, folderTemplate: '', ffmpegPath: '', midSongStart: 'ask',
      partialSongs: 'keep', cutAfterRanOutSec: 1.2, cutAfterByHandSec: 0.25, autoCheckUpdates: true
    } as UserSettings))
    renderPanel()
    openList(await screen.findByRole('combobox', { name: 'Format' }))
    fireEvent.keyDown(screen.getByRole('option', { name: 'Opus' }), { key: 'Enter' })
    expect(await screen.findByRole('combobox', { name: 'Format' })).toHaveTextContent('Opus')
    expect(screen.getByRole('combobox', { name: 'Bitrate' })).toHaveTextContent('192 kbps')
  })
})

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetSettingsCache } from '../hooks/useIpc'
import { ONBOARDING_KEY, OnboardingWizard } from './OnboardingWizard'
import type { AudioDevice, GsmtcTrack, UserSettings } from '../types'

const stored: UserSettings = {
  outputDir: 'D:\\Tapes', format: 'mp3', bitrate: 320, deviceId: 'player', duplicateAction: 'increment',
  sessionFilter: 'auto', minSaveSeconds: 0, folderTemplate: '', ffmpegPath: '', midSongStart: 'ask', partialSongs: 'keep',
  cutAfterRanOutSec: 1.3, cutAfterByHandSec: 0.25, autoCheckUpdates: true
}
const PLAYER: AudioDevice = { id: 'player', name: 'Music player only' }
const CABLE: AudioDevice = { id: 'cable', name: 'CABLE Output (VB-Audio Virtual Cable)' }
const MIC: AudioDevice = { id: 'mic', name: 'Microphone (Realtek)' }
const auto = (listing?: AudioDevice['listing']): AudioDevice => ({ id: 'default', name: 'Automatic', ...(listing ? { listing } : {}) })
const song = (over: Partial<GsmtcTrack> = {}): GsmtcTrack => ({
  title: 'Paper Satellites', artist: 'The Lanterns', album: '', albumArtFile: '', sourceAppId: 'MusicPlayer.exe', isPlaying: true, ...over
})

const button = (name: RegExp): HTMLElement => screen.getByRole('button', { name })
const playerChoice = (): HTMLElement => screen.getByRole('radio', { name: /music player only/i })
const deviceChoice = (): HTMLElement => screen.getByRole('radio', { name: /a sound device/i })

/** Opens the wizard and waits until step 1 has its devices. */
async function open({ settings = {}, devices = [PLAYER, auto(), CABLE, MIC], onComplete = vi.fn(), onCancel }: {
  settings?: Partial<UserSettings>
  devices?: AudioDevice[]
  onComplete?: () => void
  onCancel?: () => void
} = {}) {
  vi.spyOn(window.electronAPI, 'getSettings').mockResolvedValue({ ...stored, ...settings })
  vi.spyOn(window.electronAPI, 'getAudioDevices').mockResolvedValue(devices)
  const save = vi.spyOn(window.electronAPI, 'saveSettings').mockResolvedValue(undefined)
  render(<OnboardingWizard onComplete={onComplete} onCancel={onCancel} />)
  await waitFor(() => expect(screen.queryByText(/looking for your sound devices|loading your settings/i)).not.toBeInTheDocument())
  return { save, onComplete }
}
async function openFolderStep(options: Parameters<typeof open>[0] = {}) {
  const opened = await open(options)
  fireEvent.click(button(/^continue/i))
  await screen.findByRole('heading', { name: /where should your songs go/i })
  return opened
}

beforeEach(() => {
  resetSettingsCache() // settings are cached app-wide; don't inherit another test's
  localStorage.removeItem(ONBOARDING_KEY)
})

describe('OnboardingWizard as a dialog', () => {
  it('moves focus in on open and gives it back when closed', async () => {
    const opener = document.createElement('button')
    document.body.appendChild(opener)
    opener.focus()
    const { unmount } = render(<OnboardingWizard onComplete={vi.fn()} />)
    expect(screen.getByRole('dialog', { name: /autotape setup/i })).toContainElement(document.activeElement as HTMLElement)
    unmount()
    expect(document.activeElement).toBe(opener)
    opener.remove()
  })

  it('keeps Tab and Shift+Tab inside', async () => {
    await open({ onCancel: vi.fn() })
    button(/^continue/i).focus()
    fireEvent.keyDown(button(/^continue/i), { key: 'Tab' })
    expect(document.activeElement).toBe(button(/close/i))
    fireEvent.keyDown(button(/close/i), { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(button(/^continue/i))
  })

  it('can only be closed when it was opened from Settings', async () => {
    await open()
    expect(screen.queryByRole('button', { name: /close/i })).not.toBeInTheDocument()
  })
})

describe('OnboardingWizard: recording the player', () => {
  it('has the player chosen, with no list and no word about a virtual cable to install', async () => {
    const { save } = await openFolderStep()
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'player' }))
    fireEvent.click(button(/back/i))
    expect(playerChoice()).toBeChecked()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.queryByText(/install/i)).not.toBeInTheDocument()
  })

  it('shows the song that plays as soon as the player reports it, and does not need one to go on', async () => {
    let report: (t: GsmtcTrack) => void = () => {}
    vi.spyOn(window.electronAPI, 'onTrackChanged').mockImplementation((cb) => { report = cb; return () => {} })
    await open()
    expect(screen.getByRole('status')).toHaveTextContent(/play a song/i)
    expect(button(/^continue/i)).toBeEnabled()
    act(() => report(song()))
    expect(screen.getByRole('status')).toHaveTextContent('Paper SatellitesPlaying in MusicPlayer')
    act(() => report(song({ isPlaying: false, sourceAppId: undefined })))
    expect(screen.getByRole('status')).toHaveTextContent(/^Paper SatellitesPaused$/)
  })

  it('falls back to the note picture when a cover cannot be shown, and tries the next cover', async () => {
    let report: (t: GsmtcTrack) => void = () => {}
    vi.spyOn(window.electronAPI, 'onTrackChanged').mockImplementation((cb) => { report = cb; return () => {} })
    await open()
    const cover = (): HTMLImageElement | null => screen.getByRole('status').querySelector('img')
    act(() => report(song({ albumArtFile: 'C:\\art\\1.png' })))
    fireEvent.error(cover()!)
    expect(cover()).toBeNull()
    act(() => report(song({ albumArtFile: 'C:\\art\\2.png' })))
    expect(cover()?.src).toContain('2.png')
  })

  it('has it chosen when the settings arrive after the step is shown', async () => {
    let arrive: (s: UserSettings) => void = () => {}
    vi.spyOn(window.electronAPI, 'getSettings').mockReturnValue(new Promise((resolve) => { arrive = resolve }))
    vi.spyOn(window.electronAPI, 'getAudioDevices').mockResolvedValue([PLAYER, auto()])
    render(<OnboardingWizard onComplete={vi.fn()} />)
    await screen.findAllByRole('radio')
    expect(playerChoice()).not.toBeChecked()
    expect(deviceChoice()).not.toBeChecked()
    expect(button(/^continue/i)).toBeDisabled()
    await act(async () => arrive(stored))
    expect(playerChoice()).toBeChecked()
    expect(button(/^continue/i)).toBeEnabled()
  })
})

describe('OnboardingWizard: recording a device', () => {
  it('keeps a saved device chosen, and goes back to it after a look at the player', async () => {
    const { save } = await open({ settings: { deviceId: 'cable' } })
    expect(deviceChoice()).toBeChecked()
    expect(screen.getByRole('combobox')).toHaveTextContent('CABLE Output')
    fireEvent.click(playerChoice())
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    fireEvent.click(deviceChoice())
    expect(screen.getByRole('combobox')).toHaveTextContent('CABLE Output')
    fireEvent.click(button(/^continue/i))
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'cable' })))
  })

  it('starts with Automatic when no device was picked before', async () => {
    const { save } = await open()
    fireEvent.click(deviceChoice())
    expect(screen.getByRole('combobox')).toHaveTextContent('Automatic')
    fireEvent.click(button(/^continue/i))
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'default' })))
  })

  it.each<[string, string, AudioDevice[], RegExp]>([
    ['a cable', 'cable', [PLAYER, auto(), CABLE], /carries sound from your pc/i],
    ['Automatic with a cable', 'default', [PLAYER, auto(), MIC, CABLE], /carries sound from your pc/i],
    ['a microphone', 'mic', [PLAYER, auto(), MIC], /may be a microphone.*install the free vb-cable/i],
    ['a microphone next to a cable', 'mic', [PLAYER, auto(), MIC, CABLE], /may be a microphone.*pick a virtual cable or stereo mix from the list\.$/i],
    ['a microphone after a search that broke off', 'mic', [PLAYER, auto('incomplete'), MIC], /may be a microphone.*may be missing from this list\.$/i],
    // Its label can mention Stereo Mix; what counts is the device it stands for.
    ['Automatic without a cable', 'default', [PLAYER, { id: 'default', name: 'Automatic: Stereo Mix' }, MIC], /may be a microphone/i],
    ['no device at all', 'default', [PLAYER, auto()], /lists no sound device/i],
    ['a device that is gone', 'gone', [PLAYER, auto(), CABLE], /isn’t in the list right now/i],
    ['Automatic on a microphone after a search that broke off', 'default', [PLAYER, auto('incomplete'), MIC], /may be a microphone.*cut short.*cable may be missing/i],
    ['a search that broke off before any device', 'default', [PLAYER, auto('incomplete')], /cut short.*continue with automatic/i],
    ['a list that could not be read', 'default', [PLAYER, auto('failed')], /couldn’t read your sound devices/i]
  ])('says what will be recorded: %s', async (_what, deviceId, devices, text) => {
    await open({ settings: { deviceId }, devices })
    expect(screen.getByText((_t, el) => el?.tagName === 'P' && text.test(el.textContent ?? ''))).toBeInTheDocument()
    if (devices.some((d) => d.listing)) expect(screen.queryByText(/install the free/i)).not.toBeInTheDocument()
  })
})

describe('OnboardingWizard on a PC that cannot record the player', () => {
  it('goes straight to the devices and says why', async () => {
    await open({ settings: { deviceId: 'default' }, devices: [auto(), CABLE] })
    expect(screen.queryByRole('radio')).not.toBeInTheDocument()
    expect(screen.getByText(/needs windows 11/i)).toBeInTheDocument()
    expect(screen.getByRole('combobox')).toHaveTextContent('Automatic')
  })

  it('uses Automatic when the saved settings name the player, as after a move from a newer PC', async () => {
    const { save } = await open({ devices: [auto(), CABLE] })
    expect(screen.getByRole('combobox')).toHaveTextContent('Automatic')
    fireEvent.click(button(/^continue/i))
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'default' })))
  })

  it('says nothing about Windows when the devices could not be read', async () => {
    vi.spyOn(window.electronAPI, 'getSettings').mockResolvedValue({ ...stored, deviceId: 'default' })
    vi.spyOn(window.electronAPI, 'getAudioDevices').mockRejectedValue(new Error('no answer'))
    render(<OnboardingWizard onComplete={vi.fn()} />)
    expect(await screen.findByRole('combobox')).toHaveTextContent(/devices couldn’t be read/i)
    expect(screen.queryByText(/windows 11/i)).not.toBeInTheDocument()
    expect(screen.getByText(/couldn’t read your sound devices/i)).toBeInTheDocument()
  })
})

describe('OnboardingWizard: where to save', () => {
  it('shows where a song will go, with the saved format and folders', async () => {
    await openFolderStep({ settings: { format: 'flac', folderTemplate: '{artist}/{album}' } })
    expect(screen.getByText('D:\\Tapes\\Artist\\Album\\Artist - Title.flac')).toBeInTheDocument()
    expect(screen.getByText(/saves songs as FLAC/i)).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('blocks finishing with a relative path, and says why', async () => {
    await openFolderStep({ settings: { outputDir: 'Music' } })
    expect(button(/finish setup/i)).toBeDisabled()
    expect(screen.getByRole('alert')).toHaveTextContent(/full path/i)
    expect(screen.queryByText(/example/i)).not.toBeInTheDocument()
  })

  it('takes the folder from Browse, keeps the old one when that is cancelled, and remembers it over Back', async () => {
    const pick = vi.spyOn(window.electronAPI, 'pickOutputDir').mockResolvedValueOnce('E:\\Songs').mockResolvedValue(null)
    const { save } = await openFolderStep()
    const folder = (): HTMLElement => screen.getByRole('textbox', { name: 'Folder' })
    fireEvent.click(button(/browse/i))
    await waitFor(() => expect(folder()).toHaveValue('E:\\Songs'))
    await act(async () => { fireEvent.click(button(/browse/i)) })
    expect(pick).toHaveBeenCalledTimes(2)
    expect(folder()).toHaveValue('E:\\Songs')
    fireEvent.click(button(/back/i))
    fireEvent.click(button(/^continue/i))
    await waitFor(() => expect(folder()).toHaveValue('E:\\Songs'))
    fireEvent.click(button(/finish setup/i))
    await waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ outputDir: 'E:\\Songs', deviceId: 'player' })))
  })
})

describe('OnboardingWizard when settings cannot be loaded or saved', () => {
  it('keeps Continue off and offers a retry when settings failed to load, then recovers', async () => {
    vi.spyOn(window.electronAPI, 'getSettings').mockRejectedValueOnce(new Error('ipc down')).mockResolvedValue(stored)
    vi.spyOn(window.electronAPI, 'getAudioDevices').mockResolvedValue([PLAYER, auto()])
    render(<OnboardingWizard onComplete={vi.fn()} />)
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn.t load your settings/i)
    expect(button(/^continue/i)).toBeDisabled()
    fireEvent.click(button(/try again/i))
    await waitFor(() => expect(button(/^continue/i)).toBeEnabled())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('stays open, says so, and does not mark setup done while a save fails', async () => {
    const { save, onComplete } = await open()
    save.mockRejectedValue(new Error('disk full'))
    fireEvent.click(button(/^continue/i))
    // The device save failed: the wizard must not move on to the next step.
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn.t save/i)
    expect(screen.queryByRole('heading', { name: /where should/i })).not.toBeInTheDocument()

    save.mockResolvedValue(undefined)
    fireEvent.click(button(/^continue/i))
    await screen.findByRole('heading', { name: /where should/i })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    save.mockRejectedValue(new Error('disk full'))
    fireEvent.click(button(/finish setup/i))
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn.t save/i)
    expect(onComplete).not.toHaveBeenCalled()
    expect(localStorage.getItem(ONBOARDING_KEY)).toBeNull()

    // The message belongs to that try, not to the step before it.
    fireEvent.click(button(/back/i))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    save.mockResolvedValue(undefined)
    fireEvent.click(button(/^continue/i))
    await screen.findByRole('heading', { name: /where should/i })
    fireEvent.click(button(/finish setup/i))
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1))
    expect(localStorage.getItem(ONBOARDING_KEY)).toBe('1')
  })

  it('can not be closed, and keeps the folder as it is, while the last save is running', async () => {
    const onCancel = vi.fn()
    const { save, onComplete } = await openFolderStep({ onCancel })
    let done: () => void = () => {}
    save.mockReturnValue(new Promise((resolve) => { done = () => resolve(undefined) }))
    fireEvent.click(button(/finish setup/i))
    expect(button(/close/i)).toBeDisabled()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCancel).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', { name: 'Folder' })).toHaveAttribute('readonly')
    expect(button(/browse/i)).toBeDisabled()
    await act(async () => done())
    expect(onComplete).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('ignores a second click while a save is running, and does not lose a change made meanwhile', async () => {
    const { save } = await open()
    let done: () => void = () => {}
    save.mockReturnValue(new Promise((resolve) => { done = () => resolve(undefined) }))
    fireEvent.click(button(/^continue/i))
    expect(button(/^continue/i)).toBeDisabled()
    fireEvent.click(button(/^continue/i))
    fireEvent.click(deviceChoice()) // changed while the first answer was being saved
    await act(async () => done())
    expect(save).toHaveBeenCalledTimes(1)
    fireEvent.click(button(/finish setup/i))
    await waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ deviceId: 'default' })))
  })
})

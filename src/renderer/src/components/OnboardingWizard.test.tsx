import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetSettingsCache } from '../hooks/useIpc'
import { ONBOARDING_KEY, OnboardingWizard } from './OnboardingWizard'
import type { AudioDevice } from '../types'

describe('OnboardingWizard', () => {
  it('moves initial focus into the dialog instead of leaving it on <body>', async () => {
    render(<OnboardingWizard onComplete={vi.fn()} />)
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('button', { name: /get started/i }))
    })
  })

  it('restores focus to the previously-focused element on unmount', async () => {
    const opener = document.createElement('button')
    opener.textContent = 'Open wizard'
    document.body.appendChild(opener)
    opener.focus()
    expect(document.activeElement).toBe(opener)

    const { unmount } = render(<OnboardingWizard onComplete={vi.fn()} />)
    await waitFor(() => {
      expect(document.activeElement).not.toBe(opener)
    })

    unmount()
    expect(document.activeElement).toBe(opener)
    opener.remove()
  })

  it('wraps Tab from the last focusable element back to the first, trapping focus inside the dialog', async () => {
    render(<OnboardingWizard onComplete={vi.fn()} onCancel={vi.fn()} />)
    // DOM order within the dialog is header (Close) then step body (Get
    // started), so Close is the first stop and Get started the last.
    const closeButton = screen.getByRole('button', { name: /close/i })
    const getStarted = screen.getByRole('button', { name: /get started/i })

    getStarted.focus()
    expect(document.activeElement).toBe(getStarted)

    fireEvent.keyDown(getStarted, { key: 'Tab' })
    expect(document.activeElement).toBe(closeButton)
  })

  it('wraps Shift+Tab from the first focusable element back to the last', async () => {
    render(<OnboardingWizard onComplete={vi.fn()} onCancel={vi.fn()} />)
    const closeButton = screen.getByRole('button', { name: /close/i })
    const getStarted = screen.getByRole('button', { name: /get started/i })

    await waitFor(() => expect(document.activeElement).toBe(closeButton))

    fireEvent.keyDown(closeButton, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(getStarted)
  })
})

describe('OnboardingWizard device step', () => {
  async function openDeviceStep(devices: AudioDevice[]) {
    vi.spyOn(window.electronAPI, 'getAudioDevices').mockResolvedValue(devices)
    render(<OnboardingWizard onComplete={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /get started/i }))
    await screen.findByRole('heading', { name: 'Audio Capture Device' })
  }

  it('does not claim a default output device works for most setups', async () => {
    await openDeviceStep([{ id: 'default', name: 'Automatic: Microphone (Realtek) (no virtual cable found)' }])
    expect(screen.queryByText(/default audio output/i)).not.toBeInTheDocument()
    expect(screen.getByText(/a microphone won't work/i)).toBeInTheDocument()
  })

  it('still warns that no virtual cable was found when only the Automatic entry names one', async () => {
    // Automatic's label can mention Stereo Mix, but if no real loopback device is listed
    // the user still needs to be told.
    await openDeviceStep([
      { id: 'default', name: 'Automatic: Stereo Mix (Realtek)' },
      { id: 'dshow:audio=Microphone', name: 'Microphone (Realtek)' }
    ])
    expect(await screen.findByText(/no virtual audio cable detected/i)).toBeInTheDocument()
  })

  it('does not keep loading forever when the devices cannot be read', async () => {
    vi.spyOn(window.electronAPI, 'getAudioDevices').mockRejectedValue(new Error('no answer'))
    render(<OnboardingWizard onComplete={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /get started/i }))
    expect(await screen.findByRole('combobox')).toHaveTextContent(/devices couldn’t be read/i)
    expect(screen.queryByText(/loading devices/i)).not.toBeInTheDocument()
    expect(screen.getByText(/autotape couldn’t read your audio devices/i)).toBeInTheDocument()
    expect(screen.queryByText(/no virtual audio cable detected/i)).not.toBeInTheDocument()
  })

  it('does not say there is no cable when the search was cut short', async () => {
    await openDeviceStep([
      { id: 'default', name: 'Automatic: Microphone (Realtek)', listing: 'incomplete' },
      { id: 'dshow:audio=Microphone', name: 'Microphone (Realtek)' }
    ])
    expect(await screen.findByText(/a virtual audio cable may be missing from this list/i)).toBeInTheDocument()
    expect(screen.queryByText(/no virtual audio cable detected/i)).not.toBeInTheDocument()
  })
})

describe('OnboardingWizard save location step', () => {
  async function openOutputStep(outputDir: string) {
    resetSettingsCache() // settings are cached app-wide; don't inherit another test's
    vi.spyOn(window.electronAPI, 'getSettings').mockResolvedValue({
      outputDir, format: 'mp3', bitrate: 320, deviceId: 'default', duplicateAction: 'increment',
      sessionFilter: 'auto', minSaveSeconds: 0, folderTemplate: '', ffmpegPath: '', midSongStart: 'ask', partialSongs: 'keep', cutAfterRanOutSec: 1.2, cutAfterByHandSec: 0.25, autoCheckUpdates: true
    })
    vi.spyOn(window.electronAPI, 'getAudioDevices').mockResolvedValue([{ id: 'default', name: 'Automatic' }])
    render(<OnboardingWizard onComplete={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /get started/i }))
    await screen.findByRole('heading', { name: 'Audio Capture Device' })
    fireEvent.click(await screen.findByRole('button', { name: /^continue/i }))
    await screen.findByRole('heading', { name: 'Save Location' })
  }

  it('lets setup finish with a full path', async () => {
    await openOutputStep('D:\\Tapes')
    expect(screen.getByRole('button', { name: /finish setup/i })).toBeEnabled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('blocks finishing with a relative path, and says why', async () => {
    await openOutputStep('Music')
    expect(screen.getByRole('button', { name: /finish setup/i })).toBeDisabled()
    expect(screen.getByRole('alert')).toHaveTextContent(/full path/i)
  })
})

describe('OnboardingWizard when settings cannot be loaded or saved', () => {
  const stored = {
    outputDir: 'D:\\Tapes', format: 'mp3', bitrate: 320, deviceId: 'default', duplicateAction: 'increment',
    sessionFilter: 'auto', minSaveSeconds: 0, folderTemplate: '', ffmpegPath: '', midSongStart: 'ask', partialSongs: 'keep', cutAfterRanOutSec: 1.2, cutAfterByHandSec: 0.25, autoCheckUpdates: true
  } as const

  beforeEach(() => {
    resetSettingsCache()
    localStorage.removeItem(ONBOARDING_KEY)
    vi.spyOn(window.electronAPI, 'getAudioDevices').mockResolvedValue([{ id: 'default', name: 'Automatic' }])
  })

  it('keeps Continue off and offers a retry when settings failed to load, then recovers', async () => {
    vi.spyOn(window.electronAPI, 'getSettings').mockRejectedValueOnce(new Error('ipc down')).mockResolvedValue(stored)
    render(<OnboardingWizard onComplete={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /get started/i }))
    await screen.findByRole('heading', { name: 'Audio Capture Device' })

    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn.t load your settings/i)
    expect(screen.getByRole('button', { name: /^continue/i })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: /try again/i }))
    await waitFor(() => expect(screen.getByRole('button', { name: /^continue/i })).toBeEnabled())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('stays open, says so, and does not mark setup done when the final save fails', async () => {
    vi.spyOn(window.electronAPI, 'getSettings').mockResolvedValue(stored)
    vi.spyOn(window.electronAPI, 'saveSettings').mockRejectedValue(new Error('disk full'))
    const onComplete = vi.fn()
    render(<OnboardingWizard onComplete={onComplete} />)
    fireEvent.click(screen.getByRole('button', { name: /get started/i }))
    await screen.findByRole('heading', { name: 'Audio Capture Device' })
    await waitFor(() => expect(screen.getByRole('button', { name: /^continue/i })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: /^continue/i }))
    // The device save fails too: the wizard must not move on to the next step.
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn.t save/i)
    expect(screen.queryByRole('heading', { name: 'Save Location' })).not.toBeInTheDocument()

    // Once saving works, Continue then Finish go through and only then is setup marked done.
    vi.spyOn(window.electronAPI, 'saveSettings').mockResolvedValue(undefined)
    fireEvent.click(screen.getByRole('button', { name: /^continue/i }))
    await screen.findByRole('heading', { name: 'Save Location' })
    expect(onComplete).not.toHaveBeenCalled()
    expect(localStorage.getItem(ONBOARDING_KEY)).toBeNull()

    vi.spyOn(window.electronAPI, 'saveSettings').mockRejectedValue(new Error('disk full'))
    fireEvent.click(screen.getByRole('button', { name: /finish setup/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn.t save/i)
    expect(onComplete).not.toHaveBeenCalled()
    expect(localStorage.getItem(ONBOARDING_KEY)).toBeNull()

    vi.spyOn(window.electronAPI, 'saveSettings').mockResolvedValue(undefined)
    fireEvent.click(screen.getByRole('button', { name: /finish setup/i }))
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1))
    expect(localStorage.getItem(ONBOARDING_KEY)).toBe('1')
  })
})

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UpdateState } from '../types'
import { UPDATE_PROMPT_DISMISSED_KEY, UpdatePrompt } from './UpdatePrompt'

const NOTES = '### Added\n\n- **FLAC output** Pick it in **Settings**.\n\n### Fixed\n\n- **Crash** on `start`.'
const available: UpdateState = { kind: 'available', version: '2.8.0', sizeBytes: 157_670_131, notes: NOTES }

/** Shows the prompt with the main process in `state`; returns a way to push the next state. */
function renderPrompt(state: UpdateState, suppressed = false) {
  let push: (s: UpdateState) => void = () => {}
  vi.spyOn(window.electronAPI, 'getUpdateState').mockResolvedValue(state)
  vi.spyOn(window.electronAPI, 'getAppVersion').mockResolvedValue('2.7.2')
  vi.spyOn(window.electronAPI, 'onUpdateState').mockImplementation((cb) => {
    push = cb
    return () => {}
  })
  const view = render(<UpdatePrompt suppressed={suppressed} />)
  return {
    ...view,
    push: (s: UpdateState) => act(() => push(s)),
    setSuppressed: (v: boolean) => view.rerender(<UpdatePrompt suppressed={v} />)
  }
}

beforeEach(() => localStorage.removeItem(UPDATE_PROMPT_DISMISSED_KEY))
afterEach(() => vi.restoreAllMocks())

describe('UpdatePrompt', () => {
  it('opens for a new version with its notes, the size and the current version', async () => {
    renderPrompt(available)
    const dialog = await screen.findByRole('dialog', { name: 'Version 2.8.0 is available' })
    expect(within(dialog).getByText('Added')).toBeInTheDocument()
    expect(within(dialog).getByText('Fixed')).toBeInTheDocument()
    expect(within(dialog).getByText('FLAC output')).toBeInTheDocument()
    expect(within(dialog).getByText('start').tagName).toBe('CODE')
    await waitFor(() => expect(within(dialog).getByText('You have 2.7.2 · 150.4 MB to download')).toBeInTheDocument())
    expect(within(dialog).getByRole('button', { name: 'Download' })).toBeInTheDocument()
  })

  it('draws notes as text, never as markup', async () => {
    renderPrompt({ ...available, notes: '- <img src=x onerror=alert(1)> [click](https://evil.example)' })
    const dialog = await screen.findByRole('dialog')
    expect(dialog.querySelector('img')).toBeNull()
    expect(dialog.querySelector('a')).toBeNull()
    expect(within(dialog).getByText('<img src=x onerror=alert(1)> click')).toBeInTheDocument()
  })

  it('says so when the release has no notes', async () => {
    renderPrompt({ kind: 'available', version: '2.8.0', sizeBytes: 1_000_000 })
    expect(await screen.findByText('No release notes were published for this version.')).toBeInTheDocument()
  })

  it('stays closed when nothing new is there, or while the user is recording or in another dialog', async () => {
    const { unmount } = renderPrompt({ kind: 'up-to-date', checkedAt: 1 })
    await waitFor(() => expect(window.electronAPI.getUpdateState).toHaveBeenCalled())
    await act(async () => {})
    expect(screen.queryByRole('dialog')).toBeNull()
    unmount()

    const { setSuppressed } = renderPrompt(available, true)
    await waitFor(() => expect(window.electronAPI.getUpdateState).toHaveBeenCalled())
    await act(async () => {})
    expect(screen.queryByRole('dialog')).toBeNull()
    setSuppressed(false)
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
  })

  it('"Later" closes it and remembers the version, so it does not open again for it', async () => {
    const first = renderPrompt(available)
    fireEvent.click(await screen.findByRole('button', { name: 'Later' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(localStorage.getItem(UPDATE_PROMPT_DISMISSED_KEY)).toBe('2.8.0')
    first.unmount()

    // Next start: the same version is found again, and stays quiet.
    renderPrompt(available)
    await act(async () => {})
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('Escape and a click outside count as "Later"', async () => {
    renderPrompt(available)
    await screen.findByRole('dialog')
    // The key listener is attached in an effect; press until it is there.
    await waitFor(() => {
      fireEvent.keyDown(window, { key: 'Escape' })
      expect(screen.queryByRole('dialog')).toBeNull()
    })
    expect(localStorage.getItem(UPDATE_PROMPT_DISMISSED_KEY)).toBe('2.8.0')
  })

  it('a click on the backdrop counts as "Later"', async () => {
    renderPrompt(available)
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(dialog.firstElementChild as HTMLElement)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(localStorage.getItem(UPDATE_PROMPT_DISMISSED_KEY)).toBe('2.8.0')
  })

  it('"Later" during a download closes it and leaves the finished download to Settings', async () => {
    vi.spyOn(window.electronAPI, 'downloadUpdate').mockResolvedValue({ kind: 'unsupported', reason: '' })
    const { push } = renderPrompt(available)
    fireEvent.click(await screen.findByRole('button', { name: 'Download' }))
    await push({ kind: 'downloading', version: '2.8.0', percent: 30 })
    fireEvent.click(screen.getByRole('button', { name: 'Later' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    await push({ kind: 'ready', version: '2.8.0', notes: NOTES })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('says so when the download call is rejected, and allows another try', async () => {
    const download = vi.spyOn(window.electronAPI, 'downloadUpdate').mockRejectedValueOnce(new Error('ipc')).mockResolvedValue({ kind: 'unsupported', reason: '' })
    renderPrompt(available)
    fireEvent.click(await screen.findByRole('button', { name: 'Download' }))
    expect(await screen.findByText('Couldn’t start the download. Try again.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Download' }))
    expect(download).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(screen.queryByText('Couldn’t start the download. Try again.')).toBeNull())
  })

  it('"Try again" after a failed install asks to install again, not to download', async () => {
    const download = vi.spyOn(window.electronAPI, 'downloadUpdate').mockResolvedValue({ kind: 'unsupported', reason: '' })
    const installUpdate = vi.spyOn(window.electronAPI, 'installUpdate').mockResolvedValue('started')
    const { push } = renderPrompt(available)
    fireEvent.click(await screen.findByRole('button', { name: 'Download' }))
    await push({ kind: 'ready', version: '2.8.0', notes: NOTES })
    fireEvent.click(screen.getByRole('button', { name: 'Restart to update' }))
    await waitFor(() => expect(installUpdate).toHaveBeenCalledTimes(1))
    await push({ kind: 'error', during: 'install', message: 'The update did not start.' })
    const dialog = screen.getByRole('dialog', { name: 'Couldn’t install version 2.8.0' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(installUpdate).toHaveBeenCalledTimes(2))
    expect(download).toHaveBeenCalledTimes(1)
  })

  it('opens again for a newer version than the one dismissed', async () => {
    localStorage.setItem(UPDATE_PROMPT_DISMISSED_KEY, '2.8.0')
    renderPrompt({ ...available, version: '2.9.0' })
    expect(await screen.findByRole('dialog', { name: 'Version 2.9.0 is available' })).toBeInTheDocument()
  })

  it('works when storage is unavailable', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied')
    })
    renderPrompt(available)
    fireEvent.click(await screen.findByRole('button', { name: 'Later' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('follows the update through download to restart, keeping the notes', async () => {
    const download = vi.spyOn(window.electronAPI, 'downloadUpdate').mockResolvedValue({ kind: 'unsupported', reason: '' })
    const installUpdate = vi.spyOn(window.electronAPI, 'installUpdate').mockResolvedValue('started')
    const { push } = renderPrompt(available)
    fireEvent.click(await screen.findByRole('button', { name: 'Download' }))
    expect(download).toHaveBeenCalledTimes(1)

    // The "downloading" state carries no notes; the dialog keeps the ones it had.
    await push({ kind: 'downloading', version: '2.8.0', percent: 40 })
    expect(screen.getByRole('dialog', { name: 'Downloading version 2.8.0' })).toBeInTheDocument()
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40')
    expect(screen.getByRole('button', { name: 'Downloading…' })).toBeDisabled()
    expect(screen.getByText('FLAC output')).toBeInTheDocument()

    await push({ kind: 'ready', version: '2.8.0', notes: NOTES })
    expect(screen.getByRole('dialog', { name: 'Version 2.8.0 is ready' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Restart to update' }))
    expect(installUpdate).toHaveBeenCalledTimes(1)
  })

  it('does not open over a download the user started from Settings', async () => {
    const { push } = renderPrompt({ kind: 'idle', lastCheckedAt: null })
    await act(async () => {})
    await push({ kind: 'downloading', version: '2.8.0', percent: 10 })
    expect(screen.queryByRole('dialog')).toBeNull()
    await push({ kind: 'ready', version: '2.8.0', notes: NOTES })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps a failed download on screen with the reason and a way to retry', async () => {
    const download = vi.spyOn(window.electronAPI, 'downloadUpdate').mockResolvedValue({ kind: 'unsupported', reason: '' })
    const { push } = renderPrompt(available)
    fireEvent.click(await screen.findByRole('button', { name: 'Download' }))
    await push({ kind: 'error', during: 'download', message: 'The download stopped. Check your connection.' })

    const dialog = screen.getByRole('dialog', { name: 'Couldn’t download version 2.8.0' })
    expect(within(dialog).getByRole('alert')).toHaveTextContent('The download stopped. Check your connection.')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Try again' }))
    expect(download).toHaveBeenCalledTimes(2)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('treats a newer version found mid-way as its own update: right title, and "Later" closes it', async () => {
    vi.spyOn(window.electronAPI, 'downloadUpdate').mockResolvedValue({ kind: 'unsupported', reason: '' })
    const { push } = renderPrompt(available)
    fireEvent.click(await screen.findByRole('button', { name: 'Download' }))
    await push({ kind: 'error', during: 'download', message: 'Stopped.' })
    await push({ kind: 'checking' })
    expect(screen.queryByRole('dialog')).toBeNull()
    await push({ kind: 'available', version: '2.9.0', sizeBytes: 1_000_000, notes: '- **Newer** only in 2.9.0' })

    const dialog = screen.getByRole('dialog', { name: 'Version 2.9.0 is available' })
    expect(within(dialog).getByText('Newer')).toBeInTheDocument()
    expect(within(dialog).queryByText('FLAC output')).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Later' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(localStorage.getItem(UPDATE_PROMPT_DISMISSED_KEY)).toBe('2.9.0')
  })

  it('does not show one version’s notes under another version that has none', async () => {
    const { push } = renderPrompt(available)
    await screen.findByRole('dialog')
    await push({ kind: 'available', version: '2.9.0', sizeBytes: 1 })
    expect(screen.getByRole('dialog', { name: 'Version 2.9.0 is available' })).toBeInTheDocument()
    expect(screen.queryByText('FLAC output')).toBeNull()
    expect(screen.getByText('No release notes were published for this version.')).toBeInTheDocument()
  })

  it('keeps the notes when the dialog is hidden and shown again during a download', async () => {
    vi.spyOn(window.electronAPI, 'downloadUpdate').mockResolvedValue({ kind: 'unsupported', reason: '' })
    const { push, setSuppressed } = renderPrompt(available)
    fireEvent.click(await screen.findByRole('button', { name: 'Download' }))
    await push({ kind: 'downloading', version: '2.8.0', percent: 5 })
    setSuppressed(true)
    expect(screen.queryByRole('dialog')).toBeNull()
    setSuppressed(false)
    expect(screen.getByText('FLAC output')).toBeInTheDocument()
  })

  it('a failed update check never opens it', async () => {
    const { push } = renderPrompt({ kind: 'idle', lastCheckedAt: null })
    await act(async () => {})
    await push({ kind: 'error', during: 'check', message: 'Couldn’t reach GitHub.' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('says why Restart did nothing while a song is being saved, and allows another try', async () => {
    vi.spyOn(window.electronAPI, 'downloadUpdate').mockResolvedValue({ kind: 'unsupported', reason: '' })
    vi.spyOn(window.electronAPI, 'installUpdate').mockResolvedValue('busy')
    const { push } = renderPrompt(available)
    fireEvent.click(await screen.findByRole('button', { name: 'Download' }))
    await push({ kind: 'ready', version: '2.8.0', notes: NOTES })
    fireEvent.click(screen.getByRole('button', { name: 'Restart to update' }))
    expect(await screen.findByText('Stop recording and wait for saving to finish, then try again.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Restart to update' })).toBeEnabled()
  })

  it('shows the restart as under way, with no "Later", once the updater has been started', async () => {
    vi.spyOn(window.electronAPI, 'downloadUpdate').mockResolvedValue({ kind: 'unsupported', reason: '' })
    const { push } = renderPrompt(available)
    fireEvent.click(await screen.findByRole('button', { name: 'Download' }))
    await push({ kind: 'installing', version: '2.8.0' })
    expect(screen.getByRole('button', { name: 'Restarting…' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Later' })).toBeNull()
  })
})

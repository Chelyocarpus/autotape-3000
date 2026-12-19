import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { UpdateOutcome, UpdateState } from '../types'
import { UpdateSection, formatBytes } from './UpdateSection'

/** Shows the section with the main process in `state`; returns a way to push the next state. */
function renderSection(state: UpdateState, opts: { outcome?: UpdateOutcome | null; autoCheck?: boolean } = {}) {
  let push: (s: UpdateState) => void = () => {}
  vi.spyOn(window.electronAPI, 'getUpdateState').mockResolvedValue(state)
  vi.spyOn(window.electronAPI, 'getUpdateOutcome').mockResolvedValue(opts.outcome ?? null)
  vi.spyOn(window.electronAPI, 'onUpdateState').mockImplementation((cb) => {
    push = cb
    return () => {}
  })
  const onAutoCheckChange = vi.fn()
  render(<UpdateSection autoCheck={opts.autoCheck ?? true} onAutoCheckChange={onAutoCheckChange} />)
  return { onAutoCheckChange, push: (s: UpdateState) => act(() => push(s)) }
}

describe('formatBytes', () => {
  it('reads as a size a person understands', () => {
    expect(formatBytes(157_670_131)).toBe('150.4 MB')
    expect(formatBytes(2_048)).toBe('2 KB')
    expect(formatBytes(1)).toBe('1 KB')
  })
  it('says nothing for a size that is not known', () => {
    expect(formatBytes(0)).toBe('')
    expect(formatBytes(Number.NaN)).toBe('')
    expect(formatBytes(-5)).toBe('')
  })
})

describe('UpdateSection', () => {
  it('says why updating is off for a copy that cannot update, with no buttons or switch', async () => {
    renderSection({ kind: 'unsupported', reason: 'Updates only work in an installed copy.' })
    expect(await screen.findByText('Updates only work in an installed copy.')).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
  })

  it('offers the download with its size, and starts it on click', async () => {
    renderSection({ kind: 'available', version: '2.8.0', sizeBytes: 3_500_000 })
    expect(await screen.findByText('Version 2.8.0 is available (3.3 MB to download).')).toBeInTheDocument()
    const download = vi.spyOn(window.electronAPI, 'downloadUpdate')
    fireEvent.click(screen.getByRole('button', { name: 'Download' }))
    expect(download).toHaveBeenCalledTimes(1)
  })

  it('shows download progress and disables the button meanwhile', async () => {
    renderSection({ kind: 'downloading', version: '2.8.0', percent: 42 })
    expect(await screen.findByText('Downloading version 2.8.0… 42%')).toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: 'Download progress' })).toHaveAttribute('aria-valuenow', '42')
    expect(screen.getByRole('button', { name: 'Downloading…' })).toBeDisabled()
  })

  it('follows pushes from the main process', async () => {
    const { push } = renderSection({ kind: 'idle', lastCheckedAt: null })
    expect(await screen.findByText('Not checked yet.')).toBeInTheDocument()
    push({ kind: 'available', version: '2.8.0', sizeBytes: 0 })
    expect(screen.getByText('Version 2.8.0 is available.')).toBeInTheDocument()
  })

  it('does not let the first fetched state overwrite a push that arrived first', async () => {
    let resolveState!: (s: UpdateState) => void
    let push: (s: UpdateState) => void = () => {}
    vi.spyOn(window.electronAPI, 'getUpdateState').mockReturnValue(new Promise((r) => (resolveState = r)))
    vi.spyOn(window.electronAPI, 'onUpdateState').mockImplementation((cb) => {
      push = cb
      return () => {}
    })
    render(<UpdateSection autoCheck onAutoCheckChange={() => {}} />)
    act(() => push({ kind: 'ready', version: '2.8.0' }))
    await act(async () => resolveState({ kind: 'idle', lastCheckedAt: null }))
    expect(screen.getByText(/Version 2.8.0 is ready/)).toBeInTheDocument()
  })

  it('asks to stop recording when the install is refused as busy', async () => {
    renderSection({ kind: 'ready', version: '2.8.0' })
    vi.spyOn(window.electronAPI, 'installUpdate').mockResolvedValue('busy')
    fireEvent.click(await screen.findByRole('button', { name: 'Restart to update' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Stop recording and wait for saving to finish')
  })

  it('says the update is not ready when the install is answered not-ready', async () => {
    renderSection({ kind: 'ready', version: '2.8.0' })
    vi.spyOn(window.electronAPI, 'installUpdate').mockResolvedValue('not-ready')
    fireEvent.click(await screen.findByRole('button', { name: 'Restart to update' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The update isn’t ready yet.')
  })

  it('shows no note when the updater failed to start: the error state and its retry button say it', async () => {
    const ctx = renderSection({ kind: 'ready', version: '2.8.0' })
    vi.spyOn(window.electronAPI, 'installUpdate').mockResolvedValue('failed')
    fireEvent.click(await screen.findByRole('button', { name: 'Restart to update' }))
    await waitFor(() => expect(window.electronAPI.installUpdate).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    ctx.push({ kind: 'error', during: 'install', message: 'Couldn’t start the update. Try again.' })
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled()
  })

  it('shows a note when the install call itself fails', async () => {
    renderSection({ kind: 'ready', version: '2.8.0' })
    vi.spyOn(window.electronAPI, 'installUpdate').mockRejectedValue(new Error('ipc closed'))
    fireEvent.click(await screen.findByRole('button', { name: 'Restart to update' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t start the update. Try again.')
  })

  it('sends one install for a double click, and the button comes back once the answer is in', async () => {
    renderSection({ kind: 'ready', version: '2.8.0' })
    let answer!: (r: 'busy') => void
    const install = vi.spyOn(window.electronAPI, 'installUpdate').mockImplementation(
      () => new Promise((resolve) => (answer = resolve as (r: 'busy') => void))
    )
    const button = await screen.findByRole('button', { name: 'Restart to update' })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(install).toHaveBeenCalledTimes(1)
    expect(button).toBeDisabled()

    await act(async () => answer('busy'))
    expect(screen.getByRole('button', { name: 'Restart to update' })).toBeEnabled()
    expect(await screen.findByRole('alert')).toHaveTextContent('Stop recording')
  })

  it('sends one install for two clicks that land before the window has redrawn', async () => {
    renderSection({ kind: 'ready', version: '2.8.0' })
    const install = vi.spyOn(window.electronAPI, 'installUpdate').mockImplementation(() => new Promise(() => {}))
    const button = await screen.findByRole('button', { name: 'Restart to update' })
    // Both clicks run inside one batch, so the disabled state has not been drawn between them.
    act(() => {
      button.click()
      button.click()
    })
    expect(install).toHaveBeenCalledTimes(1)
  })

  it('shows no restart button once the update is installing', async () => {
    renderSection({ kind: 'installing', version: '2.8.0' })
    expect(await screen.findByText('Restarting to install version 2.8.0…')).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('retries the download after a failed download, but re-checks after a failed check', async () => {
    const a = renderSection({ kind: 'error', during: 'download', message: 'The download didn’t finish. Try again.' })
    const download = vi.spyOn(window.electronAPI, 'downloadUpdate')
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(download).toHaveBeenCalledTimes(1)

    const check = vi.spyOn(window.electronAPI, 'checkForUpdates')
    a.push({ kind: 'error', during: 'check', message: 'Couldn’t check for updates.' })
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(check).toHaveBeenCalledTimes(1)
  })

  it('says when it last checked after a quiet background failure, not "Not checked yet"', async () => {
    renderSection({ kind: 'idle', lastCheckedAt: new Date('2026-12-19T09:05:00').getTime() })
    expect(await screen.findByText(/^Last checked at /)).toBeInTheDocument()
    expect(screen.queryByText('Not checked yet.')).not.toBeInTheDocument()
  })

  it('retries the install, not a check, after the updater failed to start', async () => {
    renderSection({ kind: 'error', during: 'install', message: 'Couldn’t start the update. Try again.' })
    const install = vi.spyOn(window.electronAPI, 'installUpdate').mockResolvedValue('started')
    const check = vi.spyOn(window.electronAPI, 'checkForUpdates')
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(install).toHaveBeenCalledTimes(1)
    expect(check).not.toHaveBeenCalled()
  })

  it('tells the user what happened to the last update', async () => {
    renderSection({ kind: 'up-to-date', checkedAt: 1 }, { outcome: { kind: 'updated', from: '2.7.2', to: '2.8.0' } })
    expect(await screen.findByText('Updated to v2.8.0.')).toBeInTheDocument()
  })

  it('says so, as an alert, when the last update did not install', async () => {
    renderSection({ kind: 'up-to-date', checkedAt: 1 }, { outcome: { kind: 'failed', from: '2.7.2', to: '2.8.0' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('The update to v2.8.0 didn’t install. You’re still on v2.7.2.')
  })

  it('passes the background-check switch through', async () => {
    const { onAutoCheckChange } = renderSection({ kind: 'idle', lastCheckedAt: null }, { autoCheck: true })
    const toggle = await screen.findByRole('switch', { name: 'Check for updates automatically' })
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(toggle)
    await waitFor(() => expect(onAutoCheckChange).toHaveBeenCalledWith(false))
  })
})

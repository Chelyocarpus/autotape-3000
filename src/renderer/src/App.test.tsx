import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App, SilenceDialog } from './App'
import { ONBOARDING_KEY } from './components/OnboardingWizard'
import type { RecordingEntry } from './types'

describe('App', () => {
  it('renders without throwing on initial mount', () => {
    // Regression test for the 2.4.1 blank-screen crash: `showSilenceDialog` was
    // referenced by a useEffect declared above its own `const` declaration,
    // which threw a TemporalDeadZone ReferenceError on first render and
    // crashed the whole app before anything painted. A render smoke test
    // catches that class of bug immediately.
    render(<App />)
    expect(screen.getByText('Autotape 3000')).toBeInTheDocument()
  })

  it('shows the idle record button when no recording is active', () => {
    render(<App />)
    expect(screen.getByRole('button', { name: /start recording/i })).toBeInTheDocument()
  })
})

describe('App recordings view', () => {
  const saved: RecordingEntry[] = [
    { id: '1', artist: 'Mira Valdez', title: 'Neon Harbour', filePath: 'C:\\a.mp3', durationSec: 222, status: 'ok', startedAt: 1, songDurationSec: 222 },
    { id: '2', artist: 'Juno Park', title: 'Lantern Years', filePath: 'C:\\b.mp3', durationSec: 249, status: 'ok', startedAt: 2, songDurationSec: 249 }
  ]
  const renderWithSongs = (songs = saved) => {
    let finish: (e: RecordingEntry) => void = () => {}
    window.electronAPI.onRecordingFinished = (cb) => {
      finish = cb
      return () => {}
    }
    render(<App />)
    act(() => songs.forEach((e) => finish(e)))
  }

  it('searches from the tab bar, and the strip keeps showing the whole session', () => {
    renderWithSongs()
    fireEvent.change(screen.getByLabelText('Search recordings'), { target: { value: 'mira' } })
    expect(screen.getByText('1 / 2')).toBeInTheDocument()
    const list = screen.getByRole('list', { name: 'Recordings' })
    expect(within(list).getByText('Neon Harbour')).toBeInTheDocument()
    expect(within(list).queryByText('Lantern Years')).not.toBeInTheDocument()
    const strip = screen.getByRole('region', { name: /songs of this session/i })
    expect(within(strip).getAllByRole('listitem')).toHaveLength(2)
  })

  it('lists a recording that is reported twice once, as it was reported last', () => {
    renderWithSongs([...saved, { ...saved[1], filePath: '', status: 'skipped', error: 'Already saved' }])
    const list = screen.getByRole('list', { name: 'Recordings' })
    expect(within(list).getAllByRole('listitem')).toHaveLength(2)
    expect(within(list).getByText(/skipped/i)).toBeInTheDocument()
  })

  it('has no search field while there is nothing to search, or on the Settings tab', () => {
    render(<App />)
    expect(screen.queryByLabelText('Search recordings')).not.toBeInTheDocument()
    cleanup()
    renderWithSongs()
    fireEvent.mouseDown(screen.getByRole('tab', { name: /settings/i }), { button: 0 })
    expect(screen.queryByLabelText('Search recordings')).not.toBeInTheDocument()
  })

  it('keeps the same list and strip while Settings is open, out of sight and out of reach', () => {
    renderWithSongs()
    const list = screen.getByRole('list', { name: 'Recordings' })
    const strip = screen.getByRole('region', { name: /songs of this session/i })
    fireEvent.mouseDown(screen.getByRole('tab', { name: /settings/i }), { button: 0 })
    expect(list).toBeInTheDocument()
    expect(list).not.toBeVisible()
    expect(screen.queryByRole('list', { name: 'Recordings' })).not.toBeInTheDocument()
    fireEvent.mouseDown(screen.getByRole('tab', { name: /recordings/i }), { button: 0 })
    expect(screen.getByRole('list', { name: 'Recordings' })).toBe(list)
    expect(screen.getByRole('region', { name: /songs of this session/i })).toBe(strip)
    expect(list).toBeVisible()
  })
})

describe('App onboarding reopen', () => {
  afterEach(() => {
    localStorage.removeItem(ONBOARDING_KEY)
  })

  it('keeps the "onboarded" flag set after the wizard is reopened from Settings and cancelled', async () => {
    // Simulate a user who already completed first-run setup.
    localStorage.setItem(ONBOARDING_KEY, '1')
    render(<App />)
    expect(screen.queryByRole('dialog', { name: /first-time setup/i })).not.toBeInTheDocument()

    // Radix's Tabs.Trigger activates on mousedown (event.button === 0), not
    // on click — a plain fireEvent.click never fires its handler.
    fireEvent.mouseDown(screen.getByRole('tab', { name: /settings/i }), { button: 0 })
    fireEvent.click(await screen.findByRole('button', { name: /open setup wizard/i }))

    const dialog = await screen.findByRole('dialog', { name: /first-time setup/i })
    fireEvent.click(within(dialog).getByRole('button', { name: /^close$/i }))
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /first-time setup/i })).not.toBeInTheDocument()
    })

    // The reopened wizard's Cancel/Close must not clear the flag — otherwise
    // the next app launch would wrongly treat setup as incomplete and force
    // the user back through the whole first-run flow.
    expect(localStorage.getItem(ONBOARDING_KEY)).toBe('1')
  })
})

describe('SilenceDialog', () => {
  it('focuses the dismiss button on mount and traps Tab on it', async () => {
    render(<SilenceDialog onDismiss={vi.fn()} />)
    const dismiss = screen.getByRole('button', { name: /dismiss warning/i })

    await waitFor(() => expect(document.activeElement).toBe(dismiss))

    // Only one focusable element exists, so Tab must wrap back to it rather
    // than letting focus fall through to whatever's behind the dialog.
    fireEvent.keyDown(dismiss, { key: 'Tab' })
    expect(document.activeElement).toBe(dismiss)
  })

  it('calls onDismiss on Escape', () => {
    const onDismiss = vi.fn()
    render(<SilenceDialog onDismiss={onDismiss} />)

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })

  it('calls onDismiss on backdrop click', () => {
    const onDismiss = vi.fn()
    const { container } = render(<SilenceDialog onDismiss={onDismiss} />)

    const backdrop = container.querySelector('[role="alertdialog"] > div')
    fireEvent.click(backdrop as Element)
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })

  it('restores focus to the previously-focused element on unmount', async () => {
    const opener = document.createElement('button')
    opener.textContent = 'Open'
    document.body.appendChild(opener)
    opener.focus()

    const { unmount } = render(<SilenceDialog onDismiss={vi.fn()} />)
    await waitFor(() => expect(document.activeElement).not.toBe(opener))

    unmount()
    expect(document.activeElement).toBe(opener)
    opener.remove()
  })
})

describe('App title', () => {
  it('is plain text, not a focusable button, since its only job is a mouse-only easter egg', () => {
    render(<App />)
    expect(screen.queryByRole('button', { name: 'Autotape 3000' })).not.toBeInTheDocument()
    expect(screen.getByText('Autotape 3000')).not.toHaveAttribute('tabindex')
  })
})

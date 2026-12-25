import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState, type ComponentProps, type ReactElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { DETAILS_HOVER_DELAY_MS, RecordingLog, parseThumbSize } from './RecordingLog'
import { RecordingSearch } from './RecordingSearch'
import { TooltipProvider } from './ui/tooltip'
import type { RecordingEntry } from '../types'

// RecordingLog's row actions use Radix Tooltip, which throws if rendered
// outside a TooltipProvider. The real app provides one at the App root
// (see App.tsx); component-level tests need to supply their own.
function renderWithTooltip(ui: ReactElement) {
  return render(<TooltipProvider>{ui}</TooltipProvider>)
}

/** The list with its search field, wired together the way App does it. */
function SearchableLog(props: ComponentProps<typeof RecordingLog>) {
  const [query, setQuery] = useState('')
  return (
    <>
      <RecordingSearch entries={props.entries} query={query} onQueryChange={setQuery} />
      <RecordingLog {...props} query={query} onClearSearch={() => setQuery('')} />
    </>
  )
}

function entry(overrides: Partial<RecordingEntry>): RecordingEntry {
  return {
    id: 'x',
    artist: 'Artist',
    title: 'Title',
    filePath: '',
    durationSec: 0,
    status: 'ok',
    startedAt: Date.now(),
    ...overrides
  }
}

describe('RecordingLog', () => {
  it('shows an empty state when there are no entries', () => {
    renderWithTooltip(<RecordingLog entries={[]} onTrimEntry={vi.fn()} />)
    expect(screen.getByText(/no recordings yet/i)).toBeInTheDocument()
  })

  it('renders one row per status without crashing', () => {
    const entries: RecordingEntry[] = [
      entry({ id: '1', title: 'Saved Song', status: 'ok', durationSec: 185, filePath: 'C:\\a.mp3' }),
      entry({ id: '2', title: 'Skipped Song', status: 'skipped' }),
      entry({ id: '3', title: 'Broken Song', status: 'error', error: 'ffmpeg exited with code 1' })
    ]
    renderWithTooltip(<RecordingLog entries={entries} onTrimEntry={vi.fn()} />)

    expect(screen.getByText('Saved Song')).toBeInTheDocument()
    expect(screen.getByText('3:05')).toBeInTheDocument() // formatDuration(185)

    expect(screen.getByText('Skipped Song')).toBeInTheDocument()
    expect(screen.getByText('Skipped')).toBeInTheDocument()

    expect(screen.getByText('Broken Song')).toBeInTheDocument()
    expect(screen.getByText('Error')).toBeInTheDocument()
  })

  it('only shows trim/open-folder actions for entries with a filePath', () => {
    const entries: RecordingEntry[] = [
      entry({ id: '1', title: 'Has file', filePath: 'C:\\a.mp3' }),
      entry({ id: '2', title: 'No file (discarded)', filePath: '', status: 'skipped' })
    ]
    renderWithTooltip(<RecordingLog entries={entries} onTrimEntry={vi.fn()} />)

    expect(screen.getAllByLabelText('Trim recording')).toHaveLength(1)
    expect(screen.getAllByLabelText('Open file location')).toHaveLength(1)
  })

  it('renders newest entries first', () => {
    const entries: RecordingEntry[] = [
      entry({ id: '1', title: 'First recorded' }),
      entry({ id: '2', title: 'Second recorded' })
    ]
    renderWithTooltip(<RecordingLog entries={entries} onTrimEntry={vi.fn()} />)
    const titles = screen.getAllByText(/recorded$/).map((el) => el.textContent)
    expect(titles).toEqual(['Second recorded', 'First recorded'])
  })

  it('orders by song start, not by the order entries were reported', () => {
    // Song A is still encoding when the later song B is reported as skipped, so B arrives first.
    const entries: RecordingEntry[] = [
      entry({ id: 'b', title: 'Song B later', status: 'skipped', startedAt: 2000 }),
      entry({ id: 'a', title: 'Song A earlier', startedAt: 1000 })
    ]
    renderWithTooltip(<RecordingLog entries={entries} onTrimEntry={vi.fn()} />)
    const titles = screen.getAllByText(/Song [AB]/).map((el) => el.textContent)
    expect(titles).toEqual(['Song B later', 'Song A earlier'])
  })

  it('numbers tracks by song start so the numbers still run in order down the list', () => {
    const entries: RecordingEntry[] = [
      entry({ id: 'b', title: 'Song B later', startedAt: 2000 }),
      entry({ id: 'a', title: 'Song A earlier', startedAt: 1000 })
    ]
    renderWithTooltip(<RecordingLog entries={entries} onTrimEntry={vi.fn()} />)
    const rows = screen.getAllByRole('listitem')
    expect(rows[0]).toHaveTextContent('Song B later')
    expect(rows[0]).toHaveTextContent('02')
    expect(rows[1]).toHaveTextContent('Song A earlier')
    expect(rows[1]).toHaveTextContent('01')
  })

  it('keeps an entry with no start time at its arrival position', () => {
    const entries: RecordingEntry[] = [
      entry({ id: '1', title: 'Song one', startedAt: 1000 }),
      entry({ id: '2', title: 'Song two', startedAt: 0 }),
      entry({ id: '3', title: 'Song three', startedAt: 3000 })
    ]
    renderWithTooltip(<RecordingLog entries={entries} onTrimEntry={vi.fn()} />)
    const titles = screen.getAllByText(/^Song (one|two|three)$/).map((el) => el.textContent)
    expect(titles).toEqual(['Song three', 'Song two', 'Song one'])
  })

  it('filters the start-ordered list and keeps its order', () => {
    const entries: RecordingEntry[] = [
      entry({ id: 'b', title: 'Match late', startedAt: 3000 }),
      entry({ id: 'x', title: 'Other', startedAt: 2000 }),
      entry({ id: 'a', title: 'Match early', startedAt: 1000 })
    ]
    renderWithTooltip(<SearchableLog entries={entries} onTrimEntry={vi.fn()} />)
    fireEvent.change(screen.getByPlaceholderText(/search recordings/i), { target: { value: 'match' } })
    const titles = screen.getAllByText(/^Match/).map((el) => el.textContent)
    expect(titles).toEqual(['Match late', 'Match early'])
    expect(screen.queryByText('Other')).not.toBeInTheDocument()
  })

  it('filters rows by title or artist as the user types', () => {
    const entries: RecordingEntry[] = [
      entry({ id: '1', title: 'Midnight City', artist: 'M83' }),
      entry({ id: '2', title: 'Instant Crush', artist: 'Daft Punk' })
    ]
    renderWithTooltip(<SearchableLog entries={entries} onTrimEntry={vi.fn()} />)

    fireEvent.change(screen.getByPlaceholderText(/search recordings/i), {
      target: { value: 'daft' }
    })

    expect(screen.getByText('Instant Crush')).toBeInTheDocument()
    expect(screen.queryByText('Midnight City')).not.toBeInTheDocument()
  })

  it('shows a no-matches state with a way to clear the search', () => {
    const entries: RecordingEntry[] = [entry({ id: '1', title: 'Midnight City', artist: 'M83' })]
    renderWithTooltip(<SearchableLog entries={entries} onTrimEntry={vi.fn()} />)

    fireEvent.change(screen.getByPlaceholderText(/search recordings/i), {
      target: { value: 'nonexistent track' }
    })

    expect(screen.getByText(/no matches/i)).toBeInTheDocument()
    fireEvent.click(screen.getByText('Clear search'))
    expect(screen.getByText('Midnight City')).toBeInTheDocument()
  })

  it('shows the no-matches state even while a track is finalizing', () => {
    const entries: RecordingEntry[] = [entry({ id: '1', title: 'Midnight City', artist: 'M83' })]
    renderWithTooltip(
      <SearchableLog
        entries={entries}
        onTrimEntry={vi.fn()}
        finalizingTracks={[{ entryId: 's', artist: 'Other', title: 'Currently Recording', album: '', albumArtFile: '', isPlaying: true }]}
      />
    )

    fireEvent.change(screen.getByPlaceholderText(/search recordings/i), {
      target: { value: 'nonexistent track' }
    })

    expect(screen.getByText('Currently Recording')).toBeInTheDocument()
    expect(screen.getByText(/no matches/i)).toBeInTheDocument()
  })

  it('shows a row for every song being saved, the newest on top, also for the same song twice', () => {
    const saving = (entryId: string, title: string) => ({ entryId, title, artist: 'A', album: '', albumArtFile: '', isPlaying: true })
    render(<RecordingLog entries={[]} onTrimEntry={() => {}} finalizingTracks={[saving('1', 'First'), saving('2', 'Second'), saving('3', 'Second')]} />)
    expect(screen.getAllByText('Saving…')).toHaveLength(3)
    expect(screen.getAllByText(/^(First|Second)$/).map((e) => e.textContent)).toEqual(['Second', 'Second', 'First'])
  })

  it('does not show the no-matches state for the first recording finalizing with no completed entries and no search', () => {
    renderWithTooltip(
      <RecordingLog
        entries={[]}
        onTrimEntry={vi.fn()}
        finalizingTracks={[{ entryId: 's', artist: 'Someone', title: 'First Track', album: '', albumArtFile: '', isPlaying: true }]}
      />
    )

    expect(screen.getByText('First Track')).toBeInTheDocument()
    expect(screen.queryByText(/no matches/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/nothing found/i)).not.toBeInTheDocument()
  })

  it('does not render a status icon for successful recordings', () => {
    const entries: RecordingEntry[] = [entry({ id: '1', title: 'Clean Take', status: 'ok', durationSec: 90 })]
    renderWithTooltip(<RecordingLog entries={entries} onTrimEntry={vi.fn()} />)

    expect(screen.getByText('Clean Take')).toBeInTheDocument()
    expect(screen.queryByText('ok')).not.toBeInTheDocument()
  })

  it('formats a duration over an hour with an hour component', () => {
    const entries: RecordingEntry[] = [entry({ id: '1', title: 'Long Mix', status: 'ok', durationSec: 7530 })]
    renderWithTooltip(<RecordingLog entries={entries} onTrimEntry={vi.fn()} />)

    expect(screen.getByText('2:05:30')).toBeInTheDocument()
  })

  it('animates only the newly-arrived row, never rows that were already there', () => {
    const initial: RecordingEntry[] = [entry({ id: '1', title: 'Old Song' })]
    const { rerender } = renderWithTooltip(<RecordingLog entries={initial} onTrimEntry={vi.fn()} />)

    rerender(
      <TooltipProvider>
        <RecordingLog entries={[...initial, entry({ id: '2', title: 'New Song' })]} onTrimEntry={vi.fn()} />
      </TooltipProvider>
    )

    const newRow = screen.getByText('New Song').closest('[data-track-row]')
    const oldRow = screen.getByText('Old Song').closest('[data-track-row]')
    expect(newRow?.className).toMatch(/entry-in/)
    expect(oldRow?.className).not.toMatch(/entry-in/)
  })

  it('fades in a row that only just started matching a broadened search, not one that was already visible', () => {
    const entries: RecordingEntry[] = [
      entry({ id: '1', title: 'Midnight City', artist: 'M83' }),
      entry({ id: '2', title: 'Instant Crush', artist: 'Daft Punk' })
    ]
    renderWithTooltip(<SearchableLog entries={entries} onTrimEntry={vi.fn()} />)

    const search = screen.getByPlaceholderText(/search recordings/i)
    fireEvent.change(search, { target: { value: 'daft' } })
    expect(screen.queryByText('Midnight City')).not.toBeInTheDocument()

    // Broadening back to everything reveals "Midnight City" for the first
    // time since it was excluded — "Instant Crush" was visible throughout.
    fireEvent.change(search, { target: { value: '' } })

    const revealedRow = screen.getByText('Midnight City').closest('[data-track-row]')
    const alreadyVisibleRow = screen.getByText('Instant Crush').closest('[data-track-row]')
    expect(revealedRow?.className).toMatch(/filter-match-in/)
    expect(alreadyVisibleRow?.className).not.toMatch(/filter-match-in/)
  })

  it('lets a real scroll stop the reflow also when the list was empty at first', () => {
    const log = (entries: RecordingEntry[]): ReactElement => (
      <TooltipProvider><SearchableLog entries={entries} onTrimEntry={vi.fn()} /></TooltipProvider>
    )
    const { rerender, container } = render(log([]))
    rerender(log([entry({ id: '1', title: 'Alpha' }), entry({ id: '2', title: 'Beta' })]))
    fireEvent.change(screen.getByLabelText('Search recordings'), { target: { value: 'alpha' } })
    const row = (): HTMLElement => screen.getByRole('listitem')
    expect(row().style.transition).toContain('transform')
    fireEvent.wheel(container.querySelector('[data-radix-scroll-area-viewport]') as Element)
    expect(row().style.transition).toBe('')
  })

  it('clears the filter-match state on a real scroll during the reposition window, so a row does not replay the fade later', () => {
    const entries: RecordingEntry[] = [
      entry({ id: '1', title: 'Midnight City', artist: 'M83' }),
      entry({ id: '2', title: 'Instant Crush', artist: 'Daft Punk' })
    ]
    const { container } = renderWithTooltip(<SearchableLog entries={entries} onTrimEntry={vi.fn()} />)

    const search = screen.getByPlaceholderText(/search recordings/i)
    fireEvent.change(search, { target: { value: 'daft' } })
    fireEvent.change(search, { target: { value: '' } })

    // "Midnight City" is mid-fade-in at this point (see the test above) —
    // a real scroll gesture should cancel that state immediately rather
    // than just cancelling the visual transition, or the row would still
    // carry filterMatchDelayMs and could replay the fade if virtualization
    // later unmounts and remounts it.
    const viewport = container.querySelector('[data-radix-scroll-area-viewport]')
    expect(viewport).not.toBeNull()
    fireEvent.wheel(viewport as Element)

    const revealedRow = screen.getByText('Midnight City').closest('[data-track-row]')
    expect(revealedRow?.className).not.toMatch(/filter-match-in/)
  })

  it('virtualizes a large list instead of mounting every row', () => {
    const entries: RecordingEntry[] = Array.from({ length: 500 }, (_, i) =>
      entry({ id: String(i), title: `Track ${i}` })
    )
    renderWithTooltip(<RecordingLog entries={entries} onTrimEntry={vi.fn()} />)

    // The newest entries render first (list order); a row from the far end
    // of the reversed list should not be mounted at all off-screen.
    expect(screen.getByText('Track 499')).toBeInTheDocument()
    expect(screen.queryByText('Track 0')).not.toBeInTheDocument()
  })

  it('parses the stored thumbnail size, falling back to big for anything unknown', () => {
    expect(parseThumbSize('medium')).toBe('medium')
    expect(parseThumbSize('big')).toBe('big')
    expect(parseThumbSize('small')).toBe('small')
    expect(parseThumbSize(null)).toBe('big')
    expect(parseThumbSize('huge')).toBe('big')
  })

  it.each([
    [undefined, 'w-10'],
    ['small', 'w-6'],
    ['medium', 'w-8'],
    ['big', 'w-10']
  ] as const)('sizes the album-art thumbnail for thumbSize=%s', (size, widthClass) => {
    renderWithTooltip(
      <RecordingLog entries={[entry({ id: '1', title: 'Sized' })]} onTrimEntry={vi.fn()} thumbSize={size} />
    )
    const row = screen.getByText('Sized').closest('[data-track-row]')
    const frame = row?.querySelector('.overflow-hidden.shrink-0')
    expect(frame?.className).toContain(widthClass)
  })

  it('shows the in-progress recording as "Saving…"', () => {
    renderWithTooltip(
      <RecordingLog
        entries={[]}
        onTrimEntry={vi.fn()}
        finalizingTracks={[{ entryId: 's', title: 'Just Stopped', artist: 'Someone', album: '', albumArtFile: '', isPlaying: false }]}
      />
    )
    expect(screen.getByText('Just Stopped')).toBeInTheDocument()
    expect(screen.getByText('Saving…')).toBeInTheDocument()
  })
})

describe('RecordingLog accessibility', () => {
  it('marks the rows up as a list with each item placed in the full set', () => {
    const entries = [entry({ id: '1', title: 'A' }), entry({ id: '2', title: 'B' })]
    renderWithTooltip(<RecordingLog entries={entries} onTrimEntry={vi.fn()} />)

    expect(screen.getByRole('list', { name: 'Recordings' })).toBeInTheDocument()
    const items = screen.getAllByRole('listitem')
    expect(items).toHaveLength(2)
    // newest first: B is item 1 of 2
    expect(items[0]).toHaveAttribute('aria-posinset', '1')
    expect(items[0]).toHaveAttribute('aria-setsize', '2')
    expect(items[0]).toHaveTextContent('B')
  })

  it('makes the skipped/error label focusable and exposes the reason as text', () => {
    const entries = [
      entry({ id: '1', title: 'Dup', status: 'skipped', error: 'A file with this name already exists' }),
      entry({ id: '2', title: 'Broken', status: 'error', error: 'ffmpeg exited with code 1' })
    ]
    renderWithTooltip(<RecordingLog entries={entries} onTrimEntry={vi.fn()} />)

    const skipped = screen.getByText('Skipped').closest('[tabindex]')
    const errored = screen.getByText('Error').closest('[tabindex]')
    expect(skipped).toHaveAttribute('tabindex', '0')
    expect(errored).toHaveAttribute('tabindex', '0')
    expect(skipped).toHaveTextContent('already exists')
    expect(errored).toHaveTextContent('ffmpeg exited with code 1')
  })

  it('announces a newly arrived recording in an always-mounted live region', () => {
    const { rerender } = renderWithTooltip(<RecordingLog entries={[]} onTrimEntry={vi.fn()} />)
    const region = screen.getByRole('status')
    expect(region).toHaveTextContent('')

    const saved = entry({ id: '1', title: 'Song', artist: 'Band', status: 'ok', filePath: 'C:\a.mp3' })
    rerender(
      <TooltipProvider>
        <RecordingLog entries={[saved]} onTrimEntry={vi.fn()} />
      </TooltipProvider>
    )
    expect(screen.getByRole('status')).toHaveTextContent('Track 1 saved: Song by Band')

    const skipped = entry({ id: '2', title: 'Song', artist: 'Band', status: 'skipped', error: 'Too short' })
    rerender(
      <TooltipProvider>
        <RecordingLog entries={[saved, skipped]} onTrimEntry={vi.fn()} />
      </TooltipProvider>
    )
    expect(screen.getByRole('status')).toHaveTextContent('Track 2 skipped: Song by Band. Too short')
  })

  it('announces the track number the row shows when an older song is reported late', () => {
    const later = entry({ id: 'b', title: 'Later', artist: 'Band', status: 'ok', filePath: 'C:\\b.mp3', startedAt: 2000 })
    const { rerender } = renderWithTooltip(<RecordingLog entries={[later]} onTrimEntry={vi.fn()} />)

    const earlier = entry({ id: 'a', title: 'Earlier', artist: 'Band', status: 'ok', filePath: 'C:\\a.mp3', startedAt: 1000 })
    rerender(
      <TooltipProvider>
        <RecordingLog entries={[later, earlier]} onTrimEntry={vi.fn()} />
      </TooltipProvider>
    )
    // Earlier started first, so its row says 01, and the announcement must say the same.
    expect(screen.getByRole('status')).toHaveTextContent('Track 1 saved: Earlier by Band')
  })

  it('does not announce entries that were already there on mount', () => {
    renderWithTooltip(<RecordingLog entries={[entry({ id: '1' })]} onTrimEntry={vi.fn()} />)
    expect(screen.getByRole('status')).toHaveTextContent('')
  })
})

describe('RecordingLog track details card', () => {
  const full = entry({
    id: '1',
    title: 'One More Time',
    artist: 'Daft Punk',
    album: 'Discovery',
    filePath: 'D:\\Music\\Daft Punk\\Discovery\\One More Time.mp3',
    durationSec: 320,
    status: 'ok'
  })

  function hoverTitle(title: string) {
    // Radix opens a tooltip on pointermove (never on a touch pointer).
    fireEvent.pointerMove(screen.getByText(title), { pointerType: 'mouse' })
  }

  it('opens only after the pointer has been on the track for the full delay', () => {
    vi.useFakeTimers()
    try {
      renderWithTooltip(<RecordingLog entries={[full]} onTrimEntry={vi.fn()} />)
      hoverTitle('One More Time')

      act(() => { vi.advanceTimersByTime(DETAILS_HOVER_DELAY_MS - 1) })
      expect(screen.queryByText('Discovery')).not.toBeInTheDocument()

      act(() => { vi.advanceTimersByTime(1) })
      expect(screen.getAllByText('Discovery').length).toBeGreaterThan(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows the album, format, file name and folder of a saved track', () => {
    vi.useFakeTimers()
    try {
      renderWithTooltip(<RecordingLog entries={[full]} onTrimEntry={vi.fn()} />)
      hoverTitle('One More Time')
      act(() => { vi.advanceTimersByTime(DETAILS_HOVER_DELAY_MS) })

      const card = screen.getAllByText('Discovery')[0].closest('.tooltip-content') as HTMLElement
      expect(card).toHaveTextContent('Daft Punk')
      expect(card).toHaveTextContent('MP3')
      expect(card).toHaveTextContent('5:20')
      expect(card).toHaveTextContent('One More Time.mp3')
      expect(card).toHaveTextContent('D:\\Music\\Daft Punk\\Discovery')
    } finally {
      vi.useRealTimers()
    }
  })

  it('says whether the whole song was recorded, and what is missing', () => {
    const open = (e: RecordingEntry): HTMLElement => {
      renderWithTooltip(<RecordingLog entries={[e]} onTrimEntry={vi.fn()} />)
      fireEvent.focus(screen.getByText(e.title).closest('[tabindex="0"]') as HTMLElement)
      return document.querySelector('.tooltip-content') as HTMLElement
    }

    const whole = open({ ...full, songDurationSec: 320 })
    expect(whole).toHaveTextContent('The whole song was recorded')
    cleanup()

    const unknown = open({ ...full })
    expect(unknown).toHaveTextContent("The player didn't say how long the song is")
    expect(unknown).not.toHaveTextContent('The whole song was recorded')
    cleanup()

    // A known late start with no length: the start is reported, and the end is said to be unchecked.
    const lateOnly = open({ ...full, startedLateSec: 30 })
    expect(lateOnly).toHaveTextContent('The first 0:30 of the song is missing')
    expect(lateOnly).toHaveTextContent('End not checked')
    cleanup()

    const cutOff = open({ ...full, songDurationSec: 320, endedEarlySec: 100, endedBy: 'stopped' })
    expect(cutOff).toHaveTextContent('Recording stopped; the last 1:40 of the song is missing')
    expect(cutOff).not.toHaveTextContent('End not checked')
    cleanup()

    const skippedEarly = open({ ...full, songDurationSec: 320, endedEarlySec: 100, endedBy: 'next-song' })
    expect(skippedEarly).toHaveTextContent('The player moved on; the last 1:40 of the song is missing')
  })

  it('shows why a song was skipped, and no file rows', () => {
    vi.useFakeTimers()
    try {
      const skipped = entry({ id: '2', title: 'Ad Break', album: '', status: 'skipped', error: 'Shorter than the minimum length' })
      renderWithTooltip(<RecordingLog entries={[skipped]} onTrimEntry={vi.fn()} />)
      hoverTitle('Ad Break')
      act(() => { vi.advanceTimersByTime(DETAILS_HOVER_DELAY_MS) })

      const card = document.querySelector('.tooltip-content') as HTMLElement
      expect(card).toHaveTextContent('Shorter than the minimum length')
      expect(card).not.toHaveTextContent('Folder')
      expect(card).not.toHaveTextContent('Format')
    } finally {
      vi.useRealTimers()
    }
  })

  it('can be reached and opened with the keyboard, without waiting for the hover delay', () => {
    renderWithTooltip(<RecordingLog entries={[full]} onTrimEntry={vi.fn()} />)
    const trigger = screen.getByText('One More Time').closest('[tabindex="0"]') as HTMLElement
    expect(trigger).not.toBeNull()
    // The thumbnail and the name sit inside the one focusable trigger.
    expect(trigger).toContainElement(screen.getByText('Daft Punk'))

    fireEvent.focus(trigger)

    const card = document.querySelector('.tooltip-content') as HTMLElement
    expect(card).toHaveTextContent('Discovery')
    expect(card).toHaveTextContent('One More Time.mp3')
  })

  it('does not open if the pointer leaves before the delay', () => {
    vi.useFakeTimers()
    try {
      renderWithTooltip(<RecordingLog entries={[full]} onTrimEntry={vi.fn()} />)
      const title = screen.getByText('One More Time')
      fireEvent.pointerMove(title, { pointerType: 'mouse' })
      act(() => { vi.advanceTimersByTime(500) })
      fireEvent.pointerLeave(title.closest('div') as HTMLElement, { pointerType: 'mouse' })
      act(() => { vi.advanceTimersByTime(2000) })
      expect(screen.queryByText('Discovery')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })
})


describe('RecordingLog: songs that started late', () => {
  it('marks a saved song that is missing its start, and says how much', () => {
    renderWithTooltip(
      <RecordingLog
        entries={[entry({ id: '1', title: 'Late One', filePath: 'C:\\a.mp3', durationSec: 150, startedLateSec: 90 })]}
        onTrimEntry={vi.fn()}
      />
    )
    const mark = screen.getByTestId('started-late')
    expect(mark).toHaveTextContent('Started late: the first 1:30 of this song is missing')
    // The length is still shown next to it.
    expect(screen.getByText('2:30')).toBeInTheDocument()
  })

  it('does not mark a song that has its whole start, or a row that was not saved', () => {
    renderWithTooltip(
      <RecordingLog
        entries={[
          entry({ id: '1', title: 'Whole', filePath: 'C:\\a.mp3', durationSec: 150 }),
          entry({ id: '2', title: 'Skipped', status: 'skipped', startedLateSec: 90 })
        ]}
        onTrimEntry={vi.fn()}
      />
    )
    expect(screen.queryByTestId('started-late')).not.toBeInTheDocument()
  })

  it('announces a late song as late when it lands in the list', () => {
    const { rerender } = renderWithTooltip(<RecordingLog entries={[]} onTrimEntry={vi.fn()} />)
    const late = entry({ id: '1', title: 'Late One', artist: 'Band', filePath: 'C:\\a.mp3', durationSec: 150, startedLateSec: 65 })
    rerender(
      <TooltipProvider>
        <RecordingLog entries={[late]} onTrimEntry={vi.fn()} />
      </TooltipProvider>
    )
    expect(screen.getByRole('status')).toHaveTextContent(
      'Track 1 saved: Late One by Band. Started late: the first 1:05 is missing'
    )
  })
})

describe('RecordingLog: a song saved next to the old file it should have replaced (#131)', () => {
  const copy = { id: '1', title: 'Song', artist: 'Band', filePath: 'C:\\Music\\Song (2).mp3', durationSec: 150 }

  it('has a mark that says why, and is announced with it', () => {
    const { rerender } = renderWithTooltip(<RecordingLog entries={[]} onTrimEntry={vi.fn()} />)
    rerender(
      <TooltipProvider>
        <RecordingLog entries={[entry({ ...copy, oldFileKept: true })]} onTrimEntry={vi.fn()} />
      </TooltipProvider>
    )
    expect(screen.getByTestId('old-file-kept')).toHaveTextContent("Saved as a copy: the old file couldn't be replaced")
    expect(screen.getByRole('status')).toHaveTextContent("Track 1 saved: Song by Band")
    expect(screen.getByRole('status')).toHaveTextContent("the old file couldn't be replaced")
  })

  it('has no mark for an ordinary song', () => {
    renderWithTooltip(<RecordingLog entries={[entry(copy)]} onTrimEntry={vi.fn()} />)
    expect(screen.queryByTestId('old-file-kept')).not.toBeInTheDocument()
  })
})

describe('RecordingLog: a song that could not be saved (#133)', () => {
  const failed = { id: '1', title: 'Song', artist: 'Band', filePath: '', status: 'error' as const, error: "Couldn't save this song: the disk is full." }

  it('opens the place of the recording that was kept, which cannot be trimmed', () => {
    const openPath = vi.spyOn(window.electronAPI, 'openPath')
    renderWithTooltip(<RecordingLog entries={[entry({ ...failed, keptFile: 'C:\\data\\unsaved\\Band - Song.wav' })]} onTrimEntry={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Open location of the kept recording' }))
    expect(openPath).toHaveBeenCalledExactlyOnceWith('C:\\data\\unsaved\\Band - Song.wav')
    expect(screen.queryByRole('button', { name: 'Trim recording' })).not.toBeInTheDocument()
    openPath.mockRestore()
  })

  it('has no folder button when nothing was kept', () => {
    renderWithTooltip(<RecordingLog entries={[entry(failed)]} onTrimEntry={vi.fn()} />)
    expect(screen.queryByRole('button', { name: /open .*location/i })).not.toBeInTheDocument()
  })
})

describe('RecordingLog: a recording that could not be cut to its song', () => {
  const uncut = { id: '1', title: 'Song', artist: 'Band', filePath: 'C:\\Music\\Song.wav', durationSec: 150, savedUncut: true }

  it.each([
    ['with no old file', {}, false],
    ['next to an old file', { oldFileKept: true }, true]
  ])('says that it is not cut, and does not blame another program (%s)', (_when, extra, oldStays) => {
    const { rerender } = renderWithTooltip(<RecordingLog entries={[]} onTrimEntry={vi.fn()} />)
    rerender(
      <TooltipProvider>
        <RecordingLog entries={[entry({ ...uncut, ...extra })]} onTrimEntry={vi.fn()} />
      </TooltipProvider>
    )
    for (const place of [screen.getByTestId('saved-uncut'), screen.getByRole('status')]) {
      expect(place).toHaveTextContent('Saved without cutting: the file can also have sound from before this song')
      expect(place).not.toHaveTextContent('Another program')
      if (oldStays) expect(place).toHaveTextContent('The old file is still there')
      else expect(place).not.toHaveTextContent('old file')
    }
    expect(screen.queryByTestId('old-file-kept')).not.toBeInTheDocument()
  })
})

describe('RecordingLog: was the whole song recorded', () => {
  const saved = { filePath: 'C:\\a.mp3', durationSec: 150 }

  it('says a song is complete only when its length was known and nothing is missing', () => {
    renderWithTooltip(
      <RecordingLog entries={[entry({ id: '1', ...saved, songDurationSec: 150 })]} onTrimEntry={vi.fn()} />
    )
    expect(screen.getByTestId('complete')).toHaveTextContent('Complete: the whole song was recorded')
    expect(screen.queryByTestId('not-checked')).not.toBeInTheDocument()
  })

  it('does not claim a song is complete when the player gave no length', () => {
    renderWithTooltip(<RecordingLog entries={[entry({ id: '1', ...saved })]} onTrimEntry={vi.fn()} />)
    expect(screen.getByTestId('not-checked')).toHaveTextContent("Not checked: the player didn't say how long this song is")
    expect(screen.queryByTestId('complete')).not.toBeInTheDocument()
  })

  it('marks a song the player skipped past, with how much of the end is missing', () => {
    renderWithTooltip(
      <RecordingLog
        entries={[entry({ id: '1', ...saved, songDurationSec: 240, endedEarlySec: 100, endedBy: 'next-song' })]}
        onTrimEntry={vi.fn()}
      />
    )
    expect(screen.getByTestId('skipped-early')).toHaveTextContent('the last 1:40 of this song is missing')
    expect(screen.queryByTestId('cut-off')).not.toBeInTheDocument()
    expect(screen.queryByTestId('complete')).not.toBeInTheDocument()
  })

  it('marks a song that recording stopped in the middle of', () => {
    renderWithTooltip(
      <RecordingLog
        entries={[entry({ id: '1', ...saved, songDurationSec: 240, endedEarlySec: 100, endedBy: 'stopped' })]}
        onTrimEntry={vi.fn()}
      />
    )
    expect(screen.getByTestId('cut-off')).toHaveTextContent('the last 1:40 of this song is missing')
    expect(screen.queryByTestId('skipped-early')).not.toBeInTheDocument()
  })

  it('shows a late start and an early end together, and no "complete"', () => {
    renderWithTooltip(
      <RecordingLog
        entries={[
          entry({ id: '1', ...saved, songDurationSec: 240, startedLateSec: 60, endedEarlySec: 30, endedBy: 'stopped' })
        ]}
        onTrimEntry={vi.fn()}
      />
    )
    expect(screen.getByTestId('started-late')).toBeInTheDocument()
    expect(screen.getByTestId('cut-off')).toBeInTheDocument()
    expect(screen.queryByTestId('complete')).not.toBeInTheDocument()
  })

  it('still shows the question mark next to a late start when the player gave no length', () => {
    renderWithTooltip(
      <RecordingLog entries={[entry({ id: '1', ...saved, startedLateSec: 90 })]} onTrimEntry={vi.fn()} />
    )
    expect(screen.getByTestId('started-late')).toBeInTheDocument()
    expect(screen.getByTestId('not-checked')).toBeInTheDocument()
    expect(screen.queryByTestId('complete')).not.toBeInTheDocument()
  })

  it('shows no question mark next to a late start when the length is known', () => {
    renderWithTooltip(
      <RecordingLog
        entries={[entry({ id: '1', ...saved, songDurationSec: 240, startedLateSec: 90 })]}
        onTrimEntry={vi.fn()}
      />
    )
    expect(screen.getByTestId('started-late')).toBeInTheDocument()
    expect(screen.queryByTestId('not-checked')).not.toBeInTheDocument()
  })

  it('announces a song whose length is unknown, alone or with a late start', () => {
    const { rerender } = renderWithTooltip(<RecordingLog entries={[]} onTrimEntry={vi.fn()} />)
    const unknown = entry({ id: '1', title: 'Unknown', artist: 'Band', ...saved })
    rerender(
      <TooltipProvider>
        <RecordingLog entries={[unknown]} onTrimEntry={vi.fn()} />
      </TooltipProvider>
    )
    expect(screen.getByRole('status')).toHaveTextContent(
      "Track 1 saved: Unknown by Band. Not checked: the player didn't say how long the song is"
    )

    const late = entry({ id: '2', title: 'Late', artist: 'Band', ...saved, startedLateSec: 65, startedAt: Date.now() + 1 })
    rerender(
      <TooltipProvider>
        <RecordingLog entries={[unknown, late]} onTrimEntry={vi.fn()} />
      </TooltipProvider>
    )
    expect(screen.getByRole('status')).toHaveTextContent(
      "Track 2 saved: Late by Band. Started late: the first 1:05 is missing. Not checked: the player didn't say how long the song is"
    )
  })

  it('shows nothing about completeness on a row that was not saved', () => {
    renderWithTooltip(
      <RecordingLog
        entries={[
          entry({ id: '1', title: 'Skipped', status: 'skipped', endedEarlySec: 50, songDurationSec: 200 }),
          entry({ id: '2', title: 'Broken', status: 'error', songDurationSec: 200 })
        ]}
        onTrimEntry={vi.fn()}
      />
    )
    for (const id of ['complete', 'not-checked', 'started-late', 'skipped-early', 'cut-off']) {
      expect(screen.queryByTestId(id)).not.toBeInTheDocument()
    }
  })

  it('announces what is missing, or that the whole song is there, when a row lands', () => {
    const { rerender } = renderWithTooltip(<RecordingLog entries={[]} onTrimEntry={vi.fn()} />)
    const cut = entry({
      id: '1', title: 'Cut', artist: 'Band', ...saved, songDurationSec: 240, endedEarlySec: 100, endedBy: 'stopped'
    })
    rerender(
      <TooltipProvider>
        <RecordingLog entries={[cut]} onTrimEntry={vi.fn()} />
      </TooltipProvider>
    )
    expect(screen.getByRole('status')).toHaveTextContent('Track 1 saved: Cut by Band. Cut off: the last 1:40 is missing')

    const whole = entry({ id: '2', title: 'Whole', artist: 'Band', ...saved, songDurationSec: 150, startedAt: Date.now() + 1 })
    rerender(
      <TooltipProvider>
        <RecordingLog entries={[cut, whole]} onTrimEntry={vi.fn()} />
      </TooltipProvider>
    )
    expect(screen.getByRole('status')).toHaveTextContent('Track 2 saved: Whole by Band. Whole song recorded')
  })
})

import { act, render, screen, within } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PlaybackProvider } from '../hooks/usePlayback'
import { CurrentRow } from './RecordingLog'
import { ENDED_MAX_MS, SessionStrip } from './SessionStrip'
import { SongTimeline } from './SongTimeline'
import type { GsmtcTrack, Playback, RecordingEntry, SavingTrack } from '../types'

const track: GsmtcTrack = { artist: 'The Quiet Orchard', title: 'Paper Satellites', album: '', albumArtFile: '', isPlaying: true }
const entry = (o: Partial<RecordingEntry>): RecordingEntry => ({
  id: 'x', artist: 'A', title: 'Song', filePath: 'C:\\a.mp3', durationSec: 200, status: 'ok', startedAt: 1, songDurationSec: 200, ...o
})
const saving = (id: number, title: string): SavingTrack => ({ ...track, entryId: String(id), title })
const recordingNow: Playback = { positionMs: 84_000, durationMs: 246_000, recording: { entryId: '9', recordedMs: 84_000, startedLateMs: 0 } }

async function show(ui: ReactElement, playback: Playback | null) {
  window.electronAPI.getPlayback = () => Promise.resolve(playback)
  const view = render(<PlaybackProvider refreshKey="k">{ui}</PlaybackProvider>)
  await screen.findByTestId('ready').catch(() => {})
  return view
}
const ready = <i data-testid="ready" />

describe('SessionStrip', () => {
  const labels = () => screen.getAllByRole('listitem').map((li) => li.title)

  it('is not there before anything is recorded', async () => {
    await show(<>{ready}<SessionStrip entries={[]} finalizingTracks={[]} track={track} /></>, null)
    expect(screen.queryByRole('region', { name: /songs of this session/i })).not.toBeInTheDocument()
  })

  it('lists saved songs oldest first, then the one being saved, then the one being recorded', async () => {
    const entries = [entry({ id: 'b', title: 'Second', startedAt: 2 }), entry({ id: 'a', title: 'First', startedAt: 1 })]
    await show(<SessionStrip entries={entries} finalizingTracks={[saving(3, 'Third')]} track={track} />, recordingNow)
    await screen.findByTitle(/recording now/)
    expect(labels()).toEqual(['First, whole song', 'Second, whole song', 'Third, saving', 'Paper Satellites, recording now'])
  })

  it('leaves out songs that have no file', async () => {
    const entries = [entry({ id: 'a', title: 'Kept' }), entry({ id: 'b', title: 'Skipped', status: 'skipped' }), entry({ id: 'c', title: 'Broken', status: 'error' })]
    await show(<SessionStrip entries={entries} finalizingTracks={[]} track={track} />, null)
    expect(labels()).toEqual(['Kept, whole song'])
  })

  it('draws a dashed part where the start is missing', async () => {
    const { container } = await show(
      <SessionStrip entries={[entry({ durationSec: 150, startedLateSec: 50 })]} finalizingTracks={[]} track={track} />, null
    )
    expect([...container.querySelectorAll('[data-part]')].map((el) => el.getAttribute('data-part'))).toEqual(['missing', 'recorded'])
  })
})

describe('SessionStrip when a song ends', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  // A recording is known by the id of its row: First 1, Second 2, Third 3.
  const saved = (id: number, title: string) => entry({ id: String(id), title, startedAt: id })
  const first = saved(1, 'First')
  const reading = (id: number, recordedMs: number): Playback => ({
    positionMs: 0, durationMs: 200_000, recording: { entryId: String(id), recordedMs, startedLateMs: 0 }
  })
  const nothing: Playback = { positionMs: 0, durationMs: 200_000, recording: null }
  const labels = () => screen.queryAllByRole('listitem').map((li) => li.title)
  const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))
  /** Shows the strip and returns the way to its next state; each state is asked for at once. */
  const strip = () => {
    let view: ReturnType<typeof render> | null = null
    let key = 0
    return async (answer: Playback | Error, entries: RecordingEntry[], title: string, finalizing: SavingTrack[] = []) => {
      window.electronAPI.getPlayback = () => (answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer))
      const ui = (
        <PlaybackProvider refreshKey={String(++key)}>
          <SessionStrip entries={entries} finalizingTracks={finalizing} track={{ ...track, title }} />
        </PlaybackProvider>
      )
      if (view) view.rerender(ui)
      else view = render(ui)
      await settle()
      return labels()
    }
  }

  it('keeps its place until it is saved, and is never there twice', async () => {
    const next = strip()
    expect(await next(reading(2, 199_000), [first], 'Second')).toEqual(['First, whole song', 'Second, recording now'])
    const waiting = ['First, whole song', 'Second, saving', 'Third, recording now']
    expect(await next(reading(3, 500), [first], 'Third')).toEqual(waiting)
    expect(await next(reading(3, 900), [first], 'Third', [saving(2, 'Second')])).toEqual(waiting)
    expect(await next(reading(3, 1900), [first, saved(2, 'Second')], 'Third')).toEqual([
      'First, whole song', 'Second, whole song', 'Third, recording now'
    ])
  })

  it.each([
    ['the older', saved(1, 'First'), [saving(2, 'Second')], ['First, whole song', 'Second, saving', 'Third, recording now']],
    ['the newer', saved(2, 'Second'), [saving(1, 'First')], ['Second, whole song', 'First, saving', 'Third, recording now']]
  ])('keeps the other song when %s of two saves is finished', async (_which, done, left, expected) => {
    const next = strip()
    await next(reading(2, 20_000), [], 'Second', [saving(1, 'First')])
    const both = await next(reading(3, 500), [], 'Third', [saving(1, 'First'), saving(2, 'Second')])
    expect(both).toEqual(['First, saving', 'Second, saving', 'Third, recording now'])
    expect(await next(reading(3, 900), [done], 'Third', left)).toEqual(expected)
  })

  it('keeps two songs skipped one after the other apart, whatever arrives in between', async () => {
    const next = strip()
    await next(reading(1, 20_000), [], 'First')
    await next(reading(2, 1_500), [], 'Second')
    expect(await next(reading(3, 100), [], 'Third')).toEqual(['First, saving', 'Second, saving', 'Third, recording now'])
    // An older song's save, then an entry of a song that was skipped as a duplicate.
    const skipped = entry({ id: 'x', title: 'Other', status: 'skipped', startedAt: 9 })
    expect(await next(reading(3, 200), [skipped], 'Third', [saving(1, 'First')])).toEqual([
      'First, saving', 'Second, saving', 'Third, recording now'
    ])
    expect(await next(reading(3, 300), [skipped, first], 'Third')).toEqual([
      'First, whole song', 'Second, saving', 'Third, recording now'
    ])
  })

  it('is not brought back when the saved entry arrived before the end was noticed', async () => {
    const next = strip()
    await next(reading(2, 199_000), [first], 'Second')
    expect(await next(nothing, [first, saved(2, 'Second')], 'Second')).toEqual(['First, whole song', 'Second, whole song'])
  })

  it('goes when nothing more is heard, but not while the file is still being saved', async () => {
    const next = strip()
    await next(reading(2, 100_000), [first], 'Second')
    await next(nothing, [first], 'Second', [saving(2, 'Second')])
    await settle(ENDED_MAX_MS * 2)
    expect(labels()).toEqual(['First, whole song', 'Second, saving'])
    await next(nothing, [first], 'Second')
    await settle(ENDED_MAX_MS + 1000)
    expect(labels()).toEqual(['First, whole song'])
  })

  it('is only there once when a reading failed and the song was still being recorded', async () => {
    const next = strip()
    await next(reading(2, 100_000), [first], 'Second')
    await next(new Error('busy'), [first], 'Second')
    expect(await next(reading(2, 102_000), [first], 'Second')).toEqual(['First, whole song', 'Second, recording now'])
  })

  it('does not take a corrected start for the end of the song', async () => {
    const next = strip()
    await next(reading(2, 1_500), [first], 'Second')
    expect(await next(reading(2, 200), [first], 'Second')).toEqual(['First, whole song', 'Second, recording now'])
  })

  it('does not wait for a piece under a second, which the recorder drops', async () => {
    const next = strip()
    await next(reading(2, 600), [first], 'Second')
    expect(await next(nothing, [first], 'Second')).toEqual(['First, whole song'])
  })
})

describe('while the link to the player restarts', () => {
  it('still shows the song as being recorded, without a position', async () => {
    await show(<><SongTimeline /><CurrentRow track={track} elapsed={84} thumbSize="big" /></>, { ...recordingNow, positionMs: null })
    expect(await screen.findByText('Recording now')).toBeInTheDocument()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
    expect(screen.getAllByText('1:24')).toHaveLength(1)
  })
})

describe('CurrentRow', () => {
  it('shows the song while it is recorded', async () => {
    await show(<CurrentRow track={track} elapsed={84} thumbSize="big" />, recordingNow)
    expect(await screen.findByText('Recording now')).toBeInTheDocument()
    expect(screen.getByText('Paper Satellites')).toBeInTheDocument()
    expect(screen.getByText('1:24')).toBeInTheDocument()
  })

  it('stays away when the song plays but is not recorded', async () => {
    await show(<>{<SongTimeline />}<CurrentRow track={track} elapsed={84} thumbSize="big" /></>, { ...recordingNow, recording: null })
    await screen.findByRole('progressbar')
    expect(screen.queryByText('Recording now')).not.toBeInTheDocument()
  })
})

describe('SongTimeline', () => {
  it('shows the time, the length and the position as a bar', async () => {
    const { container } = await show(<SongTimeline />, recordingNow)
    const bar = await screen.findByRole('progressbar', { name: 'Song position' })
    expect(bar).toHaveAttribute('aria-valuetext', '1:24 of 4:06')
    expect(within(container).getByText('4:06')).toBeInTheDocument()
  })

  it('shows nothing for a player that gives no song length, whose position is only a guess', async () => {
    const { container } = await show(<SongTimeline />, { ...recordingNow, durationMs: 0 })
    expect(container).toBeEmptyDOMElement()
  })
})

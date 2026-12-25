import { act, fireEvent, render, screen } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PLAYBACK_POLL_MS, PlaybackProvider } from '../hooks/usePlayback'
import type { Playback } from '../types'
import { RecordButton, PAUSE_SHOWN_AFTER_MS, idleCaption, formatCounter, parseRecordStyle, tapeProgress, packRadii, stripShares, TAPE_SWEEP_SEC } from './RecordButton'

// What Windows says about a player that never gives its time: position 0 (plus a guess), no length.
const noSongTime: Playback = { positionMs: 2_000, durationMs: 0, recording: { entryId: '1', recordedMs: 5_000, startedLateMs: 0 } }

/** Renders with the player's answer already in. */
async function renderPlaying(ui: ReactElement, playback: Playback | null = noSongTime) {
  window.electronAPI.getPlayback = () => Promise.resolve(playback)
  const wrap = (el: ReactElement) => <PlaybackProvider refreshKey="k">{el}</PlaybackProvider>
  const view = render(wrap(ui))
  await act(async () => {})
  return { ...view, rerender: (el: ReactElement) => view.rerender(wrap(el)) }
}

describe('RecordButton', () => {
  it('renders the idle state', () => {
    render(
      <RecordButton
        isRecording={false}
        elapsed={0}
        onStart={vi.fn()}
        onStop={vi.fn()}
      />
    )
    expect(screen.getByRole('button', { name: /start recording/i })).toBeInTheDocument()
  })

  it('renders the active-recording state with formatted elapsed time', async () => {
    await renderPlaying(
      <RecordButton
        recordStyle="vinyl"
        isRecording
        elapsed={125}
        onStart={vi.fn()}
        onStop={vi.fn()}
      />
    )
    expect(screen.getByRole('button', { name: /stop recording/i })).toBeInTheDocument()
    expect(screen.getByText('02:05')).toBeInTheDocument() // formatElapsed(125)
  })

  it('formats elapsed time past an hour as h:mm:ss', async () => {
    await renderPlaying(
      <RecordButton
        isRecording
        elapsed={3725} // 1:02:05
        onStart={vi.fn()}
        onStop={vi.fn()}
      />
    )
    expect(screen.getByText('1:02:05')).toBeInTheDocument()
  })

  it.each(['cassette', 'vinyl'] as const)('leaves the time to the timeline when the player gives one (%s)', async (recordStyle) => {
    const ui = <RecordButton recordStyle={recordStyle} isRecording elapsed={65} onStart={vi.fn()} onStop={vi.fn()} />
    await renderPlaying(ui, { ...noSongTime, durationMs: 200_000 })
    expect(screen.getByRole('status')).toHaveTextContent('Recording')
    expect(screen.queryByText(/1:05/)).not.toBeInTheDocument()
  })

  it.each([
    ['a player that gives no length', noSongTime, true],
    ['a player whose position is unknown', { ...noSongTime, positionMs: null, durationMs: 200_000 }, true],
    ['a pause, when no song is being recorded', { ...noSongTime, recording: null }, false],
    ['no answer', null, false]
  ])('shows how much is recorded only while a song is and nothing else shows a time: %s', async (_, playback, shown) => {
    await renderPlaying(<RecordButton isRecording elapsed={65} onStart={vi.fn()} onStop={vi.fn()} />, playback)
    expect(screen.queryAllByText('1:05')).toHaveLength(shown ? 1 : 0)
  })

  describe('while the music is paused', () => {
    const song = { title: 'Solar', artist: 'Reble', isPlaying: true }
    const pausedSong = { ...song, isPlaying: false }
    const recordingSong: Playback = { ...noSongTime, durationMs: 200_000 }
    const noSong: Playback = { ...recordingSong, recording: null }
    const button = (props: Partial<Parameters<typeof RecordButton>[0]> = {}) => (
      <RecordButton isRecording elapsed={300} track={pausedSong} onStart={vi.fn()} onStop={vi.fn()} {...props} />
    )
    const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
    const reels = (container: HTMLElement) => [...container.querySelectorAll('g[class*="vinyl-spin"]')].map((g) => g.getAttribute('class'))
    const tape = (container: HTMLElement) => [...container.querySelectorAll('g[clip-path="url(#cassette-strip-clip)"] circle')].map((c) => c.getAttribute('style'))

    beforeEach(() => void vi.useFakeTimers())
    afterEach(() => void vi.useRealTimers())

    it('says so, stops the reels and the tape where they are, and turns the red light off', async () => {
      const { container, rerender } = await renderPlaying(button({ track: song }), recordingSong)
      const tapeBefore = tape(container)
      window.electronAPI.getPlayback = () => Promise.resolve(noSong)
      rerender(button({ elapsed: 300 }))
      await wait(PLAYBACK_POLL_MS) // the recorder has let go of the song
      await wait(PAUSE_SHOWN_AFTER_MS)
      expect(screen.getByRole('status')).toHaveTextContent('Paused')
      expect(screen.queryByText('Recording')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Stop recording now' })).toBeInTheDocument()
      expect(container.querySelector('[data-led="glow"]')).toHaveAttribute('opacity', '0')
      rerender(button({ elapsed: 420 }))
      expect(tape(container)).toEqual(tapeBefore)
      expect(reels(container)).toHaveLength(2)
      reels(container).forEach((c) => expect(c).toContain('infinite_paused]'))

      // Recording again the moment the music plays.
      rerender(button({ track: song, elapsed: 0 }))
      expect(screen.getByRole('status')).toHaveTextContent('Recording')
      reels(container).forEach((c) => expect(c).not.toContain('paused'))
    })

    it('stays on "Recording" through the short pause of a player loading a song', async () => {
      const { rerender } = await renderPlaying(button({ track: song }), noSong)
      rerender(button())
      await wait(PAUSE_SHOWN_AFTER_MS - 1)
      expect(screen.getByRole('status')).toHaveTextContent('Recording')
      rerender(button({ track: song }))
      await wait(PAUSE_SHOWN_AFTER_MS)
      rerender(button())
      await wait(PAUSE_SHOWN_AFTER_MS - 1)
      expect(screen.getByRole('status')).toHaveTextContent('Recording')
    })

    it('stays on "Recording" while the recorder is still on the song', async () => {
      await renderPlaying(button(), recordingSong)
      await wait(PAUSE_SHOWN_AFTER_MS * 3)
      expect(screen.getByRole('status')).toHaveTextContent('Recording')
    })

    it('says it waits for music at once when recording is switched on with nothing playing', async () => {
      const nothing = { title: '', artist: '', isPlaying: false }
      const { rerender } = await renderPlaying(button({ isRecording: false, track: nothing, elapsed: 0 }), null)
      await wait(PAUSE_SHOWN_AFTER_MS)
      rerender(button({ track: nothing, elapsed: 0 }))
      expect(screen.getByRole('status')).toHaveTextContent('Waiting for music')
      expect(screen.getByText('Records when music plays')).toBeInTheDocument()
    })

    it('stops the vinyl record too', async () => {
      const { container } = await renderPlaying(button({ recordStyle: 'vinyl' }), noSong)
      await wait(PAUSE_SHOWN_AFTER_MS)
      expect(container.querySelector('svg[class*="vinyl-spin"]')?.getAttribute('class')).toContain('infinite_paused]')
    })
  })

  it('formats the tape counter without a padded minute, and clamps bad input', () => {
    expect(formatCounter(0)).toBe('0:00')
    expect(formatCounter(22)).toBe('0:22')
    expect(formatCounter(125)).toBe('2:05')
    expect(formatCounter(725)).toBe('12:05')
    expect(formatCounter(3725)).toBe('1:02:05')
    expect(formatCounter(-5)).toBe('0:00')
    expect(formatCounter(NaN)).toBe('0:00')
    expect(formatCounter(Infinity)).toBe('0:00')
    expect(formatCounter(9e9)).toBe('99:59:59')
  })

  it('cassette counter shows one readable time for assistive tech and rolls drums visually', async () => {
    const props = { onStart: vi.fn(), onStop: vi.fn() }
    const { container, rerender } = await renderPlaying(<RecordButton recordStyle="cassette" isRecording elapsed={22} {...props} />)
    // Exactly one accessible time string; the individual drums are hidden from readers.
    expect(screen.getByText('0:22')).toBeInTheDocument()
    expect(container.querySelector('[aria-hidden="true"] .h-8')).not.toBeNull()

    // Ticking one second rolls only the drum that changed: 0:22 -> 0:23.
    const before = container.querySelectorAll('span[class*="digit-roll"]')
    expect(before.length).toBe(3)
    rerender(<RecordButton recordStyle="cassette" isRecording elapsed={23} {...props} />)
    expect(screen.getByText('0:23')).toBeInTheDocument()
    const rolled = Array.from(container.querySelectorAll('span[class*="digit-roll"]')).map(
      (el) => el.textContent
    )
    // [minutes drum, tens drum, ones drum]: ones shows "2" (prev) stacked over "3" (cur)
    expect(rolled[2]).toBe('23')
    // and reduced motion turns the roll off.
    container.querySelectorAll('span[class*="digit-roll"]').forEach((el) => {
      expect(el.className).toMatch(/motion-reduce:animate-none/)
    })
  })

  it('gives the vinyl spin and record-ring a motion-reduce alternative in both states', () => {
    const { container: idle } = render(
      <RecordButton recordStyle="vinyl" isRecording={false} elapsed={0} onStart={vi.fn()} onStop={vi.fn()} />
    )
    // The spin communicates state, but Play/Stop icon + label color already
    // do too — so it's safe to freeze under reduced motion.
    expect(idle.querySelector('svg')?.className.baseVal).toMatch(/motion-reduce:animate-none/)
    expect(idle.querySelector('svg')?.className.baseVal).toMatch(/motion-safe:animate-\[vinyl-spin/)

    const { container: recording } = render(
      <RecordButton recordStyle="vinyl" isRecording elapsed={0} onStart={vi.fn()} onStop={vi.fn()} />
    )
    expect(recording.querySelector('svg')?.className.baseVal).toMatch(/motion-reduce:animate-none/)
    const button = screen.getAllByRole('button', { name: /stop recording/i })[0]
    // Reduced motion: the button itself shows a static ring, and the pulsing layer is hidden.
    expect(button.className).toMatch(/motion-reduce:shadow-\[/)
    const halo = button.querySelector('span[class*="record-halo"]')
    expect(halo?.className).toMatch(/motion-safe:animate-\[record-halo/)
    expect(halo?.className).toMatch(/motion-reduce:hidden/)
    // The pulse must never animate box-shadow itself (main-thread repaint every frame).
    expect(button.className).not.toMatch(/animate-\[record-ring/)
  })

  it('parses the stored record style, falling back to cassette for anything unknown', () => {
    expect(parseRecordStyle('cassette')).toBe('cassette')
    expect(parseRecordStyle('vinyl')).toBe('vinyl')
    expect(parseRecordStyle(null)).toBe('cassette')
    expect(parseRecordStyle('bogus')).toBe('cassette')
  })

  it('cassette style turns the reels only while recording, and honors reduced motion', () => {
    const props = { elapsed: 0, onStart: vi.fn(), onStop: vi.fn() }
    const { container: idle } = render(<RecordButton recordStyle="cassette" isRecording={false} {...props} />)
    expect(idle.querySelectorAll('g[class*="vinyl-spin"]')).toHaveLength(0)
    expect(idle.querySelector('button')?.className).toMatch(/record-button-cassette/)

    const { container: rec } = render(<RecordButton recordStyle="cassette" isRecording {...props} />)
    const reels = rec.querySelectorAll('g[class*="vinyl-spin"]')
    expect(reels).toHaveLength(2)
    reels.forEach((reel) => {
      expect(reel.getAttribute('class')).toMatch(/motion-safe:animate-\[vinyl-spin/)
      expect(reel.getAttribute('class')).toMatch(/motion-reduce:animate-none/)
    })
  })

  it('tape trades size between the packs smoothly and never leaves its bounds', () => {
    // Sweeps 0 -> 1 -> 0 (no snap back), wrapping cleanly for any elapsed value.
    expect(tapeProgress(0)).toBe(0)
    expect(tapeProgress(TAPE_SWEEP_SEC / 2)).toBe(1)
    expect(tapeProgress(TAPE_SWEEP_SEC)).toBe(0)
    expect(tapeProgress(TAPE_SWEEP_SEC / 4)).toBeCloseTo(0.5)
    expect(tapeProgress(-TAPE_SWEEP_SEC / 4)).toBeCloseTo(0.5)

    const start = packRadii(0)
    const mid = packRadii(0.5)
    const end = packRadii(1)
    expect(start.left).toBeGreaterThan(start.right)
    expect(end.right).toBeGreaterThan(end.left)
    expect(mid.left).toBeCloseTo(mid.right)
    // Conserved "amount of tape": r^2 sums to a constant across the sweep.
    expect(start.left ** 2 + start.right ** 2).toBeCloseTo(end.left ** 2 + end.right ** 2)
    // Garbage in can't produce an out-of-range radius.
    for (const bad of [NaN, Infinity, -5, 9]) {
      const r = packRadii(bad)
      expect(r.left).toBeGreaterThanOrEqual(9.4)
      expect(r.left).toBeLessThanOrEqual(11)
      expect(r.right).toBeGreaterThanOrEqual(9.4)
      expect(r.right).toBeLessThanOrEqual(11)
    }
  })

  it('center strip shows brown on both sides; each side can reach the middle, and they never overlap', () => {
    const start = stripShares(0)
    const end = stripShares(1)
    // Full left reel reaches the middle of the strip; the right is small but present.
    expect(start.left).toBeCloseTo(0.5)
    expect(start.right).toBeGreaterThan(0)
    expect(start.left).toBeGreaterThan(start.right)
    // The right grows to the very same maximum, and the left shrinks to the same minimum.
    expect(end.right).toBeCloseTo(start.left)
    expect(end.left).toBeCloseTo(start.right)
    expect(stripShares(0.5).left).toBeCloseTo(stripShares(0.5).right)
    // Two edges, always separate: together they never cover the whole strip.
    for (const p of [0, 0.25, 0.5, 0.75, 1]) {
      const r = stripShares(p)
      expect(r.left + r.right).toBeLessThan(1)
    }
    for (const bad of [NaN, Infinity, -3, 7]) {
      const r = stripShares(bad)
      expect(r.left).toBeGreaterThanOrEqual(0.08)
      expect(r.left).toBeLessThanOrEqual(0.5)
      expect(r.right).toBeGreaterThanOrEqual(0.08)
      expect(r.right).toBeLessThanOrEqual(0.5)
    }
  })

  it('cassette key names the action in words and the button explains itself on hover', () => {
    const props = { elapsed: 0, onStart: vi.fn(), onStop: vi.fn() }
    const { container: idle } = render(<RecordButton recordStyle="cassette" isRecording={false} {...props} />)
    // A deck's record key: "REC", not "Start" beside a play triangle, which under Now Playing
    // reads as "play the song". The accessible name still says what pressing does.
    expect(idle.querySelector('.record-button-key')?.textContent).toBe('Rec')
    expect(idle.querySelector('button')?.getAttribute('aria-label')).toBe('Start recording')
    expect(idle.querySelector('button')?.getAttribute('title')).toBe('Click to start recording')
    // The idle nudge is motion-only: gated behind motion-safe, stopped on hover.
    const idleKey = idle.querySelector('button span[class*="key-nudge"]')
    expect(idleKey?.className).toMatch(/motion-safe:animate-\[key-nudge/)
    expect(idleKey?.className).toMatch(/group-hover:animate-none/)

    const { container: rec } = render(<RecordButton recordStyle="cassette" isRecording {...props} />)
    expect(rec.querySelector('button')?.textContent).toMatch(/stop/i)
    expect(rec.querySelector('button')?.getAttribute('title')).toMatch(/stop after this song.*twice.*right away/i)
    expect(rec.querySelector('button span[class*="key-nudge"]')).toBeNull()
  })

  it('shows the same state-aware idle caption for the cassette and the vinyl', () => {
    const props = { isRecording: false, elapsed: 0, onStart: vi.fn(), onStop: vi.fn() }
    const { container: tape } = render(<RecordButton recordStyle="cassette" {...props} />)
    expect(tape.textContent).toMatch(/waiting for music/i)
    expect(tape.textContent).not.toMatch(/click to start/i)
    const { container: vinyl } = render(<RecordButton recordStyle="vinyl" {...props} />)
    expect(vinyl.textContent).toMatch(/waiting for music/i)
    expect(vinyl.textContent).not.toMatch(/click to start/i)
  })

  it('shows a plain, fixed "Recording" status while recording, with no rotating flavor text', () => {
    vi.useFakeTimers()
    try {
      const { container } = render(
        <RecordButton
          recordStyle="cassette"
          isRecording
          elapsed={3}
          track={{ title: 'Solar', artist: 'Reble', isPlaying: true }}
          onStart={vi.fn()}
          onStop={vi.fn()}
        />
      )
      expect(container.textContent).toMatch(/recording/i)
      act(() => {
        vi.advanceTimersByTime(20_000)
      })
      expect(container.textContent).toMatch(/recording/i)
      expect(container.textContent).not.toMatch(/rolling tape|side a rolling|laying down|in the booth/i)
    } finally {
      vi.useRealTimers()
    }
  })

  it('has no continuous transitions, and never uses an inline transition', () => {
    const props = { elapsed: 75, onStart: vi.fn(), onStop: vi.fn() }
    const { container } = render(<RecordButton recordStyle="cassette" isRecording {...props} />)
    // Inline styles beat utility classes, so a transition in a style attribute could never be
    // switched off by motion-reduce.
    const inline = Array.from(container.querySelectorAll<HTMLElement | SVGElement>('[style]')).filter((el) =>
      /transition/i.test(el.getAttribute('style') ?? '')
    )
    expect(inline).toHaveLength(0)

    // The tape's size changes were once 1-second transitions restarted every second, which kept
    // the window redrawing every frame (measured). They step instead: nothing in the drawing
    // may carry a size transition.
    expect(container.querySelectorAll('svg [class*="duration-1000"]')).toHaveLength(0)
    expect(container.querySelectorAll('svg [class*="transition-[r]"]')).toHaveLength(0)
  })
})

describe('stop after this song', () => {
  const props = { elapsed: 5, onStart: vi.fn() }

  it('first says one click waits for the song, then says the next click stops now', () => {
    const onStop = vi.fn()
    const { rerender } = render(<RecordButton isRecording onStop={onStop} {...props} />)
    let button = screen.getByRole('button', { name: 'Stop recording after this song' })
    expect(screen.getByRole('status')).toHaveTextContent('Recording')
    fireEvent.click(button)
    expect(onStop).toHaveBeenCalledTimes(1)

    rerender(<RecordButton isRecording stopPending onStop={onStop} {...props} />)
    button = screen.getByRole('button', { name: 'Stop recording now' })
    expect(button.getAttribute('title')).toMatch(/again to stop right away/i)
    expect(button.textContent).toMatch(/now/i)
    // One line, announced to screen readers.
    expect(screen.getByRole('status')).toHaveTextContent('Stops after song')
    fireEvent.click(button)
    expect(onStop).toHaveBeenCalledTimes(2)
  })

  it('ignores a stale "waiting" flag when not recording', () => {
    render(<RecordButton isRecording={false} stopPending onStop={vi.fn()} {...props} />)
    expect(screen.getByRole('button', { name: 'Start recording' })).toBeInTheDocument()
    expect(screen.queryByText(/stops after song/i)).not.toBeInTheDocument()
  })
})

describe('idle caption', () => {
  const playing = { title: 'Solar', artist: 'Reble', isPlaying: true }

  it('says what the app sees: music playing, paused, or none', () => {
    expect(idleCaption(playing, false).status).toBe('Ready to record')
    expect(idleCaption({ ...playing, isPlaying: false }, false).status).toBe('Paused')
    expect(idleCaption(undefined, false).status).toBe('Waiting for music')
    expect(idleCaption({ title: '  ', artist: '', isPlaying: true }, false).status).toBe('Waiting for music')
  })

  it('never repeats the song name, since Now Playing already shows it', () => {
    for (const track of [playing, { ...playing, isPlaying: false }]) {
      for (const hot of [false, true]) {
        const { status, detail } = idleCaption(track, hot)
        expect(status + detail).not.toMatch(/solar|reble/i)
      }
    }
  })

  it('has nothing extra to say about a playing or paused song until the pointer is on the button', () => {
    expect(idleCaption(playing, false).detail).toBe('')
    expect(idleCaption({ ...playing, isPlaying: false }, false).detail).toBe('')
  })

  it('swaps in what pressing does while the pointer or focus is on the button, and says only what is true', () => {
    expect(idleCaption(playing, true).detail).toBe('Press to start recording')
    expect(idleCaption({ ...playing, isPlaying: false }, true).detail).toBe('Press to arm, then resume your music')
    expect(idleCaption(undefined, true).detail).toMatch(/arm/i)
    expect(idleCaption(playing, true).detail).not.toMatch(/this track/i)
  })

  it('with nothing playing, nudges the user to play something', () => {
    expect(idleCaption(undefined, false).detail).toBe('Play music in any app to record it')
  })

  it('with nothing playing, the hover hint says pressing only arms the recorder', () => {
    expect(idleCaption(undefined, true).detail).toBe('Press to arm. Recording starts when music plays')
  })

  function renderIdle(track?: { title: string; artist: string; isPlaying: boolean }) {
    return render(
      <RecordButton isRecording={false} elapsed={0} track={track} onStart={vi.fn()} onStop={vi.fn()} />
    )
  }

  it('no longer shows a static "Click to start" line, and does not repeat the song title', () => {
    renderIdle(playing)
    expect(screen.queryByText(/click to start/i)).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Ready to record')
    expect(screen.queryByText(/solar/i)).not.toBeInTheDocument()
  })

  it('shows the hint on hover and clears it when the pointer leaves', () => {
    renderIdle(playing)
    const button = screen.getByRole('button', { name: /start recording/i })

    fireEvent.mouseEnter(button)
    expect(screen.getByText('Press to start recording')).toBeInTheDocument()

    fireEvent.mouseLeave(button)
    expect(screen.queryByText('Press to start recording')).not.toBeInTheDocument()
  })

  it('lights the cassette LED amber only when music is playing', () => {
    const led = (c: HTMLElement) => c.querySelector('circle[data-led="light"]')?.getAttribute('fill')
    const withMusic = renderIdle(playing)
    expect(led(withMusic.container)).toBe('var(--cassette-hub-orange)')
    withMusic.unmount()
    const paused = renderIdle({ ...playing, isPlaying: false })
    expect(led(paused.container)).toBe('var(--cassette-recess)')
  })

  it('lights the cassette LED with the recording rust while recording, not a separate red', () => {
    const { container } = render(
      <RecordButton recordStyle="cassette" isRecording elapsed={3} onStart={vi.fn()} onStop={vi.fn()} />
    )
    // The light itself, not the glow drawn under it (both sit at cx=100).
    expect(container.querySelector('circle[data-led="light"]')?.getAttribute('fill')).toBe('var(--cassette-led-rec)')
  })

  it('shows the LED glow only while recording, fading it rather than removing it', () => {
    const props = { recordStyle: 'cassette' as const, elapsed: 3, onStart: vi.fn(), onStop: vi.fn() }
    const { container, rerender } = render(<RecordButton isRecording {...props} />)
    const glow = () => container.querySelector('circle[data-led="glow"]')
    expect(glow()?.getAttribute('opacity')).toBe('0.3')
    rerender(<RecordButton isRecording={false} {...props} />)
    // Still there (so it can fade with the light), just invisible.
    expect(glow()?.getAttribute('opacity')).toBe('0')
    expect(glow()?.getAttribute('class')).toMatch(/transition-\[opacity\]/)
  })

  it('prints both label stripes in the cassette\'s own colours, so no theme can fade them into the label', () => {
    const { container } = render(<RecordButton recordStyle="cassette" isRecording={false} elapsed={0} onStart={vi.fn()} onStop={vi.fn()} />)
    const stripes = [...container.querySelectorAll('.record-button-cassette rect[width="98"][height="3"]')]
    expect(stripes.map((r) => r.getAttribute('fill'))).toEqual(['var(--cassette-label-stripe-top)', 'var(--cassette-label-stripe)'])
  })

  it('keeps the cassette free of raw hex colours so a palette change reaches it, idle and recording', async () => {
    // Recording also renders the tape counter (its own colours), so check both branches.
    for (const isRecording of [false, true]) {
      const { container, unmount } = await renderPlaying(
        <RecordButton recordStyle="cassette" isRecording={isRecording} elapsed={65} onStart={vi.fn()} onStop={vi.fn()} />
      )
      expect(screen.queryAllByText('1:05')).toHaveLength(isRecording ? 1 : 0)
      const markup = container.innerHTML
      expect(markup, `isRecording=${isRecording}`).not.toMatch(/(fill|stroke)="#[0-9a-f]{3,8}"/i)
      expect(markup, `isRecording=${isRecording}`).not.toMatch(/\[#[0-9a-f]{3,8}\]/i)
      unmount()
    }
  })

  // jsdom has no layout, so this only pins the class; the real two-line height (33px, same idle and
  // hovered) was measured in the running app.
  it('gives the idle hint a two-line minimum height (class only; jsdom cannot measure layout)', () => {
    const { container } = renderIdle(playing)
    const hint = container.querySelector('p[role="status"] + p')
    expect(hint?.className).toMatch(/min-h-\[3em\]/)
  })
})


describe('RecordButton: recording started mid-song', () => {
  const prompt = { title: 'Long Song', artist: 'Band', positionMs: 90_000, canRestart: true }
  const choosing = { phase: 'choosing' as const, prompt }

  function renderChoosing(over: Partial<React.ComponentProps<typeof RecordButton>> = {}) {
    const onChooseMidSong = vi.fn()
    const onStop = vi.fn()
    render(
      <RecordButton
        isRecording
        phase={choosing}
        elapsed={0}
        onStart={vi.fn()}
        onStop={onStop}
        onChooseMidSong={onChooseMidSong}
        {...over}
      />
    )
    return { onChooseMidSong, onStop }
  }

  it('says how far into the song it is and offers the three choices', () => {
    renderChoosing()
    expect(screen.getByText('1:30 into this song')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Restart this song' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Wait for the next song' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Record from here' })).toBeInTheDocument()
  })

  it('sends the matching answer for each button', () => {
    const { onChooseMidSong } = renderChoosing()
    fireEvent.click(screen.getByRole('button', { name: 'Restart this song' }))
    fireEvent.click(screen.getByRole('button', { name: 'Wait for the next song' }))
    fireEvent.click(screen.getByRole('button', { name: 'Record from here' }))
    expect(onChooseMidSong.mock.calls.map((c) => c[0])).toEqual(['restart', 'wait', 'here'])
  })

  it('leaves out "Restart this song" when the player cannot go back, and focuses the first choice left', () => {
    renderChoosing({ phase: { phase: 'choosing', prompt: { ...prompt, canRestart: false } } })
    expect(screen.queryByRole('button', { name: 'Restart this song' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Wait for the next song' })).toHaveFocus()
  })

  it('moves focus to the first choice when the prompt opens', () => {
    renderChoosing()
    expect(screen.getByRole('button', { name: 'Restart this song' })).toHaveFocus()
  })

  it('does not take focus from a field the user is typing in when the prompt arrives', () => {
    const props = { isRecording: true, elapsed: 0, onStart: vi.fn(), onStop: vi.fn() }
    const { rerender } = render(
      <div>
        <input aria-label="search" />
        <RecordButton {...props} phase={{ phase: 'normal' }} />
      </div>
    )
    const field = screen.getByLabelText('search')
    field.focus()
    rerender(
      <div>
        <input aria-label="search" />
        <RecordButton {...props} phase={choosing} />
      </div>
    )
    expect(field).toHaveFocus()
  })

  it('puts focus back on the record button when a choice removes the button that had it', () => {
    const props = { isRecording: true, elapsed: 0, onStart: vi.fn(), onStop: vi.fn() }
    const { rerender } = render(<RecordButton {...props} phase={choosing} />)
    expect(screen.getByRole('button', { name: 'Restart this song' })).toHaveFocus()
    rerender(<RecordButton {...props} phase={{ phase: 'restarting' }} />)
    expect(screen.getByRole('button', { name: 'Stop recording now' })).toHaveFocus()
  })

  it('does not look like tape is rolling while nothing is being saved', () => {
    const { container } = render(
      <RecordButton isRecording phase={choosing} elapsed={7} onStart={vi.fn()} onStop={vi.fn()} />
    )
    // No running counter, no "Recording" status, no halo, and the LED glow is off.
    expect(screen.queryByText('Recording')).not.toBeInTheDocument()
    expect(screen.queryByText('0:07')).not.toBeInTheDocument()
    expect(container.querySelector('[data-led="glow"]')).toHaveAttribute('opacity', '0')
  })

  it('still stops with one click while the prompt is up', () => {
    const { onStop } = renderChoosing()
    fireEvent.click(screen.getAllByRole('button', { name: /stop recording/i })[0])
    expect(onStop).toHaveBeenCalledTimes(1)
  })

  it('shows the restart in progress', () => {
    render(
      <RecordButton isRecording phase={{ phase: 'restarting' }} elapsed={0} onStart={vi.fn()} onStop={vi.fn()} />
    )
    expect(screen.getByRole('status')).toHaveTextContent('Restarting song')
    expect(screen.queryByRole('button', { name: 'Record from here' })).not.toBeInTheDocument()
  })

  it('shows the wait, with the reason a restart fell back to it', () => {
    render(
      <RecordButton
        isRecording
        phase={{ phase: 'waiting', note: "The player didn't go back to the start, so Autotape is waiting for the next song." }}
        elapsed={0}
        onStart={vi.fn()}
        onStop={vi.fn()}
      />
    )
    expect(screen.getByRole('status')).toHaveTextContent('Waiting for next song')
    expect(screen.getByText(/didn't go back to the start/)).toBeInTheDocument()
  })

  it('after the recorder stopped on its own, does not present a normal recording', () => {
    render(
      <RecordButton
        isRecording
        phase={{ phase: 'waiting', note: 'The recorder stopped on its own, so this song was not saved. Autotape is waiting for the next song.' }}
        elapsed={754}
        onStart={vi.fn()}
        onStop={vi.fn()}
      />
    )
    // What the user reads: the state and the reason.
    expect(screen.getByRole('status')).toHaveTextContent('Waiting for next song')
    expect(screen.getByText(/The recorder stopped on its own/)).toBeInTheDocument()
    // What must be gone: the "Recording" label, the running counter and the "after this song" stop.
    expect(screen.queryByText('Recording')).not.toBeInTheDocument()
    expect(screen.queryByText(/12:34|12\.34|754/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Stop recording after this song' })).not.toBeInTheDocument()
    // It can still be stopped, and says so.
    expect(screen.getByRole('button', { name: 'Stop recording now' })).toBeInTheDocument()
  })

  it('goes back to the normal recording view once the next song starts', () => {
    const props = { isRecording: true, elapsed: 3, onStart: vi.fn(), onStop: vi.fn() }
    const { rerender } = render(<RecordButton {...props} phase={{ phase: 'waiting', note: 'The recorder stopped on its own.' }} />)
    expect(screen.queryByText('Recording')).not.toBeInTheDocument()

    rerender(<RecordButton {...props} phase={{ phase: 'normal' }} />)

    expect(screen.getByText('Recording')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Stop recording after this song' })).toBeInTheDocument()
  })

  it('while no song is being saved, the button says it stops now, not "after this song"', () => {
    render(
      <RecordButton isRecording phase={choosing} elapsed={0} onStart={vi.fn()} onStop={vi.fn()} />
    )
    expect(screen.getByRole('button', { name: 'Stop recording now' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Stop recording after this song' })).not.toBeInTheDocument()
  })

  it('a phase left over from before cannot relabel an idle button', () => {
    render(
      <RecordButton isRecording={false} phase={choosing} elapsed={0} onStart={vi.fn()} onStop={vi.fn()} />
    )
    expect(screen.queryByText(/into this song/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /start recording/i })).toBeInTheDocument()
  })
})

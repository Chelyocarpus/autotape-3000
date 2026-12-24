import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PLAYBACK_POLL_MS, PlaybackProvider, usePlayback } from './usePlayback'
import type { Playback } from '../types'

const at = (positionMs: number): Playback => ({ positionMs, durationMs: 200_000, recording: null })
let renders = 0
function Position() {
  renders++
  const playback = usePlayback()
  return <p>{playback ? `at ${playback.positionMs}` : 'nothing'}</p>
}
const tree = (key: string) => (
  <PlaybackProvider refreshKey={key}>
    <Position />
  </PlaybackProvider>
)
const flush = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))
let hidden = false

describe('PlaybackProvider', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    hidden = false
    renders = 0
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('asks at once and then every second', async () => {
    let n = 0
    window.electronAPI.getPlayback = vi.fn(async () => at(n++ * 1000))
    render(tree('a'))
    await flush()
    expect(screen.getByText('at 0')).toBeInTheDocument()
    await flush(PLAYBACK_POLL_MS)
    expect(screen.getByText('at 1000')).toBeInTheDocument()
  })

  it('re-renders nothing while the answer stays the same (a paused song)', async () => {
    window.electronAPI.getPlayback = vi.fn(async () => at(5_000))
    render(tree('a'))
    await flush()
    const before = renders
    await flush(PLAYBACK_POLL_MS * 5)
    expect(window.electronAPI.getPlayback).toHaveBeenCalledTimes(6)
    expect(renders).toBe(before)
  })

  it('does not ask while the window is hidden, and asks as soon as it shows', async () => {
    window.electronAPI.getPlayback = vi.fn(async () => at(5_000))
    hidden = true
    render(tree('a'))
    await flush(PLAYBACK_POLL_MS * 3)
    expect(window.electronAPI.getPlayback).not.toHaveBeenCalled()
    hidden = false
    document.dispatchEvent(new Event('visibilitychange'))
    await flush()
    expect(screen.getByText('at 5000')).toBeInTheDocument()
  })

  it('waits for a slow answer instead of asking again', async () => {
    window.electronAPI.getPlayback = vi.fn(() => new Promise<Playback | null>(() => {}))
    render(tree('a'))
    await flush(PLAYBACK_POLL_MS * 4)
    expect(window.electronAPI.getPlayback).toHaveBeenCalledTimes(1)
  })

  it('drops a late answer about the song before', async () => {
    let answerOld: (p: Playback) => void = () => {}
    window.electronAPI.getPlayback = vi
      .fn()
      .mockImplementationOnce(() => new Promise<Playback>((r) => (answerOld = r)))
      .mockResolvedValue(at(1_000))
    const { rerender } = render(tree('old song'))
    rerender(tree('new song'))
    await flush()
    answerOld(at(199_000))
    await flush()
    expect(screen.getByText('at 1000')).toBeInTheDocument()
  })

  it('clears the position when asking fails, and recovers', async () => {
    window.electronAPI.getPlayback = vi.fn().mockResolvedValueOnce(at(1_000)).mockRejectedValueOnce(new Error('gone')).mockResolvedValue(at(3_000))
    render(tree('a'))
    await flush()
    await flush(PLAYBACK_POLL_MS)
    expect(screen.getByText('nothing')).toBeInTheDocument()
    await flush(PLAYBACK_POLL_MS)
    expect(screen.getByText('at 3000')).toBeInTheDocument()
  })
})

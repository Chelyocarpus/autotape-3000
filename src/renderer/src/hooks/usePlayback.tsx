import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import type { Playback } from '../types'

const PlaybackContext = createContext<Playback | null>(null)
const SongRecordedContext = createContext(false)

/** Where the song is and how much of it is recorded. Null when no player has said anything. */
export function usePlayback(): Playback | null {
  return useContext(PlaybackContext)
}

/** Whether a song is being recorded right now. Apart from usePlayback(), so the seconds passing don't re-render who asks. */
export function useSongRecorded(): boolean {
  return useContext(SongRecordedContext)
}

/**
 * Whether the player says where it is in the song. One that doesn't still gets a position (counted
 * from its last message, so it starts over with each one), but never a song length.
 */
export function hasSongTime(playback: Playback | null): playback is Playback & { positionMs: number } {
  return playback !== null && playback.positionMs !== null && playback.durationMs > 0
}

export const PLAYBACK_POLL_MS = 1000

function samePlayback(a: Playback | null, b: Playback | null): boolean {
  if (!a || !b) return a === b
  return (
    a.positionMs === b.positionMs &&
    a.durationMs === b.durationMs &&
    a.recording?.entryId === b.recording?.entryId &&
    a.recording?.recordedMs === b.recording?.recordedMs &&
    a.recording?.startedLateMs === b.recording?.startedLateMs
  )
}

/**
 * Asks the main process once a second where the song is, for everything below it that shows it.
 * A provider rather than state in App, so the seconds passing re-render only the parts that show
 * them and not the whole window. `refreshKey` changes when the song or the recorder changes, which
 * asks at once instead of up to a second later.
 *
 * Robustness / pitfalls guarded against:
 * - Work nobody sees: a hidden or minimized window doesn't ask; it asks as soon as it shows again.
 * - A slow answer: the next question waits for it, so answers can't pile up or arrive out of order.
 * - An answer for the song before, or after the window closed: dropped once `refreshKey` changes.
 * - A failed question: the position is cleared rather than left frozen, and asked for again.
 * - A paused song: an answer equal to the last one changes nothing, so nothing re-renders.
 */
export function PlaybackProvider({ refreshKey, children }: { refreshKey: string; children: ReactNode }) {
  const [playback, setPlayback] = useState<Playback | null>(null)

  useEffect(() => {
    let current = true
    let asking = false
    const show = (next: Playback | null): void => {
      if (current) setPlayback((prev) => (samePlayback(prev, next) ? prev : next))
    }
    const ask = async (): Promise<void> => {
      if (asking || document.hidden) return
      asking = true
      try {
        show(await window.electronAPI.getPlayback())
      } catch {
        show(null)
      } finally {
        asking = false
      }
    }
    void ask()
    const id = setInterval(() => void ask(), PLAYBACK_POLL_MS)
    const onVisible = (): void => void ask()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      current = false
      clearInterval(id)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [refreshKey])

  return (
    <SongRecordedContext.Provider value={Boolean(playback?.recording)}>
      <PlaybackContext.Provider value={playback}>{children}</PlaybackContext.Provider>
    </SongRecordedContext.Provider>
  )
}

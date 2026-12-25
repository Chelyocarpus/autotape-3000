import { hasSongTime, usePlayback } from '../hooks/usePlayback'
import { formatTime } from '../lib/formatTime'

/**
 * Where the song is: the time, a bar and the length. The bar is red while this song is being
 * recorded. Nothing for a player that doesn't say; the record button then shows how much is recorded.
 */
export function SongTimeline() {
  const playback = usePlayback()
  if (!hasSongTime(playback)) return null

  const { positionMs, durationMs, recording } = playback
  const now = formatTime(positionMs / 1000)
  const times = 'text-[11px] tabular-nums text-zinc-500'
  const length = formatTime(durationMs / 1000)
  const percent = Math.min(100, Math.max(0, (positionMs / durationMs) * 100))
  return (
    <div className="flex w-full items-center gap-2">
      <span className={times}>{now}</span>
      <div
        role="progressbar"
        aria-label="Song position"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(percent)}
        aria-valuetext={`${now} of ${length}`}
        className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-zinc-800 forced-colors:border"
      >
        <div
          className="h-full rounded-full forced-colors:bg-[Highlight]"
          style={{ width: `${percent}%`, backgroundColor: recording ? 'var(--rec-500)' : 'var(--field-edge)' }}
        />
      </div>
      <span className={times}>{length}</span>
    </div>
  )
}

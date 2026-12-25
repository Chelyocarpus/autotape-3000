import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type WheelEvent } from 'react'
import { usePlayback } from '../hooks/usePlayback'
import { cn } from '../lib/utils'
import { orderByStart } from '../lib/entryOrder'
import { endedBlock, liveBlock, savedBlock, savingBlock, type StripBlock, type StripPart } from '../lib/sessionStrip'
import type { GsmtcTrack, Playback, RecordingEntry, SavingTrack } from '../types'

const PART_LOOK: Record<StripPart['kind'], string> = {
  recorded: 'bg-[var(--tape-500)] forced-colors:bg-[CanvasText]',
  missing: 'min-w-[3px] border border-dashed border-[var(--warn-500)]',
  live: 'min-w-[2px] bg-[var(--rec-500)] forced-colors:bg-[Highlight]',
  ahead: 'bg-zinc-800 forced-colors:border'
}

const Block = memo(function Block({ block, live = false }: { block: StripBlock; live?: boolean }) {
  return (
    <li className="shrink-0" style={{ width: block.width }} title={block.label}>
      <span className="sr-only">{block.label}</span>
      <div aria-hidden="true" className="flex h-5 gap-0.5 overflow-hidden rounded-[3px]">
        {block.parts.map((part, i) => (
          <div
            key={i}
            data-part={part.kind}
            className={cn('min-w-0 rounded-[2px]', PART_LOOK[part.kind])}
            style={{ flex: `${part.sec} 1 0` }}
          />
        ))}
      </div>
      <p aria-hidden="true" className={cn('mt-1 truncate text-[11px] leading-tight', live ? 'text-zinc-100' : 'text-zinc-500')}>
        {block.title}
      </p>
    </li>
  )
})

/** The songs that no longer change, apart from the second-by-second one so they aren't redrawn with it. */
const SavedBlocks = memo(function SavedBlocks({ entries }: { entries: RecordingEntry[] }) {
  const blocks = useMemo(() => orderByStart(entries).filter((e) => e.status === 'ok').map(savedBlock), [entries])
  return blocks.map((b) => <Block key={b.id} block={b} />)
})

/** The strip has no scrollbar to grab most of the time, so an ordinary mouse wheel moves it sideways. */
function scrollSideways(e: WheelEvent<HTMLElement>): void {
  if (e.deltaX === 0) e.currentTarget.scrollLeft += e.deltaY
}

/** How long a song that ended keeps its place when nothing more is heard about it. */
export const ENDED_MAX_MS = 10_000
/** Pieces shorter than this are dropped by the recorder without a word, so there is nothing to wait for. */
const ENDED_MIN_MS = 1_000

/** One recording as the strip last heard of it. */
interface HeardRecording {
  block: StripBlock
  /** Tells one recording from another: its reading, its save and its entry all carry the same one. */
  entryId: string
  recordedMs: number
}

/**
 * The songs whose recording has ended but that are not saved yet. The recorder first finishes the
 * file and only then says that it is saving; without this a song would be gone from the strip in
 * between. More than one can wait when songs are skipped quickly.
 *
 * Robustness / pitfalls guarded against:
 * - The same song shown twice, or another song's save or entry taken for it: they are matched by
 *   the id of the recording, never by title or by what arrived last.
 * - A song that never gets an entry: it goes after ENDED_MAX_MS, unless it is being saved.
 * - A song that did not end (one reading failed): a reading about the same recording takes it back.
 */
function useEndedRecordings(live: StripBlock | null, playback: Playback | null, saving: SavingTrack[]): HeardRecording[] {
  const last = useRef<HeardRecording | null>(null)
  const [ended, setEnded] = useState<HeardRecording[]>([])

  // Before the screen is painted, so the block never blinks. Only a new reading can end a song.
  useLayoutEffect(() => {
    const prev = last.current
    const now = playback?.recording ?? null
    const justEnded = prev && prev.recordedMs >= ENDED_MIN_MS && prev.entryId !== now?.entryId ? prev : null
    setEnded((list) => {
      const kept = list.filter((r) => r.entryId !== now?.entryId && r.entryId !== justEnded?.entryId)
      if (justEnded) return [...kept, { ...justEnded, block: endedBlock(justEnded.block) }]
      return kept.length === list.length ? list : kept
    })
    last.current = live && now ? { block: live, entryId: now.entryId, recordedMs: now.recordedMs } : null
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playback])

  useEffect(() => {
    const isSaving = (r: HeardRecording): boolean => saving.some((t) => t.entryId === r.entryId)
    if (ended.every(isSaving)) return
    const id = setTimeout(() => setEnded((list) => list.filter(isSaving)), ENDED_MAX_MS)
    return () => clearTimeout(id)
  }, [ended, saving])

  return ended
}

/** What has ended and is not saved yet, in the order it was recorded: one block per recording. */
function waitingBlocks(ended: HeardRecording[], saving: SavingTrack[], entries: RecordingEntry[]): StripBlock[] {
  const blocks = new Map(saving.map((t) => [t.entryId, savingBlock(t)]))
  for (const r of ended) {
    // The block it had while it was recorded wins over the one of its save, so its size doesn't jump.
    if (blocks.has(r.entryId) || !entries.some((e) => e.id === r.entryId)) blocks.set(r.entryId, r.block)
  }
  // Ids are numbers that go up with every recording that begins.
  return [...blocks].sort(([a], [b]) => Number(a) - Number(b)).map(([id, block]) => ({ ...block, id }))
}

/**
 * The session as one tape: a block per saved song, oldest on the left, and the song being recorded
 * on the right. Songs that were skipped or failed have no file, so they are only in the list above.
 */
export function SessionStrip({
  entries,
  finalizingTracks,
  track
}: {
  entries: RecordingEntry[]
  finalizingTracks: SavingTrack[]
  track: GsmtcTrack
}) {
  const playback = usePlayback()
  const live = playback ? liveBlock(track.title, playback) : null
  const ended = useEndedRecordings(live, playback, finalizingTracks)
  const saving = waitingBlocks(ended, finalizingTracks, entries)
  if (!live && saving.length === 0 && !entries.some((e) => e.status === 'ok')) return null

  return (
    // row-reverse starts the scroll position at the right edge and keeps it there as the strip
    // grows, so the newest song stays in view without any scrolling code. The list inside is in
    // reading order.
    <section
      aria-label="Songs of this session"
      tabIndex={0}
      onWheel={scrollSideways}
      className="flex shrink-0 flex-row-reverse overflow-x-auto border-t border-zinc-700/30 px-5 pb-2 pt-3 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-amber-400"
    >
      <ol className="flex flex-[1_0_auto] gap-2">
        <SavedBlocks entries={entries} />
        {saving.map((b) => <Block key={b.id} block={b} />)}
        {live && <Block block={live} live />}
      </ol>
    </section>
  )
}

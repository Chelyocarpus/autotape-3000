import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  XCircle,
  SkipForward,
  Folder,
  Music2,
  Scissors,
  Loader2,
  Search,
  Clock,
  Hourglass,
  FastForward,
  OctagonX,
  CircleCheck,
  CircleHelp,
  Files,
  TriangleAlert,
  type LucideIcon
} from 'lucide-react'
import { ScrollArea } from './ui/scroll-area'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './ui/tooltip'
import { cn } from '@/lib/utils'
import { orderByStart } from '@/lib/entryOrder'
import { searchEntries } from '@/lib/entrySearch'
import { formatTime } from '@/lib/formatTime'
import { usePlayback } from '../hooks/usePlayback'
import { describeFile } from '@/lib/entryDetails'
import { completenessOf, formatMissing, hasKnownLength } from '../../../shared/completeness'
import type { GsmtcTrack, RecordingEntry, SavingTrack } from '../types'

export type ThumbSize = 'small' | 'medium' | 'big'
export const THUMB_SIZE_KEY = 'autotape-thumb-size'

/** Unknown/missing stored values fall back to big, the default. */
export function parseThumbSize(value: string | null): ThumbSize {
  return value === 'small' || value === 'medium' ? value : 'big'
}

// Per-size look of the album-art thumbnail: the frame, the fallback/spinner icon, and
// the row height estimate for the virtualizer (thumb + row padding + hairline; the real
// height is measured, this only keeps scrollbar length and first paint close).
const THUMB_SIZES: Record<ThumbSize, { box: string; icon: string; rowHeight: number }> = {
  small: { box: 'w-6 h-6 rounded-sm', icon: 'w-3 h-3', rowHeight: 37 },
  medium: { box: 'w-8 h-8 rounded', icon: 'w-4 h-4', rowHeight: 45 },
  big: { box: 'w-10 h-10 rounded-md', icon: 'w-5 h-5', rowHeight: 53 }
}

const NOTHING_SAVING: SavingTrack[] = []

interface RecordingLogProps {
  /** Album-art thumbnail size. Defaults to big. */
  thumbSize?: ThumbSize
  entries: RecordingEntry[]
  onTrimEntry: (entry: RecordingEntry) => void
  /** Just-stopped recordings being encoded/written, oldest first — each shown as a pending row. */
  finalizingTracks?: SavingTrack[]
  /** What the user is searching for; the field itself is RecordingSearch, next to the tabs. */
  query?: string
  onClearSearch?: () => void
}

// Compact capture-provenance stamp: just a time for today's recordings, otherwise a short
// date — full precision is still available via the element's title tooltip.
function formatRecordedAt(ms: number): string {
  const d = new Date(ms)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  }
  const sameYear = d.getFullYear() === now.getFullYear()
  return d.toLocaleDateString(
    undefined,
    sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' }
  )
}

/**
 * "Skipped" / "Error" label whose reason is reachable without a mouse. The reason used to live
 * only in a hover tooltip on a non-focusable span, so keyboard users never saw it and screen
 * readers got a bare "Skipped". Now the label takes focus (which opens the tooltip) and the
 * reason is also in the text itself, visually hidden, for screen-reader browsing.
 */
function StatusLabel({ tone, label, reason }: { tone: 'skipped' | 'error'; label: string; reason: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          tabIndex={0}
          className={cn(
            'text-[0.65625rem] font-semibold uppercase tracking-widest truncate max-w-full mr-[-0.1em] cursor-default rounded-sm',
            'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400',
            tone === 'error' ? 'text-[var(--rec-500)]' : 'text-zinc-500'
          )}
        >
          {label}
          {reason && <span className="sr-only">: {reason}</span>}
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" className="select-text">{reason || label}</TooltipContent>
    </Tooltip>
  )
}

/** What went differently when this song was saved, or null when nothing did. */
function savingNote(entry: RecordingEntry): { icon: LucideIcon; testId: string; label: string; text: string } | null {
  if (entry.savedUncut) {
    const kept = entry.oldFileKept ? '. The old file is still there' : ''
    return { icon: TriangleAlert, testId: 'saved-uncut', label: 'Not cut', text: `Saved without cutting: the file can also have sound from before this song${kept}` }
  }
  // A number although the settings say to replace the old file.
  if (entry.oldFileKept) {
    return { icon: Files, testId: 'old-file-kept', label: 'Copy', text: "Saved as a copy: the old file couldn't be replaced. Another program may have it open" }
  }
  return null
}

/** What a screen reader hears when a recording lands in the list. */
function describeArrival(entry: RecordingEntry, trackNumber: number): string {
  const name = entry.artist ? `${entry.title || 'Unknown'} by ${entry.artist}` : entry.title || 'Unknown'
  if (entry.status === 'ok') {
    const c = completenessOf(entry)
    const note = savingNote(entry)
    const notes = [
      c.startedLateSec ? `. Started late: the first ${formatMissing(c.startedLateSec)} is missing` : '',
      c.skippedEarlySec ? `. Skipped early: the last ${formatMissing(c.skippedEarlySec)} is missing` : '',
      c.cutOffSec ? `. Cut off: the last ${formatMissing(c.cutOffSec)} is missing` : '',
      c.state === 'complete' ? '. Whole song recorded' : '',
      hasKnownLength(entry) ? '' : ". Not checked: the player didn't say how long the song is"
    ].join('')
    return `Track ${trackNumber} saved: ${name}${notes}${note ? `. ${note.text}` : ''}`
  }
  if (entry.status === 'skipped') return `Track ${trackNumber} skipped: ${name}${entry.error ? `. ${entry.error}` : ''}`
  return `Track ${trackNumber} failed: ${name}${entry.error ? `. ${entry.error}` : ''}`
}

/**
 * One small icon that says something about a recording, mostly whether it holds the whole song. It has the same
 * focus-and-tooltip behaviour as the Skipped/Error labels, plus the text for screen readers.
 */
function CompletenessMark({
  icon: Icon,
  tone,
  text,
  testId
}: {
  icon: LucideIcon
  tone: string
  text: string
  testId: string
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          tabIndex={0}
          data-testid={testId}
          className={cn(
            'inline-flex shrink-0 cursor-default rounded-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400',
            tone
          )}
        >
          <Icon className="w-3.5 h-3.5" aria-hidden="true" />
          <span className="sr-only">{text}</span>
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" className="select-text">{text}</TooltipContent>
    </Tooltip>
  )
}

/** The marks for one saved row: what is missing from the song, or that nothing is. */
function CompletenessMarks({ entry }: { entry: RecordingEntry }) {
  const c = completenessOf(entry)
  if (c.state === 'none') return null
  if (c.state === 'complete') {
    return (
      <CompletenessMark icon={CircleCheck} tone="text-[color:var(--ok-500)]" testId="complete" text="Complete: the whole song was recorded" />
    )
  }
  const notChecked = (
    <CompletenessMark
      icon={CircleHelp}
      tone="text-zinc-600"
      testId="not-checked"
      text="Not checked: the player didn't say how long this song is"
    />
  )
  if (c.state === 'not-checked') return notChecked
  return (
    <>
      {c.startedLateSec ? (
        <CompletenessMark
          icon={Hourglass}
          tone="text-[color:var(--warn-500)]"
          testId="started-late"
          text={`Started late: the first ${formatMissing(c.startedLateSec)} of this song is missing`}
        />
      ) : null}
      {c.skippedEarlySec ? (
        <CompletenessMark
          icon={FastForward}
          tone="text-[color:var(--warn-500)]"
          testId="skipped-early"
          text={`Skipped early: the player moved on and the last ${formatMissing(c.skippedEarlySec)} of this song is missing`}
        />
      ) : null}
      {c.cutOffSec ? (
        <CompletenessMark
          icon={OctagonX}
          tone="text-[color:var(--warn-500)]"
          testId="cut-off"
          text={`Cut off: recording stopped and the last ${formatMissing(c.cutOffSec)} of this song is missing`}
        />
      ) : null}
      {/* A missing start is known without the length, but the end is not: say so next to it. */}
      {hasKnownLength(entry) ? null : notChecked}
    </>
  )
}

function StatusIcon({ status }: { status: RecordingEntry['status'] }) {
  if (status === 'error') return <XCircle className="w-3.5 h-3.5 text-[var(--rec-500)] shrink-0" />
  if (status === 'skipped') return <SkipForward className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
  return null
}

// Back-of-a-CD-case tracklist: "01  Title — Artist ········ 3:45". One hairline-ruled
// line per track, no card chrome, so the list reads as printed liner-note type.
const TRACK_ROW_BASE =
  'relative flex items-center gap-2 px-3 py-1.5 border-b border-zinc-700/30 overflow-hidden'

function formatTrackNumber(n: number): string {
  return String(n).padStart(2, '0')
}

function TrackNumber({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <span
      className={cn(
        'w-7 shrink-0 text-right font-mono tabular-nums text-[11px] text-zinc-500 transition-colors',
        className
      )}
    >
      {children}
    </span>
  )
}

function TrackTitle({ title, artist }: { title: string; artist: string }) {
  return (
    <p className="min-w-0 truncate leading-snug">
      <span className="text-[0.875rem] font-semibold text-zinc-200">{title}</span>
      {artist && (
        <>
          <span className="text-[11px] text-zinc-500" aria-hidden="true"> — </span>
          <span className="text-[11px] text-zinc-500">{artist}</span>
        </>
      )}
    </p>
  )
}

/** How long the pointer must stay on a track's thumbnail or name before its details card opens. */
export const DETAILS_HOVER_DELAY_MS = 1000

function DetailRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-[0.65625rem] font-semibold uppercase tracking-widest opacity-60 pt-px">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  )
}

/** The completeness lines of the details card: what is missing from the song, or that nothing is. */
function CompletenessRows({ entry }: { entry: RecordingEntry }) {
  const c = completenessOf(entry)
  return (
    <>
      {c.state === 'complete' && <DetailRow label="Complete">The whole song was recorded</DetailRow>}
      {c.state === 'not-checked' && (
        <DetailRow label="Not checked">The player didn't say how long the song is</DetailRow>
      )}
      {c.startedLateSec ? (
        <DetailRow label="Started late">The first {formatMissing(c.startedLateSec)} of the song is missing</DetailRow>
      ) : null}
      {c.skippedEarlySec ? (
        <DetailRow label="Skipped early">
          The player moved on; the last {formatMissing(c.skippedEarlySec)} of the song is missing
        </DetailRow>
      ) : null}
      {c.cutOffSec ? (
        <DetailRow label="Cut off">Recording stopped; the last {formatMissing(c.cutOffSec)} of the song is missing</DetailRow>
      ) : null}
      {c.state === 'partial' && !hasKnownLength(entry) && (
        <DetailRow label="End not checked">The player didn't say how long the song is</DetailRow>
      )}
    </>
  )
}

/**
 * The fuller picture of one track, shown after the pointer has been on its thumbnail or name for the delay:
 * the untruncated title, artist and album, plus what only the file knows (format, name,
 * folder) and, for a skipped or failed song, why. Reuses the app's tooltip chip so it sits in
 * the same layer as the other hovers.
 */
function TrackDetailsCard({ entry }: { entry: RecordingEntry }) {
  const file = describeFile(entry.filePath)
  const kept = entry.keptFile ? describeFile(entry.keptFile) : null
  const album = entry.album?.trim()
  const note = savingNote(entry)
  return (
    <TooltipContent
      side="top"
      align="start"
      className="max-w-80 select-text space-y-2 py-2 font-normal leading-snug"
    >
      <div className="space-y-0.5">
        <p className="text-[0.8125rem] font-semibold break-words">{entry.title || 'Unknown'}</p>
        {entry.artist && <p className="opacity-80 break-words">{entry.artist}</p>}
        {album && <p className="opacity-60 break-words">{album}</p>}
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-t border-[var(--tooltip-border)] pt-2 text-[11px]">
        {entry.status === 'ok' && entry.durationSec > 0 && (
          <DetailRow label="Length">{formatTime(entry.durationSec)}</DetailRow>
        )}
        {file?.format && <DetailRow label="Format">{file.format}</DetailRow>}
        <CompletenessRows entry={entry} />
        {note && <DetailRow label={note.label}>{note.text}</DetailRow>}
        {entry.startedAt > 0 && (
          <DetailRow label="Recorded">{new Date(entry.startedAt).toLocaleString()}</DetailRow>
        )}
        {file && <DetailRow label="File">{file.fileName}</DetailRow>}
        {file?.folder && <DetailRow label="Folder">{file.folder}</DetailRow>}
        {kept && <DetailRow label="Kept file">{kept.fileName}</DetailRow>}
        {kept?.folder && <DetailRow label="Kept in">{kept.folder}</DetailRow>}
        {entry.status !== 'ok' && (
          <DetailRow label={entry.status === 'error' ? 'Error' : 'Skipped'}>
            {entry.error || 'No reason given'}
          </DetailRow>
        )}
      </dl>
    </TooltipContent>
  )
}

/**
 * Thumbnail + name of a track, wrapped so pointing at them opens the details card after the delay.
 *
 * Robustness / pitfalls guarded against (read-only UI, no external state is mutated):
 * - A sweep down the list firing a card per row: the trigger gets its own provider with
 *   skipDelayDuration 0, so Radix's "a tooltip just closed, open the next instantly" shortcut
 *   never applies and every card waits the full delay.
 * - The card fighting the row's other tooltips (clock, Trim, Open): only the thumbnail and name
 *   are the trigger, not the whole row, so those controls keep their own tooltips.
 * - Stale card on a row that scrolls away or re-sorts: Radix closes on scroll and unmounts with
 *   the row; the card reads the live `entry`, never a copy.
 * - No mouse: the trigger takes keyboard focus, and Radix opens the card on focus at once (the
 *   delay is for a pointer passing over, not for someone who tabbed here on purpose).
 */
function TrackIdentity({ entry, children }: { entry: RecordingEntry; children: React.ReactNode }) {
  return (
    <TooltipProvider delayDuration={DETAILS_HOVER_DELAY_MS} skipDelayDuration={0}>
      <Tooltip>
        <TooltipTrigger asChild>
          <div
            tabIndex={0}
            className={cn(
              'flex items-center gap-2 min-w-0 cursor-default rounded-sm',
              'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400'
            )}
          >
            {children}
          </div>
        </TooltipTrigger>
        <TrackDetailsCard entry={entry} />
      </Tooltip>
    </TooltipProvider>
  )
}

/** The dotted run between a track's name and its time, like a printed tracklist. */
function Leader() {
  return (
    <span
      aria-hidden="true"
      className="flex-1 min-w-3 h-0 translate-y-[3px] border-b border-dotted border-zinc-600/60"
    />
  )
}

// Big (40px) by default; small (24px) and medium (32px) are available in Settings for
// a denser, more text-first tracklist.
function RecordingThumb({ entry, iconClass }: { entry: { albumArtFile?: string }; iconClass: string }) {
  const [imageError, setImageError] = useState(false)

  useEffect(() => {
    setImageError(false)
  }, [entry.albumArtFile])

  const src = useMemo(() => {
    if (!entry.albumArtFile) return ''
    return `autotape-art://image?path=${encodeURIComponent(entry.albumArtFile)}`
  }, [entry.albumArtFile])

  if (!src || imageError) {
    return <Music2 className={cn(iconClass, 'text-zinc-500')} />
  }

  return (
    <img
      src={src}
      alt="Album art"
      className="w-full h-full object-cover"
      loading="lazy"
      onError={() => setImageError(true)}
    />
  )
}

function FinalizingRow({ track, thumbSize }: { track: GsmtcTrack; thumbSize: ThumbSize }) {
  const thumb = THUMB_SIZES[thumbSize]
  return (
    <div data-track-row className={cn(TRACK_ROW_BASE, 'bg-zinc-800/30 border-b-amber-500/25')}>
      <div className="absolute left-0 inset-y-1 w-0.5 rounded-full bg-amber-500/50" />
      <TrackNumber>··</TrackNumber>
      <div className={cn(thumb.box, 'overflow-hidden bg-zinc-800/80 shrink-0 flex items-center justify-center ring-1 ring-zinc-700/40')}>
        <Loader2 className={cn(thumb.icon, 'text-amber-400 animate-spin')} />
      </div>
      <TrackTitle title={track.title || 'Unknown'} artist={track.artist} />
      <Leader />
      <span className="text-[11px] text-zinc-500 tracking-wide shrink-0">Saving…</span>
    </div>
  )
}

/**
 * The song being recorded right now, above the saved ones. It shows only while the recorder really
 * has this song: not during a prompt or a wait, nor for a duplicate that is being skipped.
 */
export function CurrentRow({ track, elapsed, thumbSize }: { track: GsmtcTrack; elapsed: number; thumbSize: ThumbSize }) {
  const recording = usePlayback()?.recording
  if (!recording) return null
  const thumb = THUMB_SIZES[thumbSize]
  return (
    <div className="shrink-0 px-2 pb-1">
      <div data-current-row className="flex items-center gap-2 rounded-md bg-zinc-800 px-3 py-1.5">
        <TrackNumber>
          <span aria-hidden="true" className="inline-block h-2 w-2 rounded-full bg-[var(--rec-500)]" />
        </TrackNumber>
        <div className={cn(thumb.box, 'overflow-hidden bg-zinc-900 shrink-0 flex items-center justify-center ring-1 ring-zinc-700/40')}>
          <RecordingThumb entry={track} iconClass={thumb.icon} />
        </div>
        {/* The title follows the song change a moment later with some players. */}
        <TrackTitle title={track.title || 'New song'} artist={track.artist} />
        <span className="flex-1" />
        <span className="shrink-0 text-[11px] font-semibold text-[var(--rec-500)]">Recording now</span>
        <span className="w-14 shrink-0 text-right font-mono text-[11px] tabular-nums text-zinc-200">{formatTime(elapsed)}</span>
      </div>
    </div>
  )
}

function EmptyState() {
  // "Press the record button" is wrong while the first song is being recorded; its row is above.
  if (usePlayback()?.recording) return null
  return (
    <div className="flex flex-col items-center justify-center h-full gap-3 pb-6">
      <div className="w-14 h-14 rounded-xl bg-zinc-800/60 flex items-center justify-center ring-1 ring-zinc-700/30">
        <svg
          viewBox="0 0 256 256"
          className="w-7 h-7 text-zinc-500"
          fill="currentColor"
          aria-hidden="true"
        >
          <path d="M224,44H32A20,20,0,0,0,12,64V192a20,20,0,0,0,20,20H224a20,20,0,0,0,20-20V64A20,20,0,0,0,224,44Zm-4,144H183l-12.6-16.8A8,8,0,0,0,164,168H92a8,8,0,0,0-6.4,3.2L73,188H36V68H220ZM82,152h92a34,34,0,0,0,0-68H82a34,34,0,0,0,0,68Zm0-44a10,10,0,1,1-10,10A10,10,0,0,1,82,108Zm102,10a10,10,0,1,1-10-10A10,10,0,0,1,184,118Zm-42.5,10h-27a34.08,34.08,0,0,0,0-20h27a34.08,34.08,0,0,0,0,20Z"/>
        </svg>
      </div>
      <div className="flex flex-col items-center gap-1 text-center">
        <p className="text-[0.65625rem] font-semibold text-zinc-400 uppercase tracking-widest">No recordings yet</p>
        <p className="text-[11px] text-zinc-500 max-w-40 leading-relaxed">Press the record button, then play music. Autotape saves each song as its own file.</p>
      </div>
    </div>
  )
}

function RecordingRow({
  entry,
  trackNumber,
  thumbSize,
  onTrimEntry,
  isNew,
  filterMatchDelayMs
}: {
  entry: RecordingEntry
  /** 1-based position in recording order (oldest = 01). */
  trackNumber: number
  thumbSize: ThumbSize
  onTrimEntry: (entry: RecordingEntry) => void
  isNew: boolean
  /** Set only for a row that just started matching a search as the user typed —
   *  undefined means it was already visible and shouldn't re-animate. Takes a
   *  back seat to `isNew`: a row can't be both a fresh capture and a filter
   *  match in the same render, and the capture glow is the rarer, more
   *  meaningful signal. */
  filterMatchDelayMs?: number
}) {
  const note = savingNote(entry)
  /** The song, or the recording that was kept because it could not be saved. */
  const onDisk = entry.filePath || entry.keptFile
  return (
    <div
      data-track-row
      className={cn(
        TRACK_ROW_BASE,
        'hover:bg-zinc-800/45 hover:border-b-amber-500/30 transition-colors group',
        isNew && 'motion-safe:animate-[entry-in_550ms_cubic-bezier(0.16,1,0.3,1)] motion-reduce:animate-[entry-in-reduced_400ms_ease-out]',
        !isNew && filterMatchDelayMs !== undefined &&
          'motion-safe:animate-[filter-match-in_260ms_cubic-bezier(0.16,1,0.3,1)_backwards] motion-reduce:animate-[filter-match-in-reduced_200ms_ease-out_backwards]'
      )}
      style={
        !isNew && filterMatchDelayMs !== undefined
          ? { animationDelay: `${filterMatchDelayMs}ms` }
          : undefined
      }
    >
      {/* Left accent bar */}
      <div className="absolute left-0 inset-y-1 w-0.5 rounded-full bg-transparent group-hover:bg-amber-500/50 transition-colors" />

      <TrackNumber className="group-hover:text-amber-400">{formatTrackNumber(trackNumber)}</TrackNumber>
      <TrackIdentity entry={entry}>
        <div className={cn(THUMB_SIZES[thumbSize].box, 'overflow-hidden bg-zinc-800/80 shrink-0 flex items-center justify-center ring-1 ring-zinc-700/40 group-hover:ring-amber-500/40 transition-all')}>
          <RecordingThumb entry={entry} iconClass={THUMB_SIZES[thumbSize].icon} />
        </div>
        <TrackTitle title={entry.title || 'Unknown'} artist={entry.artist} />
      </TrackIdentity>
      <Leader />

      {/* Two groups, not one flat row: what happened (metadata) vs. what you can
          do about it (actions). 12px between the groups, 8px within each —
          the gap itself signals the split, without adding a divider this small. */}
      {/* Fixed-width, right-aligned columns (recorded-at | status/duration | actions)
          so every row's time, duration and buttons line up regardless of which
          pieces a row has — a skipped row or one without a file keeps its slots. */}
      <div className="flex items-center gap-3 shrink-0">
        <div className="flex items-center gap-2">
          <div className="w-19 flex justify-end">
            {entry.startedAt > 0 && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex items-center gap-1 text-[11px] text-zinc-500 whitespace-nowrap cursor-default">
                    <Clock className="w-3 h-3 shrink-0" />
                    {formatRecordedAt(entry.startedAt)}
                  </span>
                </TooltipTrigger>
                <TooltipContent side="top" className="select-text">
                  {new Date(entry.startedAt).toLocaleString()}
                </TooltipContent>
              </Tooltip>
            )}
          </div>
          {/* Wide enough for icon + label ("SKIPPED"), right-aligned so its text ends
              on the same edge as a plain duration on the other rows. */}
          <div className="w-24 flex items-center justify-end gap-1.5">
          <StatusIcon status={entry.status} />
          <CompletenessMarks entry={entry} />
          {note && <CompletenessMark icon={note.icon} tone="text-[color:var(--warn-500)]" testId={note.testId} text={note.text} />}
          {entry.status === 'ok' && entry.durationSec > 0 && (
            <span className="text-[11px] text-zinc-400 font-mono tabular-nums">
              {formatTime(entry.durationSec)}
            </span>
          )}
          {entry.status === 'skipped' && (
            <StatusLabel tone="skipped" label="Skipped" reason={entry.error ?? ''} />
          )}
          {entry.status === 'error' && (
            <StatusLabel tone="error" label="Error" reason={entry.error ?? ''} />
          )}
          </div>
        </div>

        <div className="w-14 flex items-center justify-end gap-2">
        {entry.filePath && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                className="p-1 rounded opacity-70 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400 transition-[opacity,background-color,color] text-zinc-400 hover:text-amber-400 hover:bg-zinc-700/50"
                onClick={() => onTrimEntry(entry)}
                aria-label="Trim recording"
              >
                <Scissors className="w-3.5 h-3.5" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top">Trim recording</TooltipContent>
          </Tooltip>
        )}
        {onDisk && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                className="p-1 rounded opacity-70 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400 transition-[opacity,background-color,color] text-zinc-400 hover:text-zinc-300 hover:bg-zinc-700/50"
                onClick={() => window.electronAPI.openPath(onDisk)}
                aria-label={entry.filePath ? 'Open file location' : 'Open location of the kept recording'}
              >
                <Folder className="w-3.5 h-3.5" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top">{entry.filePath ? 'Open file location' : 'Open location of the kept recording'}</TooltipContent>
          </Tooltip>
        )}
        </div>
      </div>
    </div>
  )
}

function NoMatchesState({ query, onClear }: { query: string; onClear: () => void }) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 py-10">
      <div className="w-14 h-14 rounded-xl bg-zinc-800/60 flex items-center justify-center ring-1 ring-zinc-700/30">
        <Search className="w-6 h-6 text-zinc-500" />
      </div>
      <div className="flex flex-col items-center gap-1 text-center px-6">
        <p className="text-[0.65625rem] font-semibold text-zinc-400 uppercase tracking-widest">No matches</p>
        <p className="text-[11px] text-zinc-500 max-w-52 leading-relaxed truncate">
          Nothing found for &ldquo;{query}&rdquo;
        </p>
      </div>
      <button
        onClick={onClear}
        className="text-[0.65625rem] font-semibold text-amber-400 hover:text-amber-300 transition-colors uppercase tracking-widest"
      >
        Clear search
      </button>
    </div>
  )
}

// memo: App re-renders every second while recording (the elapsed timer lives there). None of this
// list's props change on those ticks, so skip re-rendering it — with 500 rows that was the bulk of
// the per-second JavaScript (measured 6.5 ms/s vs 1.8 ms/s without a list).
export const RecordingLog = memo(function RecordingLog({ entries, onTrimEntry, finalizingTracks = NOTHING_SAVING, thumbSize = 'big', query = '', onClearSearch }: RecordingLogProps) {
  const viewportRef = useRef<HTMLDivElement>(null)

  // `entries` is in the order the finished events arrived, which is not the order the songs
  // started (an MP3 can still be encoding when a later song is reported as skipped). Sort by
  // song start before numbering, filtering and displaying.
  const byStart = useMemo(() => orderByStart(entries), [entries])

  // Track numbers follow song-start order (oldest = 01) even though the list shows newest
  // first, so a number identifies its track through searches. A song that finishes late and
  // started earlier than songs already listed takes its place and shifts the later numbers up.
  const trackNumbers = useMemo(() => new Map(byStart.map((e, i) => [e.id, i + 1])), [byStart])

  // The one focal moment this list earns: a track that just landed (the array's last id, since
  // `entries` keeps arrival order) gets a brief glow-and-settle
  // instead of appearing exactly like every other row. Tracked by id and
  // cleared after the animation window so it never replays on re-renders
  // (search, virtualizer re-measure, etc.) or on the initial data load.
  const lastEntryIdRef = useRef<string | null>(entries.at(-1)?.id ?? null)
  const [justAddedId, setJustAddedId] = useState<string | null>(null)
  // Screen-reader announcement for the same arrival. The region itself is always mounted (see the
  // return below) — a live region that appears together with its first message is often not read.
  const [announcement, setAnnouncement] = useState('')

  useEffect(() => {
    const last = entries.at(-1)
    const lastId = last?.id ?? null
    const isNewArrival = lastId !== null && lastId !== lastEntryIdRef.current
    lastEntryIdRef.current = lastId
    if (!isNewArrival || !last) return

    // Announce the number the row shows (its place in song-start order), not the arrival count.
    setAnnouncement(describeArrival(last, trackNumbers.get(last.id) ?? entries.length))
    setJustAddedId(lastId)
    const t = setTimeout(() => setJustAddedId(null), 600)
    return () => clearTimeout(t)
  }, [entries, trackNumbers])

  // "Physical List" reflow: when a search changes which rows are visible,
  // the virtualizer's remaining rows slide to their new position instead of
  // snapping there, and rows that just started matching fade up staggered
  // by their position in the new list. Scoped to genuine query changes only
  // (REPOSITION_WINDOW_MS below) — a new recording arriving with no active
  // search shouldn't trigger this, that's `justAddedId`'s job.
  const REPOSITION_WINDOW_MS = 320
  const MAX_STAGGER_MS = 150
  const STAGGER_STEP_MS = 15
  const prevQueryRef = useRef(query)
  const prevVisibleIdsRef = useRef<Set<string>>(new Set())
  const [isRepositioning, setIsRepositioning] = useState(false)
  const [justMatchedIds, setJustMatchedIds] = useState<ReadonlySet<string>>(new Set())
  const repositionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const prefersReducedMotion = useMemo(
    () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false,
    []
  )

  const visibleEntries = useMemo(() => searchEntries([...byStart].reverse(), query), [byStart, query])

  // Robustness / pitfalls guarded against:
  // - Only animates on an actual query change (`queryChanged`), not on every
  //   `visibleEntries` recompute — a new recording arriving mid-search would
  //   otherwise retrigger the reflow for rows that never moved.
  // - `justMatched` is capped implicitly by the virtualizer's own mounted
  //   range (overscan 8 + viewport rows), but the stagger delay itself is
  //   still explicitly clamped (MAX_STAGGER_MS) so a very tall window can't
  //   push a row's fade-in delay out past where it'd read as broken.
  // - The reposition timer is cleared on every rerun and on unmount so a
  //   fast burst of keystrokes can't leave a stale timeout that flips
  //   `isRepositioning` off after a *later* keystroke's window is still live.
  useEffect(() => {
    const queryChanged = query !== prevQueryRef.current
    prevQueryRef.current = query
    const newIds = new Set(visibleEntries.map((e) => e.id))

    if (queryChanged && !prefersReducedMotion) {
      const oldIds = prevVisibleIdsRef.current
      const justMatched = new Set<string>()
      for (const id of newIds) if (!oldIds.has(id)) justMatched.add(id)
      setJustMatchedIds(justMatched)
      setIsRepositioning(true)

      if (repositionTimerRef.current) clearTimeout(repositionTimerRef.current)
      repositionTimerRef.current = setTimeout(() => {
        setIsRepositioning(false)
        setJustMatchedIds(new Set())
        repositionTimerRef.current = null
      }, REPOSITION_WINDOW_MS)

      // Ease the viewport back into bounds instead of letting it hard-clamp:
      // a search that shrinks the list can otherwise leave the scroll
      // position past the new (shorter) content, showing blank space.
      const viewport = viewportRef.current
      if (viewport) {
        const maxScrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
        if (viewport.scrollTop > maxScrollTop) {
          viewport.scrollTo({ top: maxScrollTop, behavior: 'smooth' })
        }
      }
    }

    prevVisibleIdsRef.current = newIds
  }, [query, visibleEntries, prefersReducedMotion])

  useEffect(() => () => {
    if (repositionTimerRef.current) clearTimeout(repositionTimerRef.current)
  }, [])

  // Safety valve: a real user scroll gesture always wins over the reflow
  // transition, so it never fights live scrolling with an animated lag.
  // Deliberately listens for wheel/touchmove (user intent) rather than the
  // viewport's own `scroll` event — the smooth scrollTo above (and the
  // browser's own scrollTop clamp when content shrinks) also fires `scroll`,
  // which would otherwise cancel the reflow it's part of.
  // There is nothing to scroll until the first song, so it connects again once the list appears.
  const isEmpty = entries.length === 0 && finalizingTracks.length === 0
  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return
    const cancelReposition = () => {
      if (repositionTimerRef.current) {
        clearTimeout(repositionTimerRef.current)
        repositionTimerRef.current = null
      }
      setIsRepositioning(false)
      // Cancelling the timer also cancels the `setJustMatchedIds(new Set())`
      // it would have run — clear it here too, or a matched row that scrolls
      // out of the virtualizer's mounted range and back in later would still
      // have filterMatchDelayMs set and replay the fade on remount.
      setJustMatchedIds(new Set())
    }
    viewport.addEventListener('wheel', cancelReposition, { passive: true })
    viewport.addEventListener('touchmove', cancelReposition, { passive: true })
    return () => {
      viewport.removeEventListener('wheel', cancelReposition)
      viewport.removeEventListener('touchmove', cancelReposition)
    }
  }, [isEmpty])

  // Rows are only mounted for the visible range (plus overscan) rather than
  // all at once — a full archive can reach thousands of entries, and
  // rendering every row unvirtualized measured ~4s to mount and ~500ms per
  // search keystroke at 2000 rows.
  const rowVirtualizer = useVirtualizer({
    count: visibleEntries.length,
    getScrollElement: () => viewportRef.current,
    estimateSize: () => THUMB_SIZES[thumbSize].rowHeight,
    overscan: 8,
    getItemKey: (index) => visibleEntries[index].id
  })

  const liveRegion = (
    <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
      {announcement}
    </div>
  )

  if (isEmpty) {
    return (
      <>
        {liveRegion}
        <EmptyState />
      </>
    )
  }

  return (
    <div className="flex flex-col h-full min-h-0">
      {liveRegion}
      <ScrollArea className="flex-1 min-h-0" viewportRef={viewportRef}>
        <div className="flex flex-col px-2 pt-1 pb-3">
          {/* Newest first, like the rows below. */}
          {finalizingTracks.toReversed().map((t) => (
            <FinalizingRow key={t.entryId} track={t} thumbSize={thumbSize} />
          ))}
          {visibleEntries.length === 0 ? (
            // With no completed entries yet but a search wasn't the reason —
            // e.g. the very first recording is still finalizing — "no
            // matches" is misleading. Only show it when a search is why the
            // list is empty.
            query && <NoMatchesState query={query} onClear={() => onClearSearch?.()} />
          ) : (
            // Only the mounted window of rows exists in the DOM, so each item states its place in the
            // full set — otherwise a screen reader would announce "list, 12 items" for a 500-row list.
            <div
              role="list"
              aria-label="Recordings"
              style={{ position: 'relative', height: rowVirtualizer.getTotalSize(), width: '100%' }}
            >
              {rowVirtualizer.getVirtualItems().map((virtualRow) => {
                const entry = visibleEntries[virtualRow.index]
                const isFilterMatch = justMatchedIds.has(entry.id)
                return (
                  <div
                    key={entry.id}
                    role="listitem"
                    aria-posinset={virtualRow.index + 1}
                    aria-setsize={visibleEntries.length}
                    data-index={virtualRow.index}
                    ref={rowVirtualizer.measureElement}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      transform: `translateY(${virtualRow.start}px)`,
                      transition: isRepositioning ? 'transform 300ms cubic-bezier(0.16,1,0.3,1)' : undefined
                    }}
                  >
                    <RecordingRow
                      entry={entry}
                      trackNumber={trackNumbers.get(entry.id) ?? 0}
                      thumbSize={thumbSize}
                      onTrimEntry={onTrimEntry}
                      isNew={entry.id === justAddedId}
                      filterMatchDelayMs={
                        isFilterMatch
                          ? Math.min(virtualRow.index * STAGGER_STEP_MS, MAX_STAGGER_MS)
                          : undefined
                      }
                    />
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </ScrollArea>
    </div>
  )
})

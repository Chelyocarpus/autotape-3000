import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, AudioWaveform, Play, Square, X } from 'lucide-react'
import { Button } from './ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs'
import { useFocusTrap } from '../lib/focusTrap'
import { useCutClips, useSettings } from '../hooks/useIpc'
import {
  CLIP_AFTER_SEC,
  CLIP_BEFORE_SEC,
  DEFAULT_CUT_AFTER_BY_HAND_SEC,
  DEFAULT_CUT_AFTER_RAN_OUT_SEC,
  MAX_CUT_SEC,
  MIN_CLIPS_FOR_SUGGESTION,
  MIN_CUT_SEC,
  clipLevels,
  hasSound,
  isSilentAt,
  parseCutSec,
  sharedGap,
  suggestCut,
  type CutClip
} from '../../../shared/cutCalibration'

type Kind = 'ranOut' | 'byHand'
type Side = 'end' | 'start'

const KINDS: Record<Kind, { tab: string; fallback: number; empty: string }> = {
  ranOut: {
    tab: 'Song ran out',
    fallback: DEFAULT_CUT_AFTER_RAN_OUT_SEC,
    empty: 'Record a few songs and let them play to the end.'
  },
  byHand: {
    tab: 'Changed by hand',
    fallback: DEFAULT_CUT_AFTER_BY_HAND_SEC,
    empty: 'While recording, press next or pick another song a few times, at least 5 seconds apart.'
  }
}

const CLIP_SEC = CLIP_BEFORE_SEC + CLIP_AFTER_SEC
const KEY_STEP_SEC = 0.01
const KEY_BIG_STEP_SEC = 0.1
/** Quieter than this draws as nothing. The scale is in decibels, so a faint tail still shows. */
const FLOOR_DB = -60

/** Where a moment is across a waveform, in percent. */
const toPct = (sec: number): number => ((sec + CLIP_BEFORE_SEC) / CLIP_SEC) * 100

const formatSec = (sec: number): string => `${sec.toFixed(2)} s`

/** The waveform as one closed SVG shape, 1 unit wide per level and 100 high. */
function wavePath(levels: Float32Array): string {
  const half = Array.from(levels, (l) => {
    const db = l > 0 ? 20 * Math.log10(l) : FLOOR_DB
    return Math.max(1, (1 - Math.max(FLOOR_DB, db) / FLOOR_DB) * 48)
  })
  const top = half.map((h, i) => `${i},${(50 - h).toFixed(1)}`)
  const bottom = half.map((h, i) => `${i},${(50 + h).toFixed(1)}`).reverse()
  return `M${top.join('L')}L${bottom.join('L')}Z`
}

/** One song change on screen: its sound, and what was worked out from it once. */
interface Lane {
  clip: CutClip
  levels: Float32Array
  path: string
}

/**
 * Plays one side of a cut.
 *
 * Robustness / pitfalls guarded against:
 * - Two previews at once: starting one stops the other first, and an ended one only clears the
 *   "playing" mark if it is still its own.
 * - An audio context left open: there is one, made on the first play and closed on unmount.
 * - A preview that can't start (no output device): reported by the return value, not thrown.
 */
function usePreview(): { playing: string | null; play: (clip: CutClip, side: Side, cutSec: number) => boolean; stop: () => void } {
  const ctxRef = useRef<AudioContext | null>(null)
  const sourceRef = useRef<AudioBufferSourceNode | null>(null)
  const [playing, setPlaying] = useState<string | null>(null)

  const stop = useCallback(() => {
    const source = sourceRef.current
    sourceRef.current = null
    try { source?.stop() } catch { /* already stopped */ }
    setPlaying(null)
  }, [])

  useEffect(() => () => {
    stop()
    ctxRef.current?.close().catch(() => {})
    ctxRef.current = null
  }, [stop])

  const play = useCallback((clip: CutClip, side: Side, cutSec: number): boolean => {
    stop()
    try {
      const ctx = (ctxRef.current ??= new AudioContext())
      const frames = Math.floor(clip.pcm.byteLength / 2 / clip.channels)
      const buffer = ctx.createBuffer(clip.channels, frames, clip.sampleRate)
      const view = new DataView(clip.pcm.buffer, clip.pcm.byteOffset, clip.pcm.byteLength)
      for (let c = 0; c < clip.channels; c++) {
        const out = buffer.getChannelData(c)
        for (let i = 0; i < frames; i++) out[i] = view.getInt16((i * clip.channels + c) * 2, true) / 32768
      }
      const source = ctx.createBufferSource()
      source.buffer = buffer
      source.connect(ctx.destination)
      source.addEventListener('ended', () => {
        if (sourceRef.current !== source) return
        sourceRef.current = null
        setPlaying(null)
      })
      const cutAt = cutSec + CLIP_BEFORE_SEC
      if (side === 'end') source.start(0, 0, cutAt)
      else source.start(0, cutAt)
      sourceRef.current = source
      setPlaying(`${clip.id}-${side}`)
      return true
    } catch (err) {
      console.error('[CutCalibration] preview failed', err)
      return false
    }
  }, [stop])

  return { playing, play, stop }
}

function PreviewButton({ label, active, disabled, onClick }: { label: string; active: boolean; disabled: boolean; onClick: () => void }) {
  const Icon = active ? Square : Play
  return (
    <button
      className="w-7 h-7 shrink-0 flex items-center justify-center rounded-md text-amber-400 hover:text-amber-300 hover:bg-zinc-800 transition-colors disabled:opacity-30 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-500"
      onClick={onClick}
      disabled={disabled}
      aria-label={active ? 'Stop' : label}
      title={active ? 'Stop' : label}
    >
      <Icon className="w-3.5 h-3.5" />
    </button>
  )
}

/**
 * Set where songs are cut, on the sound of the user's own last song changes. The lanes are lined up
 * at the moment the player reported the new song, so one line cuts all of them.
 */
export function CutCalibration({ isRecording, onClose }: { isRecording: boolean; onClose: () => void }) {
  const dialogRef = useRef<HTMLDivElement>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  const { settings, save, loadError } = useSettings()
  const { clips, loading, failed } = useCutClips()
  const [kind, setKind] = useState<Kind>('ranOut')
  // Only what the user moved; anything else follows the settings.
  const [draft, setDraft] = useState<Partial<Record<Kind, number>>>({})
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { playing, play, stop } = usePreview()

  const handleEscape = useCallback(() => {
    if (!saving) onClose()
  }, [saving, onClose])
  useFocusTrap(dialogRef, { onEscape: handleEscape })

  // A preview could be picked up by the recording that just began.
  useEffect(() => {
    if (isRecording) stop()
  }, [isRecording, stop])

  const stored: Record<Kind, number> = {
    ranOut: parseCutSec(settings?.cutAfterRanOutSec) ?? KINDS.ranOut.fallback,
    byHand: parseCutSec(settings?.cutAfterByHandSec) ?? KINDS.byHand.fallback
  }
  const cut = draft[kind] ?? stored[kind]
  const changed = (['ranOut', 'byHand'] as const).some((k) => draft[k] !== undefined && draft[k] !== stored[k])

  const lanes = useMemo<Lane[]>(
    () =>
      clips
        .filter((c) => c.ranOut === (kind === 'ranOut'))
        .reverse() // newest first
        .map((clip) => {
          const levels = clipLevels(clip)
          return { clip, levels, path: wavePath(levels) }
        }),
    [clips, kind]
  )
  const heard = useMemo(() => lanes.map((l) => l.levels).filter(hasSound), [lanes])
  const gap = useMemo(() => sharedGap(heard), [heard])
  const suggested = suggestCut(gap, heard.length)
  const inSound = heard.filter((levels) => !isSilentAt(levels, cut)).length

  const moveTo = useCallback((sec: number) => {
    const next = parseCutSec(Math.round(sec * 100) / 100)
    if (next === undefined) return
    stop()
    setDraft((d) => ({ ...d, [kind]: next }))
  }, [kind, stop])

  const moveToPointer = (e: React.PointerEvent): void => {
    const rect = trackRef.current?.getBoundingClientRect()
    if (!rect || rect.width === 0) return
    moveTo(((e.clientX - rect.left) / rect.width) * CLIP_SEC - CLIP_BEFORE_SEC)
  }

  const onKeyDown = (e: React.KeyboardEvent): void => {
    const step = e.shiftKey ? KEY_BIG_STEP_SEC : KEY_STEP_SEC
    const next = { ArrowLeft: cut - step, ArrowRight: cut + step, Home: MIN_CUT_SEC, End: MAX_CUT_SEC }[e.key]
    if (next === undefined) return
    e.preventDefault()
    moveTo(next)
  }

  /**
   * Robustness / pitfalls guarded against:
   * - Overwriting other settings: only the two cut times are changed on top of the newest shared
   *   settings, and nothing is sent before those have loaded.
   * - Saving twice: refused while a save is running.
   * - A failed save looking like it worked: the window stays open with the moved line and says so.
   */
  const handleSave = async (): Promise<void> => {
    if (saving || !settings) return
    setSaving(true)
    setError(null)
    try {
      await save({
        ...settings,
        cutAfterRanOutSec: draft.ranOut ?? stored.ranOut,
        cutAfterByHandSec: draft.byHand ?? stored.byHand
      })
      onClose()
    } catch {
      setError('Couldn’t save the cut. Try again.')
      setSaving(false)
    }
  }

  const status = ((): string => {
    if (lanes.length === 0) return ''
    if (heard.length === 0) return 'There is no sound in these recordings.'
    if (inSound > 0) return `The line cuts into sound in ${inSound} of ${heard.length}.`
    return heard.length === 1 ? 'The line is in silence.' : `The line is in silence in all ${heard.length}.`
  })()
  const suggestionHint = ((): string => {
    if (heard.length < MIN_CLIPS_FOR_SUGGESTION) {
      return `A suggestion needs ${MIN_CLIPS_FOR_SUGGESTION} song changes${heard.length < lanes.length ? ' with sound in them' : ''}.`
    }
    if (suggested === null) return 'These songs have no silence in common, so there is no suggestion.'
    return ''
  })()

  const preview = (lane: Lane, side: Side) => {
    const { clip } = lane
    const active = playing === `${clip.id}-${side}`
    const label = side === 'end' ? `Play the end of ${clip.fromTitle || 'the old song'}` : `Play the start of ${clip.toTitle || 'the new song'}`
    return (
      <PreviewButton
        label={label}
        active={active}
        disabled={isRecording}
        onClick={() => {
          if (active) stop()
          else setError(play(clip, side, cut) ? null : 'Couldn’t play the sound.')
        }}
      />
    )
  }

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="cut-calibration-title"
      tabIndex={-1}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm outline-none"
    >
      <div className="w-190 max-w-[96vw] max-h-[94vh] rounded-xl border border-zinc-800 bg-[var(--dialog-bg)] flex flex-col overflow-hidden song-trim-modal-card">
        <div className="flex items-center gap-3 px-5 pt-4 pb-3">
          <AudioWaveform className="w-4 h-4 text-amber-400 shrink-0" />
          <h2 id="cut-calibration-title" className="text-sm font-semibold text-zinc-200 tracking-wide uppercase">Calibrate cuts</h2>
          <button
            className="ml-auto text-zinc-500 hover:text-zinc-300 transition-colors disabled:opacity-40 disabled:pointer-events-none"
            onClick={onClose}
            disabled={saving}
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <Tabs
          value={kind}
          onValueChange={(v) => {
            stop()
            setError(null)
            setKind(v as Kind)
          }}
          className="flex flex-col min-h-0"
        >
          <TabsList className="px-5 shrink-0">
            <TabsTrigger value="ranOut">{KINDS.ranOut.tab}</TabsTrigger>
            <TabsTrigger value="byHand">{KINDS.byHand.tab}</TabsTrigger>
          </TabsList>

          <TabsContent value={kind} className="px-5 pt-4 pb-3 overflow-y-auto">
            {lanes.length === 0 ? (
              <div className="min-h-40 flex flex-col items-center justify-center gap-1 text-center text-sm text-zinc-400">
                {failed ? (
                  <p role="alert">Couldn’t load your last song changes. Close this window and open it again.</p>
                ) : loading ? null : (
                  <>
                    <p>No song changes to show yet.</p>
                    <p className="text-xs text-zinc-500">{KINDS[kind].empty} They show up here a few seconds later.</p>
                  </>
                )}
              </div>
            ) : (
              <>
                <p className="text-xs text-zinc-400 mb-3">
                  Drag the line into the silence between the songs. Everything left of it goes to the old song,
                  everything right of it to the new one.
                </p>

                <div className="grid grid-cols-[8.5rem_1.75rem_1fr_1.75rem] pt-5 gap-x-2 gap-y-1.5 items-center">
                  {lanes.map((lane, row) => (
                    <div key={lane.clip.id} className="contents">
                      <div className="min-w-0 text-xs leading-tight" style={{ gridRow: row + 1, gridColumn: 1 }}>
                        <p className="truncate text-zinc-400" title={lane.clip.fromTitle}>{lane.clip.fromTitle || 'Unknown'}</p>
                        <p className="truncate text-zinc-500 flex items-center gap-1" title={lane.clip.toTitle}>
                          <span className="truncate">then {lane.clip.toTitle || 'unknown'}</span>
                          {!isSilentAt(lane.levels, cut) && (
                            <AlertTriangle className="w-3 h-3 shrink-0 text-[var(--rec-500)]" aria-label="The line cuts into sound here" />
                          )}
                        </p>
                      </div>
                      <div style={{ gridRow: row + 1, gridColumn: 2 }}>{preview(lane, 'end')}</div>
                      <div style={{ gridRow: row + 1, gridColumn: 3 }} className="relative h-12 rounded-md bg-zinc-800 overflow-hidden">
                        {(['end', 'start'] as const).map((side) => (
                          <svg
                            key={side}
                            viewBox={`0 0 ${lane.levels.length} 100`}
                            preserveAspectRatio="none"
                            aria-hidden="true"
                            className={`absolute inset-0 w-full h-full ${side === 'end' ? 'text-amber-400' : 'text-[var(--ok-500)]'}`}
                            style={{ clipPath: side === 'end' ? `inset(0 ${100 - toPct(cut)}% 0 0)` : `inset(0 0 0 ${toPct(cut)}%)` }}
                          >
                            <path d={lane.path} fill="currentColor" />
                          </svg>
                        ))}
                      </div>
                      <div style={{ gridRow: row + 1, gridColumn: 4 }}>{preview(lane, 'start')}</div>
                    </div>
                  ))}

                  {/* One layer over all waveforms: the shared silence, the reported change, the line. */}
                  <div
                    ref={trackRef}
                    data-testid="cut-track"
                    className="relative self-stretch cursor-ew-resize touch-none select-none"
                    style={{ gridRow: `1 / span ${lanes.length}`, gridColumn: 3 }}
                    onPointerDown={(e) => {
                      if (e.button !== 0) return
                      e.currentTarget.setPointerCapture?.(e.pointerId)
                      moveToPointer(e)
                    }}
                    onPointerMove={(e) => {
                      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) moveToPointer(e)
                    }}
                  >
                    {gap && (
                      <div
                        data-testid="shared-gap"
                        className="absolute inset-y-0 bg-amber-400/15 border-x border-dashed border-amber-400/50 pointer-events-none"
                        style={{ left: `${toPct(gap.from)}%`, width: `${toPct(gap.to) - toPct(gap.from)}%` }}
                      />
                    )}
                    <div className="absolute inset-y-0 w-px bg-zinc-500/60 pointer-events-none" style={{ left: `${toPct(0)}%` }} />
                    <div
                      role="slider"
                      tabIndex={0}
                      aria-label="Cut"
                      aria-orientation="horizontal"
                      aria-valuemin={MIN_CUT_SEC}
                      aria-valuemax={MAX_CUT_SEC}
                      aria-valuenow={cut}
                      aria-valuetext={`${formatSec(cut)} after the player reports the new song`}
                      onKeyDown={onKeyDown}
                      className="absolute -top-5 bottom-0 w-5 -translate-x-1/2 flex justify-center group focus:outline-none"
                      style={{ left: `${toPct(cut)}%` }}
                    >
                      <div className="absolute inset-y-0 left-1/2 -translate-x-1/2 w-0.5 bg-zinc-50" />
                      {/* The grip sits above the waveforms: by hand, the gap to aim for is narrower than it. */}
                      <div className="relative w-3.5 h-5 rounded bg-zinc-50 shadow-lg flex items-center justify-center group-focus-visible:ring-2 group-focus-visible:ring-amber-500 group-focus-visible:ring-offset-2 group-focus-visible:ring-offset-zinc-950">
                        <div className="w-0.5 h-2.5 bg-zinc-950 rounded-full" />
                      </div>
                    </div>
                  </div>

                  <div className="relative h-4 text-[11px] text-zinc-500 select-none" style={{ gridRow: lanes.length + 1, gridColumn: 3 }}>
                    <span className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: `${toPct(0)}%` }}>New song reported</span>
                    {[1, 2].map((sec) => (
                      <span key={sec} className="absolute -translate-x-1/2 font-mono" style={{ left: `${toPct(sec)}%` }}>+{sec} s</span>
                    ))}
                  </div>
                </div>

                {isRecording && (
                  <p className="mt-3 text-xs text-zinc-400">
                    Stop recording to listen. A preview played now could end up in your song.
                  </p>
                )}
              </>
            )}
          </TabsContent>
        </Tabs>

        <div className="flex items-center gap-3 px-5 py-3 border-t border-zinc-800">
          <div className="min-w-0 text-xs">
            <p className="text-zinc-200">
              Cut <span className="font-mono text-amber-400">{formatSec(cut)}</span> after the new song is reported
            </p>
            <p className={inSound > 0 ? 'text-[var(--rec-500)]' : 'text-zinc-500'} role="status">{status}</p>
            {suggestionHint && lanes.length > 0 && <p className="text-zinc-500">{suggestionHint}</p>}
          </div>
          <div className="ml-auto flex items-center gap-2 shrink-0">
            <Button variant="outline" size="sm" onClick={() => suggested !== null && moveTo(suggested)} disabled={suggested === null || suggested === cut}>
              Use suggested
            </Button>
            <Button variant="outline" size="sm" onClick={() => moveTo(KINDS[kind].fallback)} disabled={cut === KINDS[kind].fallback}>
              Reset
            </Button>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-zinc-800">
          {(error || loadError) && (
            <p role="alert" className="mr-auto text-xs text-[var(--rec-500)]">{error ?? 'Couldn’t load your settings.'}</p>
          )}
          <Button variant="outline" size="sm" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button variant="rust" size="sm" onClick={handleSave} disabled={!changed || saving || !settings}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </div>
    </div>
  )
}

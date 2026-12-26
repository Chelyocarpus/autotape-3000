import { useEffect, useRef, useState } from 'react'
import { Square, Play, Circle } from 'lucide-react'
import { cn } from '../lib/utils'
import { hasSongTime, usePlayback, useSongRecorded } from '../hooks/usePlayback'
import { Button } from './ui/button'
import type { MidSongChoice, RecorderPhase } from '../types'

export type RecordStyle = 'vinyl' | 'cassette'

/** The slice of the now-playing track the idle caption reacts to. */
export interface IdleTrack {
  title: string
  artist: string
  isPlaying: boolean
}

/**
 * What the caption under the record button says while idle: whether music is playing, paused or
 * absent, and — while the pointer or keyboard focus is on the button (`hot`) — what pressing it
 * will actually do. The song's name is deliberately not repeated here; Now Playing above already
 * shows it.
 *
 * Robustness / pitfalls guarded against:
 * - Over-promising: recording starts from wherever the song already is, and with nothing playing
 *   it only arms and waits, so the hints say "start recording" / "arm", never "record this track".
 * - Missing or blank metadata: a track with no title is treated as "no music".
 */
export function idleCaption(track: IdleTrack | undefined, hot: boolean): { status: string; detail: string } {
  if (!track?.title?.trim()) {
    return {
      status: 'Waiting for music',
      detail: hot ? 'Press to arm. Recording starts when music plays' : 'Play music in any app to record it'
    }
  }
  if (track.isPlaying) {
    return { status: 'Ready to record', detail: hot ? 'Press to start recording' : '' }
  }
  // Paused behaves like "nothing playing": pressing only arms; recording begins when playback
  // resumes in the music app (TrackSplitter). The app itself has no play button to press.
  return { status: 'Paused', detail: hot ? 'Press to arm, then resume your music' : '' }
}

export const RECORD_STYLE_KEY = 'autotape-record-style'

/** Unknown/missing stored values fall back to cassette, the default look. */
export function parseRecordStyle(value: string | null): RecordStyle {
  return value === 'vinyl' ? 'vinyl' : 'cassette'
}

interface RecordButtonProps {
  /** Which artwork the button wears. Defaults to the cassette. */
  recordStyle?: RecordStyle
  isRecording: boolean
  /** A first click on Stop is waiting for the current song to end; the next click stops now. */
  stopPending?: boolean
  /** The mid-song prompt, a restart or a wait. While one is up nothing is being saved yet. */
  phase?: RecorderPhase
  /** The user's answer to the mid-song prompt. */
  onChooseMidSong?: (choice: MidSongChoice) => void
  elapsed: number
  /** What's playing now; the idle caption and the cassette's ready light follow it. */
  track?: IdleTrack
  onStart: () => void
  onStop: () => void
}

/** Longest time the counter shows (99:59:59) — keeps a bad elapsed value from ever
 *  producing an absurd number of digit cells. */
const MAX_COUNTER_SEC = 99 * 3600 + 59 * 60 + 59

/** Tape-counter time: minutes aren't zero-padded ("0:22", "12:05", "1:02:05"). */
export function formatCounter(seconds: number): string {
  const total = Math.min(MAX_COUNTER_SEC, Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0)))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const ss = String(s).padStart(2, '0')
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${ss}`
  return `${m}:${ss}`
}

function formatElapsed(seconds: number): string {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = seconds % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function VinylDisc({ isRecording, paused }: { isRecording: boolean; paused: boolean }) {
  return (
    <svg
      className={cn(
        'absolute inset-0 w-full h-full pointer-events-none motion-reduce:animate-none',
        // Paused keeps the animation and halts it, so the disc stays at its angle and doesn't snap back.
        paused
          ? 'motion-safe:animate-[vinyl-spin_1.8s_linear_infinite_paused]'
          : isRecording
            ? 'motion-safe:animate-[vinyl-spin_1.8s_linear_infinite]'
            : 'motion-safe:animate-[vinyl-spin_8s_linear_infinite]'
      )}
      viewBox="0 0 112 112"
      fill="none"
      aria-hidden="true"
    >
      {/* Outer disc — warm near-black vinyl */}
      <circle cx="56" cy="56" r="55" fill="#0e0d08" />

      {/* Groove rings — alternating warm-dark tones */}
      <circle cx="56" cy="56" r="50" stroke="#1e1c11" strokeWidth="0.7" />
      <circle cx="56" cy="56" r="46" stroke="#252310" strokeWidth="0.7" />
      <circle cx="56" cy="56" r="42" stroke="#1e1c11" strokeWidth="0.7" />
      <circle cx="56" cy="56" r="38" stroke="#252310" strokeWidth="0.7" />
      <circle cx="56" cy="56" r="34" stroke="#1e1c11" strokeWidth="0.7" />
      <circle cx="56" cy="56" r="30" stroke="#252310" strokeWidth="0.7" />
      <circle cx="56" cy="56" r="26" stroke="#1e1c11" strokeWidth="0.6" />
      <circle cx="56" cy="56" r="22" stroke="#252310" strokeWidth="0.5" />

      {/* Subtle specular highlight arc for depth */}
      <path
        d="M 20 50 A 38 38 0 0 1 54 19"
        stroke="rgba(255,255,255,0.045)"
        strokeWidth="3"
        strokeLinecap="round"
      />

      {/* Center label */}
      <circle cx="56" cy="56" r="17" fill={isRecording ? 'var(--rec-500)' : 'var(--color-amber-500)'} />
      {/* Label inner decorative ring */}
      <circle cx="56" cy="56" r="13" fill="none" stroke="rgba(255,255,255,0.18)" strokeWidth="0.7" />
      {/* Spindle hole */}
      <circle cx="56" cy="56" r="2.5" fill="#09080503" />
      <circle cx="56" cy="56" r="2.5" fill="#0d0c06" />
    </svg>
  )
}

// The cassette's "on air" LED — the one red light on the cassette. It is the app's recording
// "rust", not a separate brighter red, so it matches the halo and the Recording dot. The
// cassette body is dark in both themes, so it takes the dark-theme rust (a theme-following
// --rec-500 would turn a muddy brown on the light theme and vanish into the dark deck).
// Apart from the thin printed stripe, everything else stays neutral/amber so red never floods the button.
const LIVE_RED = 'var(--cassette-led-rec)'

const REEL_SPOKES = [0, 60, 120, 180, 240, 300] as const

// Palette: the cassette's own colours, defined once as --cassette-* in index.css. The
// drawing is the same on both themes; the dark one dims the shell, label and reels, not the key.
// The only red besides the LED is the printed stripe, which is darker and never lights up.
const SHELL = 'var(--cassette-shell)'
const SHELL_EDGE = 'var(--cassette-shell-edge)'
const LABEL_CREAM = 'var(--cassette-label)'
// Inside of the reel eye (around the hubs and center window), like the dark plastic
// in a real cassette's window.
const EYE_DARK = 'var(--cassette-eye)'
const INK = 'var(--cassette-ink)'
const HUB_ORANGE = 'var(--cassette-hub-orange)'
// Magnetic tape: a warm mid-brown body with a darker wound-edge ring, so a pack is
// readable against the cream window rather than just a dark blob.
const TAPE_BROWN = 'var(--cassette-tape)'
const TAPE_DARK = 'var(--cassette-tape-dark)'

// The orange hub is as tall as the center window (18 units, outer radius 9). The tape
// is only a thin rim around it — packs run r 9.4 → 11 — and is clipped to the eye, so
// what shows is a slim dark band on each side of the hub whose thickness is the cue
// for how much tape is on that reel.
const HUB_R = 9
const STRIP_X = 40.5
const STRIP_W = 31
const STRIP_Y = 18.5
const STRIP_H = 15
// The brown areas are big circles centered this far outside the strip's edges (the
// reels), clipped to the strip — so each brown edge is a curve of a round tape pack, not
// a straight line. 10 keeps even the smallest circle tall enough to cover the full strip.
const STRIP_ARC_D = 10
const REEL_CY = 26
const REEL_LEFT_CX = 28
const REEL_RIGHT_CX = 84
const PACK_MAX_R = 11
const PACK_MIN_R = 9.4
// One full there-and-back sweep of the tape. A triangle wave (not a sawtooth) so the
// packs trade size smoothly and never snap back to where they started.
export const TAPE_SWEEP_SEC = 600

/** 0 → 1 → 0 progress of the tape moving from the left pack to the right and back. */
export function tapeProgress(elapsedSec: number): number {
  const t = ((elapsedSec % TAPE_SWEEP_SEC) + TAPE_SWEEP_SEC) % TAPE_SWEEP_SEC
  const half = TAPE_SWEEP_SEC / 2
  return t < half ? t / half : (TAPE_SWEEP_SEC - t) / half
}

/** Pack radius for a given progress. Area is traded between the packs (r² sums to a
 *  constant), like real tape: as one pack shrinks the other grows by the same length. */
export function packRadii(progress: number): { left: number; right: number } {
  const p = Math.min(1, Math.max(0, Number.isFinite(progress) ? progress : 0))
  const max2 = PACK_MAX_R ** 2
  const min2 = PACK_MIN_R ** 2
  return {
    left: Math.sqrt(max2 * (1 - p) + min2 * p),
    right: Math.sqrt(min2 * (1 - p) + max2 * p)
  }
}

// Share of the center strip's width each side's brown tape can take. A full reel
// reaches the middle of the window (MAX, half the strip) and the other side is never
// empty (MIN). MAX + MIN < 1, so the two brown edges can never overlap.
const STRIP_SHARE_MIN = 0.08
const STRIP_SHARE_MAX = 0.5

/** How much of the center strip each side's brown tape covers. The left starts at the
 *  max and the right at the min; they swap as the tape moves across, always summing to
 *  the same total (tape is conserved). */
export function stripShares(progress: number): { left: number; right: number } {
  const p = Math.min(1, Math.max(0, Number.isFinite(progress) ? progress : 0))
  const span = STRIP_SHARE_MAX - STRIP_SHARE_MIN
  return { left: STRIP_SHARE_MIN + span * (1 - p), right: STRIP_SHARE_MIN + span * p }
}

// One drum of a mechanical counter. It always holds two stacked digits — the one that
// was showing and the one now showing — rolled up by one cell whenever the value changes.
// Dark drum, cream digits, fixed width: easy to read at a glance, and the roll is short.
function CounterDigit({ value }: { value: number }) {
  // "Adjusting state while rendering": the outgoing digit is captured in the same render
  // that receives the new value, so there is never a frame showing the new digit early.
  const [shown, setShown] = useState({ cur: value, prev: value, roll: 0 })
  if (shown.cur !== value) setShown({ cur: value, prev: shown.cur, roll: shown.roll + 1 })

  const cell = 'flex h-8 items-center justify-center'
  return (
    <span className="relative block h-8 w-6 overflow-hidden rounded-[3px] bg-[var(--cassette-drum)]">
      <span
        // key restarts the roll animation on every change
        key={shown.roll}
        className="absolute left-0 top-0 flex w-full flex-col motion-safe:animate-[digit-roll_260ms_cubic-bezier(0.3,0,0.2,1)] motion-reduce:animate-none"
        style={{ translate: '0 -50%' }}
      >
        <span className={cell}>{shown.prev}</span>
        <span className={cell}>{shown.cur}</span>
      </span>
      {/* Curved-drum shading: darker toward the top and bottom edges, lit in the middle */}
      <span className="pointer-events-none absolute inset-0 bg-gradient-to-b from-black/60 via-white/[0.07] to-black/60" />
    </span>
  )
}

/** Mechanical tape counter. Visually rolling digits, but exposed to assistive tech as
 *  one plain time string (not ten changing single characters). */
function TapeCounter({ seconds }: { seconds: number }) {
  const text = formatCounter(seconds)
  const chars = text.split('')
  return (
    // Housing: the cassette shell's warm brown with a light edge, so the dark drums are
    // framed and stand out on the near-black dark theme (bare drums melted into it).
    <p className="mx-auto flex w-fit items-center rounded-md bg-[var(--cassette-shell)] p-[3px] font-mono text-xl font-semibold tabular-nums text-[var(--cassette-counter-text)] ring-1 ring-[var(--cassette-shell-edge)] shadow-[inset_0_1px_0_rgba(255,255,255,0.2),0_2px_0_rgba(0,0,0,0.4)]">
      <span className="sr-only">{text}</span>
      <span aria-hidden="true" className="flex items-center gap-px">
        {chars.map((ch, i) =>
          ch === ':' ? (
            <span key={`c${chars.length - i}`} className="px-1 text-[var(--cassette-counter-text)]/80">:</span>
          ) : (
            // Keyed from the right, so when "9:59" becomes "10:00" the existing drums
            // keep their identity and only the new leading one appears.
            <CounterDigit key={`d${chars.length - i}`} value={Number(ch)} />
          )
        )}
      </span>
    </p>
  )
}

function CassetteReel({ cx, packR, isRecording, paused }: { cx: number; packR: number; isRecording: boolean; paused: boolean }) {
  return (
    <g
      className={cn(
        'transform-fill origin-center motion-reduce:animate-none',
        isRecording && 'motion-safe:animate-[vinyl-spin_1.4s_linear_infinite]',
        // Halted, not taken away: the reel stays at its angle.
        paused && 'motion-safe:animate-[vinyl-spin_1.4s_linear_infinite_paused]'
      )}
    >
      {/* Magnetic tape pack — brown body, dark wound edge. Its radius is the
          "how much tape is on this reel" cue. */}
      <circle
        cx={cx}
        cy={REEL_CY}
        r={packR}
        fill={TAPE_BROWN}
        stroke={TAPE_DARK}
        strokeWidth="1.4"
        // No transition on purpose: the radius moves well under a pixel per second, so a
        // glide is invisible — but a 1 s transition restarted every second kept the whole
        // window redrawing every screen refresh (measured as constant per-frame layout).
        style={{ r: `${packR}px` }}
      />
      {/* Big orange-ringed hub, as tall as the center window. White disc, a light
          center hole, and six drive teeth pointing in. */}
      <circle cx={cx} cy={REEL_CY} r={HUB_R - 1} fill="var(--cassette-hub-white)" stroke={HUB_ORANGE} strokeWidth="2" />
      {REEL_SPOKES.map((deg) => (
        <line
          key={deg}
          x1={cx}
          y1={REEL_CY - 3.4}
          x2={cx}
          y2={REEL_CY - 5.6}
          stroke={HUB_ORANGE}
          strokeWidth="1.6"
          strokeLinecap="round"
          transform={`rotate(${deg} ${cx} ${REEL_CY})`}
        />
      ))}
      <circle cx={cx} cy={REEL_CY} r={3.4} fill={LABEL_CREAM} stroke={HUB_ORANGE} strokeWidth="0.8" />
    </g>
  )
}

/** The cassette of the record button. The setup wizard shows it too, as what the music ends up on. */
export function TapeCassette({
  isRecording,
  paused,
  elapsed,
  ready
}: {
  isRecording: boolean
  /** The music is paused while recording is on: the reels and the tape stay where they are. */
  paused: boolean
  elapsed: number
  /** Music is playing and the deck is idle: the light turns amber, like a deck that hears a signal. */
  ready: boolean
}) {
  // At rest the tape sits fully on the left reel (start of the side); while recording
  // it moves across as time passes. The seconds run on during a pause, so the tape keeps its own.
  const [tapeSec, setTapeSec] = useState(elapsed)
  if (!paused && tapeSec !== elapsed) setTapeSec(elapsed)
  const progress = isRecording || paused ? tapeProgress(tapeSec) : 0
  const shares = stripShares(progress)
  const { left, right } = packRadii(progress)
  const text = { fontFamily: "'Segoe UI Variable','Segoe UI',system-ui,sans-serif" }
  return (
    <svg
      className="absolute inset-0 w-full h-full pointer-events-none"
      viewBox="0 0 112 72"
      fill="none"
      aria-hidden="true"
    >
      <defs>
        <clipPath id="cassette-strip-clip">
          <rect x={STRIP_X} y={STRIP_Y} width={STRIP_W} height={STRIP_H} rx="1" />
        </clipPath>
        {/* Keeps the tape packs inside the cream reel window */}
        <clipPath id="cassette-reel-window">
          <rect x="16.5" y="16.5" width="79" height="19" rx="9.5" />
        </clipPath>
      </defs>

      {/* Shell — mid warm brown with a light edge, readable on dark and light cards */}
      <rect x="1" y="1" width="110" height="70" rx="5" fill={SHELL} stroke={SHELL_EDGE} strokeWidth="1.5" />
      {[[5, 5.5], [107, 5.5], [5, 66.5], [107, 66.5]].map(([x, y]) => (
        <circle key={`${x}-${y}`} cx={x} cy={y} r="1.5" fill="var(--cassette-recess)" />
      ))}

      {/* Cream label: writing lines and two warm stripes (red / yellow) */}
      <rect x="7" y="5" width="98" height="42" rx="3" fill={LABEL_CREAM} />
      <line x1="10" y1="9" x2="102" y2="9" stroke="var(--cassette-label-line)" strokeWidth="0.5" />
      <line x1="10" y1="12" x2="102" y2="12" stroke="var(--cassette-label-line)" strokeWidth="0.5" />
      <rect x="7" y="17" width="98" height="3" fill="var(--cassette-label-stripe-top)" />
      <rect x="7" y="20" width="98" height="3" fill="var(--cassette-label-stripe)" />

      {/* Reel "eye": dark rim around a cream window */}
      <rect x="14" y="14" width="84" height="24" rx="12" fill={INK} />
      <rect x="16.5" y="16.5" width="79" height="19" rx="9.5" fill={EYE_DARK} />

      {/* Center tape window — sized like a real cassette's: about 40% of the eye's width
          and nearly its full height, with the tape passing behind tick marks. */}
      <rect x="39" y="17" width="34" height="18" rx="2" fill={INK} />
      {/* Tape seen through the window: a grey middle, with brown tape building up from the
          left edge (tape on the left reel) and the right edge (tape on the right reel) —
          they trade sizes as the tape moves. Each is a round pack's edge, so it curves. */}
      <rect x={STRIP_X} y="18.5" width={STRIP_W} height="15" rx="1" fill="var(--cassette-window)" />
      <g clipPath="url(#cassette-strip-clip)">
        <circle
          cx={STRIP_X - STRIP_ARC_D}
          cy={REEL_CY}
          fill="var(--cassette-tape-strip)"
          style={{ r: `${STRIP_ARC_D + shares.left * STRIP_W}px` }}
        />
        <circle
          cx={STRIP_X + STRIP_W + STRIP_ARC_D}
          cy={REEL_CY}
          fill="var(--cassette-tape-strip)"
          style={{ r: `${STRIP_ARC_D + shares.right * STRIP_W}px` }}
        />
      </g>
      <rect x="40.5" y="18.5" width="31" height="4" rx="1" fill="rgba(255,255,255,0.12)" />
      {[47, 51.5, 56, 60.5, 65].map((x) => (
        <line key={x} x1={x} y1="21.5" x2={x} y2="30.5" stroke={LABEL_CREAM} strokeWidth="0.7" opacity="0.9" />
      ))}

      <g clipPath="url(#cassette-reel-window)">
        {/* Tape strand from the bottom of one pack to the bottom of the other */}
        <line
          x1={REEL_LEFT_CX}
          y1={REEL_CY + left}
          x2={REEL_RIGHT_CX}
          y2={REEL_CY + right}
          stroke={TAPE_BROWN}
          strokeWidth="2"
        />
        <CassetteReel cx={REEL_LEFT_CX} packR={left} isRecording={isRecording} paused={paused} />
        <CassetteReel cx={REEL_RIGHT_CX} packR={right} isRecording={isRecording} paused={paused} />
      </g>

      {/* Side / title / length — ink only, no red */}
      <text x="10" y="45" fontSize="8" fontWeight="800" fill={INK} style={text}>A</text>
      <text x="17" y="44.5" fontSize="3.2" fontWeight="700" fill={INK} style={text}>SIDE</text>
      <text x="56" y="45" fontSize="6.4" fontWeight="800" fontStyle="italic" fill={INK} textAnchor="middle" style={text}>
        STEREO
      </text>
      <text x="97" y="43" fontSize="7.5" fontWeight="800" fill={INK} textAnchor="middle" style={text}>60</text>
      <text x="97" y="46.2" fontSize="2.6" fontWeight="700" fill={INK} textAnchor="middle" style={text}>2X30 MIN</text>

      {/* Bottom trapezoid with capstan holes */}
      <path d="M 20 71 L 27 50 L 85 50 L 92 71 Z" fill="var(--cassette-deck)" stroke={SHELL_EDGE} strokeWidth="0.8" />
      <circle cx="33" cy="60" r="2.4" fill={SHELL} />
      <circle cx="79" cy="60" r="2.4" fill={SHELL} />
      {/* "Live" LED: dark at rest, steady amber when music is playing and the deck is ready,
          softly pulsing red while recording — the only red light. While recording it also gets a
          faint glow of the same red, so the cassette itself shows it is recording even when the
          reels are still (reduced motion) — the key's word and this light are then the cues. */}
      {/* Always drawn and faded, not added/removed, so on stop it fades out together with the
          light's own colour instead of vanishing half a second before it. */}
      <circle
        data-led="glow"
        cx="100"
        cy="60"
        r="5"
        fill={LIVE_RED}
        opacity={isRecording ? 0.3 : 0}
        className="transition-[opacity] duration-500"
      />
      <circle
        data-led="light"
        cx="100"
        cy="60"
        r="3"
        fill={isRecording ? LIVE_RED : ready ? HUB_ORANGE : 'var(--cassette-recess)'}
        className={cn(
          'transition-[fill] duration-500',
          isRecording && 'motion-safe:animate-[rec-blink_3.2s_ease-in-out_infinite]'
        )}
      />
    </svg>
  )
}

/**
 * What sits under the button while recording is armed but nothing is being saved: the question
 * "this song is already X in — what now?", the restart in progress, or the wait for the next song.
 *
 * Robustness / pitfalls guarded against (read-only UI; the answer goes to the main process):
 * - Offering a restart the player can't do: the button is left out when `canRestart` is false.
 * - A double click sending two answers: the buttons are one-shot in effect (the main process
 *   answers 'stale' to the second), and the hook ignores a click while one is in flight.
 * - A keyboard user never reaching the question: it appears right after the record button in
 *   reading order and the first choice takes focus when it opens.
 * - A change that is not announced: the heading is a live region.
 */
function PhasePanel({
  phase,
  onChoose
}: {
  phase: RecorderPhase
  onChoose?: (choice: MidSongChoice) => void
}) {
  const firstChoice = useRef<HTMLButtonElement>(null)
  const choosing = phase.phase === 'choosing'
  useEffect(() => {
    if (!choosing) return
    // Take focus for the choices only when it is not somewhere else the user is working (a field,
    // Settings): a prompt that arrives while they type must not redirect the typing.
    const active = document.activeElement
    if (!active || active === document.body || active.closest('.record-button-stack')) firstChoice.current?.focus()
  }, [choosing])

  if (phase.phase === 'choosing' && phase.prompt) {
    const { prompt } = phase
    const canRestart = prompt.canRestart
    return (
      // -mt-3 takes back part of the stack's gap above, and the buttons are compact: the three choices
      // plus their heading must fit under the button at the window's minimum height (600px), where
      // this column clips (overflow-hidden) rather than scrolls.
      <div className="-mt-3 flex flex-col items-stretch gap-1 w-full" role="group" aria-labelledby="mid-song-heading">
        <p
          id="mid-song-heading"
          role="status"
          className="text-xs font-semibold uppercase tracking-widest text-[var(--color-amber-400)]"
        >
          {formatCounter(prompt.positionMs / 1000)} into this song
        </p>
        {canRestart && (
          <Button
            ref={firstChoice}
            size="sm"
            className="w-full h-7"
            onClick={() => onChoose?.('restart')}
            title="Jump the player back to 0:00 and record the whole song"
          >
            Restart this song
          </Button>
        )}
        <Button
          ref={canRestart ? undefined : firstChoice}
          size="sm"
          variant="outline"
          className="w-full h-7"
          onClick={() => onChoose?.('wait')}
          title="Don't save this song. Recording starts at the next one"
        >
          Wait for the next song
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="w-full h-7"
          onClick={() => onChoose?.('here')}
          title="Record the rest of this song. The file and its row are marked as started late"
        >
          Record from here
        </Button>
      </div>
    )
  }

  const text = phase.phase === 'restarting' ? 'Restarting song' : 'Waiting for next song'
  return (
    <>
      <p role="status" className="text-xs font-semibold uppercase tracking-widest text-[var(--color-amber-400)]">
        {text}
      </p>
      <p className="mt-0.5 min-h-[3em] text-[11px] text-zinc-500 tracking-wide">
        {phase.note ??
          (phase.phase === 'restarting'
            ? 'Checking that the player went back to the start'
            : 'This song is not being saved. Recording starts at the next song')}
      </p>
    </>
  )
}

/**
 * How much of the song is recorded, for a player that doesn't say where it is. The timeline under the
 * song shows the time otherwise. Its own component, so the position asked for every second re-renders
 * this and not the button. Nothing while no song is being recorded, such as during a pause: the
 * seconds would run on.
 */
function RecordedTime({ seconds, isCassette }: { seconds: number; isCassette: boolean }) {
  const playback = usePlayback()
  if (!playback?.recording || hasSongTime(playback)) return null
  if (isCassette) return <TapeCounter seconds={seconds} />
  return (
    <p className="text-2xl font-mono font-light text-zinc-100 tabular-nums tracking-wider">{formatElapsed(seconds)}</p>
  )
}

/** Players report a pause of up to a second while they load a song. That isn't shown as one. */
export const PAUSE_SHOWN_AFTER_MS = 1000

/** True once `on` has been true for `ms`, false again at once. */
function useLasting(on: boolean, ms: number): boolean {
  const [lasted, setLasted] = useState(false)
  useEffect(() => {
    if (!on) return
    const timer = setTimeout(() => setLasted(true), ms)
    return () => {
      clearTimeout(timer)
      setLasted(false)
    }
  }, [on, ms])
  return on && lasted
}

export function RecordButton({
  recordStyle = 'cassette',
  isRecording,
  stopPending = false,
  phase = { phase: 'normal' },
  onChooseMidSong,
  elapsed,
  track,
  onStart,
  onStop,
}: RecordButtonProps) {
  const isCassette = recordStyle === 'cassette'
  const mainButton = useRef<HTMLButtonElement>(null)
  // Choosing removes the button that had focus (restart, wait and "from here" all replace the
  // choices): put focus back on the record button instead of letting it fall to the page.
  const wasChoosing = useRef(false)
  useEffect(() => {
    const choosing = phase.phase === 'choosing'
    if (wasChoosing.current && !choosing) {
      const active = document.activeElement
      if (!active || active === document.body) mainButton.current?.focus()
    }
    wasChoosing.current = choosing
  }, [phase.phase])
  // Armed: recording was started but this song is not being saved (a prompt, a restart or a wait is
  // up). The button then stops it like any recording, but must not look like tape is rolling.
  const armed = isRecording && phase.phase !== 'normal'
  // The music is paused or gone. The player saying so isn't enough: the recorder can still be on the song.
  const songRecorded = useSongRecorded()
  const silent = useLasting(track !== undefined && !track.isPlaying && !songRecorded, PAUSE_SHOWN_AFTER_MS)
  const paused = isRecording && !armed && silent
  const live = isRecording && !armed && !paused
  // Only meaningful while recording; a stale flag can't relabel the idle button.
  const waiting = isRecording && stopPending
  // Pointer over the button, or keyboard focus on it: the caption then says what pressing does.
  // Focus from a mouse click doesn't count (it would leave the hint stuck after a click).
  const [pointerOver, setPointerOver] = useState(false)
  const [keyboardFocus, setKeyboardFocus] = useState(false)
  const caption = idleCaption(track, pointerOver || keyboardFocus)
  const musicReady = Boolean(track?.title?.trim()) && track?.isPlaying === true

  return (
    <div className="record-button-stack flex flex-col items-center gap-5 pt-1">
      {/* Record button — vinyl disc or cassette, per the Settings choice */}
      <div className="flex items-center justify-center">
        <button
          ref={mainButton}
          className={cn(
            'group relative cursor-pointer',
            isCassette
              // min-w: the cassette never draws smaller than 160px, so the deck key's word stays readable
              ? 'record-button-cassette w-40 min-w-40 aspect-112/72 rounded-xl'
              : 'record-button-disc w-28 h-28 rounded-full',
            'transition-all duration-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-zinc-900',
            live
              ? 'focus-visible:ring-[var(--rec-500)] motion-reduce:shadow-[0_0_0_4px_color-mix(in_srgb,var(--rec-500)_35%,transparent)]'
              : cn(
                  'focus-visible:ring-[var(--color-amber-500)]',
                  isCassette
                    // The sidebar clips to its own width and a hovered cassette nearly fills it, so a wide
                    // glow was cut off at both sides and read as a hard-edged smudge. A small lift
                    // (1.05, not 1.08) with a tight contact shadow under it, inset from the sides by the
                    // negative spread, stays inside and matches the cassette's rectangular shape.
                    ? 'hover:scale-[1.05] hover:shadow-[0_12px_14px_-10px_rgba(0,0,0,0.4)] active:scale-[1.01]'
                    : 'hover:scale-[1.08] hover:shadow-[0_0_40px_color-mix(in_srgb,var(--color-amber-500)_50%,transparent)] active:scale-[1.02]'
                )
          )}
          onClick={isRecording ? onStop : onStart}
          onMouseEnter={() => setPointerOver(true)}
          onMouseLeave={() => setPointerOver(false)}
          onFocus={(e) => setKeyboardFocus(e.currentTarget.matches(':focus-visible'))}
          onBlur={() => setKeyboardFocus(false)}
          aria-label={
            waiting || armed || paused ? 'Stop recording now' : isRecording ? 'Stop recording after this song' : 'Start recording'
          }
          title={
            waiting
              ? 'Click again to stop right away'
              : armed || paused
                ? 'Click to stop. No song is being recorded right now'
                : isRecording
                ? 'Click to stop after this song. Click twice to stop right away'
                : 'Click to start recording'
          }
        >
          {/* Recording pulse. Its own layer, animated with transform/opacity only (see
              record-halo in index.css); under reduced motion it's hidden and the button
              itself shows a static ring instead. */}
          {live && (
            <span
              aria-hidden="true"
              className={cn(
                'pointer-events-none absolute inset-0 rounded-[inherit] will-change-[transform,opacity]',
                'shadow-[0_0_0_2px_color-mix(in_srgb,var(--rec-500)_50%,transparent)]',
                'motion-safe:animate-[record-halo_3.2s_ease-in-out_infinite] motion-reduce:hidden',
                isCassette ? '[--halo-grow:1.07]' : '[--halo-grow:1.09]'
              )}
            />
          )}
          {isCassette ? <TapeCassette isRecording={live} paused={paused} elapsed={elapsed} ready={musicReady || armed || paused} /> : <VinylDisc isRecording={live} paused={paused} />}
          {/* Icon floats over the center — stop when recording, start when idle.
              On the cassette it becomes a deck key set into the bottom trapezoid,
              clear of the reels; on the vinyl it sits on the center label (a play
              triangle there). The cassette key says ● REC, not ▶: right under Now
              Playing a triangle reads as "play the song", and REC is what a deck's
              record key says. The dot stays deck ink, not red — the LED is the only red light. */}
          <div
            className={cn(
              'absolute inset-0 flex items-center justify-center pointer-events-none',
              isCassette && 'translate-y-[33%]'
            )}
          >
            {isCassette ? (
              <span
                className={cn(
                  'record-button-key flex items-center justify-center gap-1 w-12 h-5 rounded-[5px] bg-[var(--cassette-key)]',
                  'text-[0.65625rem] font-bold uppercase tracking-wide leading-none text-[var(--cassette-deck)]',
                  'shadow-[0_2px_0_rgba(0,0,0,0.5),inset_0_1px_0_rgba(255,255,255,0.55)]',
                  'transition-[transform,background-color,box-shadow] duration-150',
                  'group-hover:bg-[var(--cassette-key-hover)] group-active:translate-y-0.5 group-active:shadow-[0_0_0_rgba(0,0,0,0.5),inset_0_1px_0_rgba(255,255,255,0.55)]',
                  // A soft pulse says "press me" — a few times, then it stops. It must NOT run
                  // forever: an endless box-shadow animation forces a repaint on every screen
                  // refresh and measured ~3.2 % CPU while the app sat idle (0.05 % without it).
                  // It also stops on hover (you found it) and never runs under reduced motion;
                  // the word on the key is the permanent cue.
                  !isRecording && 'motion-safe:animate-[key-nudge_2.6s_ease-in-out_3] group-hover:animate-none'
                )}
              >
                {isRecording
                  ? <Square className="w-2.5 h-2.5 fill-[var(--cassette-deck)] text-[var(--cassette-deck)]" />
                  : <Circle className="w-2.5 h-2.5 fill-[var(--cassette-deck)] text-[var(--cassette-deck)]" />
                }
                {/* aria-hidden: the button's own aria-label already names the action */}
                <span aria-hidden="true">{waiting ? 'Now' : isRecording ? 'Stop' : 'Rec'}</span>
              </span>
            ) : isRecording ? (
              <Square className="w-5 h-5 fill-white text-white drop-shadow" />
            ) : (
              <Play className="w-5 h-5 fill-white text-white drop-shadow translate-x-0.5 opacity-80 group-hover:opacity-100 transition-opacity duration-200" />
            )}
          </div>
        </button>
      </div>

      {/* Status, with the recorded time when there is no timeline. One height for all states (the
          cassette's counter block is the tallest, 58.5px), so starting or stopping a recording doesn't nudge what's below. */}
      <div className="min-h-[3.75rem] text-center">
        {armed ? (
          <PhasePanel phase={phase} onChoose={onChooseMidSong} />
        ) : paused ? (
          <>
            <p role="status" className="text-xs font-semibold uppercase tracking-widest text-[var(--color-amber-400)]">
              {caption.status}
            </p>
            <p className="mt-0.5 min-h-[3em] text-[11px] text-zinc-500 tracking-wide">
              Records when music plays
            </p>
          </>
        ) : isRecording ? (
          <>
            <RecordedTime seconds={elapsed} isCassette={isCassette} />
            {/* A live region, so the change to "Stops after song" is read out. Same one line and
                height as "Recording", so the layout below doesn't move. */}
            <p
              role="status"
              className="text-[11px] text-[var(--rec-500)]/90 mt-1 flex items-center gap-1.5 justify-center uppercase tracking-widest"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-[var(--rec-500)] motion-safe:animate-[rec-blink_3.2s_ease-in-out_infinite] inline-block" />
              {waiting ? 'Stops after song' : 'Recording'}
            </p>
          </>
        ) : (
          <>
            {/* The status line is the live region (read out when music starts/stops); the detail
                line below it is only the hover hint (or the "play something" nudge), so it isn't
                announced as you move the pointer around. The span is keyed so each change fades
                in. The detail line keeps its height when empty so the layout doesn't jump. */}
            <p
              role="status"
              className={cn(
                'text-xs font-semibold uppercase tracking-widest transition-colors duration-300',
                musicReady ? 'text-[var(--color-amber-400)]' : 'text-zinc-400'
              )}
            >
              <span key={caption.status} className="inline-block motion-safe:animate-[on-air-in_0.18s_ease_forwards]">
                {caption.status}
              </span>
            </p>
            {/* min-h-[3em] = two lines of this 11px / 1.5 text. Every hint fits in two lines at the
                sidebar width, and reserving both keeps the block the same height whether or not a
                hint is showing, so hovering the button never pushes what's below it. */}
            <p className="mt-0.5 min-h-[3em] text-[11px] text-zinc-500 uppercase tracking-widest">
              <span key={caption.detail} className="inline-block motion-safe:animate-[on-air-in_0.18s_ease_forwards]">
                {caption.detail}
              </span>
            </p>
          </>
        )}
      </div>

    </div>
  )
}

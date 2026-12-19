import { useCallback, useRef, useState } from 'react'
import { Download, RefreshCw } from 'lucide-react'
import { Button } from './ui/button'
import { formatBytes } from './UpdateSection'
import { useAppVersion, useUpdates } from '../hooks/useIpc'
import { useInstallUpdate } from '../hooks/useInstallUpdate'
import { useFocusTrap } from '../lib/focusTrap'
import { parseReleaseNotes, type NoteSpan } from '../lib/releaseNotes'
import type { UpdateState } from '../types'

/** The version the user last chose "Later" for. That version's prompt is not shown again on its own. */
export const UPDATE_PROMPT_DISMISSED_KEY = 'autotape-update-prompt-dismissed'

function readDismissed(): string | null {
  try {
    return localStorage.getItem(UPDATE_PROMPT_DISMISSED_KEY)
  } catch {
    return null
  }
}

function writeDismissed(version: string): void {
  try {
    localStorage.setItem(UPDATE_PROMPT_DISMISSED_KEY, version)
  } catch {
    // Storage can be off; the prompt then shows again next start, which is harmless.
  }
}

/**
 * Tells the user a new version exists and what is in it, and carries them through download and
 * restart. It opens by itself only for a new version that was found and not yet dealt with. Once
 * the user acts in it, it follows that update until it is installed or fails, or until they close it
 * ("Later" means leave me alone: a download that finishes afterwards waits in Settings).
 *
 * Robustness / pitfalls guarded against:
 * - Interrupting a recording or another dialog: `suppressed` hides the prompt (nothing is lost, it
 *   shows when the window is free again). Restart also refuses while a song is being saved.
 * - Nagging: "Later", Escape and a click outside remember the version, so the same version never
 *   opens the prompt on its own again; Settings → Updates still offers it.
 * - A download the user started from Settings: the prompt does not pop up over it, because it only
 *   follows updates the user acted on inside the prompt.
 * - A failed download or install after the user acted here: the dialog stays and shows the error with
 *   "Try again", instead of closing silently.
 * - A different version showing up while the user is engaged with one (a later check finds a newer
 *   release): the engagement is dropped and the prompt treats it as a new update. The title, size,
 *   notes and what "Later" remembers always belong to the version the state is about.
 * - Notes lost on the way (the "downloading" and "error" states carry none): they are kept here, per
 *   version, so the dialog can close and open again without losing them.
 * - A second click on Download or Restart: Download is ignored by the main process while a download
 *   runs; Restart is guarded by useInstallUpdate.
 */
export function UpdatePrompt({ suppressed }: { suppressed: boolean }) {
  const { state } = useUpdates()
  const [dismissed, setDismissed] = useState<string | null>(readDismissed)
  // The version the user acted on inside the prompt; null until they do.
  const [engaged, setEngaged] = useState<string | null>(null)

  const stateVersion = state && 'version' in state ? state.version : null
  // Engagement with an older version does not carry over to a different one.
  const activeEngaged = engaged !== null && stateVersion !== null && stateVersion !== engaged ? null : engaged
  const version = stateVersion ?? activeEngaged

  // The notes arrive with "available" and "ready" but not with "downloading" or "error"; keep them.
  const incoming = state?.kind === 'available' || state?.kind === 'ready' ? state.notes : undefined
  const [kept, setKept] = useState<{ version: string; notes: string } | null>(null)
  if (incoming !== undefined && version && (kept?.version !== version || kept.notes !== incoming)) {
    setKept({ version, notes: incoming })
  }
  const notes = incoming ?? (kept && kept.version === version ? kept.notes : undefined)

  const close = useCallback(() => {
    if (version) {
      writeDismissed(version)
      setDismissed(version)
    }
    setEngaged(null)
  }, [version])

  if (!state || suppressed || !version) return null
  const followsEngaged =
    activeEngaged !== null &&
    (state.kind === 'downloading' || state.kind === 'ready' || state.kind === 'installing'
      ? state.version === activeEngaged
      : state.kind === 'error' && state.during !== 'check')
  const opensByItself = state.kind === 'available' && state.version !== dismissed
  if (!opensByItself && !followsEngaged) return null

  return (
    <UpdateDialog
      key={version}
      state={state}
      version={version}
      notes={notes}
      onClose={close}
      onEngage={() => setEngaged(version)}
    />
  )
}

function Spans({ spans }: { spans: NoteSpan[] }) {
  return (
    <>
      {spans.map((s, i) =>
        s.code ? (
          <code key={i} className="rounded bg-zinc-800 px-1 py-px font-mono text-[0.6875rem] text-zinc-300">
            {s.text}
          </code>
        ) : s.bold ? (
          <strong key={i} className="font-medium text-zinc-100">
            {s.text}
          </strong>
        ) : (
          <span key={i}>{s.text}</span>
        )
      )}
    </>
  )
}

/** The release notes as headings and a list. Every piece is text, never HTML (see lib/releaseNotes). */
export function ReleaseNotesView({ notes }: { notes: string }) {
  const blocks = parseReleaseNotes(notes)
  return (
    <div className="flex flex-col gap-1.5">
      {blocks.map((block, i) => {
        if (block.kind === 'heading') {
          return (
            <h4
              key={i}
              className="mt-2 text-[0.65625rem] font-semibold uppercase tracking-widest text-zinc-500 first:mt-0"
            >
              {block.text}
            </h4>
          )
        }
        if (block.kind === 'item') {
          return (
            <p key={i} className="flex gap-2 text-xs leading-relaxed text-zinc-400">
              <span aria-hidden className="mt-[0.45rem] h-1 w-1 shrink-0 rounded-full bg-zinc-600" />
              <span className="min-w-0">
                <Spans spans={block.spans} />
              </span>
            </p>
          )
        }
        return (
          <p key={i} className="text-xs leading-relaxed text-zinc-400">
            <Spans spans={block.spans} />
          </p>
        )
      })}
    </div>
  )
}

function titleFor(state: UpdateState, version: string): string {
  switch (state.kind) {
    case 'downloading':
      return `Downloading version ${version}`
    case 'ready':
      return `Version ${version} is ready`
    case 'installing':
      return `Restarting to install version ${version}`
    case 'error':
      return `Couldn’t ${state.during === 'install' ? 'install' : 'download'} version ${version}`
    default:
      return `Version ${version} is available`
  }
}

function UpdateDialog({
  state,
  version,
  notes,
  onClose,
  onEngage
}: {
  state: UpdateState
  version: string
  notes: string | undefined
  onClose: () => void
  onEngage: () => void
}) {
  const dialogRef = useRef<HTMLDivElement>(null)
  // The buttons change as the update moves on, so focus is placed again at each step.
  useFocusTrap(dialogRef, { onEscape: onClose, refocusKey: state.kind })
  const current = useAppVersion()
  const { install, busy: installBusy, note: installNote } = useInstallUpdate()
  const [downloadNote, setDownloadNote] = useState<string | null>(null)

  const size = state.kind === 'available' ? formatBytes(state.sizeBytes) : ''
  const facts = [current ? `You have ${current}` : '', size ? `${size} to download` : ''].filter(Boolean).join(' · ')

  // A rejected call (the main process threw) is shown instead of leaving a button that seems dead.
  function download() {
    onEngage()
    setDownloadNote(null)
    window.electronAPI.downloadUpdate().catch(() => setDownloadNote('Couldn’t start the download. Try again.'))
  }
  function restart() {
    onEngage()
    void install()
  }

  const primary: { label: string; run: () => void; disabled?: boolean; spin?: boolean } | null = (() => {
    switch (state.kind) {
      case 'available':
        return { label: 'Download', run: download }
      case 'downloading':
        return { label: 'Downloading…', run: () => {}, disabled: true, spin: true }
      case 'ready':
        return { label: 'Restart to update', run: restart, disabled: installBusy }
      case 'installing':
        return { label: 'Restarting…', run: () => {}, disabled: true, spin: true }
      case 'error':
        return state.during === 'install'
          ? { label: 'Try again', run: restart, disabled: installBusy }
          : { label: 'Try again', run: download }
      default:
        return null
    }
  })()

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="update-prompt-title"
      tabIndex={-1}
      className="fixed inset-0 z-50 flex items-center justify-center outline-none"
    >
      {/* Backdrop: a click counts as "Later" */}
      <div className="absolute inset-0 bg-zinc-950/60 backdrop-blur-sm" onClick={onClose} />

      <div className="relative z-10 flex w-[26rem] max-w-[calc(100vw-2rem)] flex-col gap-4 rounded-xl border border-zinc-700 bg-zinc-900 p-6 shadow-2xl animate-[on-air-in_0.18s_ease_forwards]">
        <div className="flex items-start gap-3">
          <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-amber-500/15 ring-1 ring-amber-500/30">
            <Download className="h-5 w-5 text-amber-400" />
          </span>
          <div className="min-w-0">
            <p id="update-prompt-title" className="text-sm font-semibold text-zinc-100">
              {titleFor(state, version)}
            </p>
            {facts && <p className="mt-1 text-xs text-zinc-500">{facts}</p>}
          </div>
        </div>

        {state.kind === 'downloading' && (
          <div
            role="progressbar"
            aria-label="Download progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={state.percent}
            className="h-1.5 overflow-hidden rounded-full bg-zinc-800"
          >
            <div className="h-full bg-emerald-600" style={{ width: `${state.percent}%` }} />
          </div>
        )}

        {state.kind === 'error' && (
          <p role="alert" className="text-xs text-[var(--rec-500)]">
            {state.message}
          </p>
        )}

        <section aria-label="What’s new" className="flex flex-col gap-2">
          <h3 className="text-[0.65625rem] font-semibold uppercase tracking-widest text-zinc-500 select-none">
            What’s new
          </h3>
          <div
            tabIndex={0}
            className="max-h-60 overflow-y-auto rounded-md border border-zinc-800 bg-zinc-950/40 p-3 select-text focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            {notes ? (
              <ReleaseNotesView notes={notes} />
            ) : (
              <p className="text-xs text-zinc-500">No release notes were published for this version.</p>
            )}
          </div>
        </section>

        {(installNote ?? downloadNote) && (
          <p role="alert" className="text-xs text-[var(--rec-500)]">
            {installNote ?? downloadNote}
          </p>
        )}

        <div className="flex items-center justify-between gap-3">
          <p className="text-xs text-zinc-500">You can also update from Settings.</p>
          <div className="flex shrink-0 items-center gap-2">
            {state.kind !== 'installing' && (
              <Button variant="ghost" size="sm" onClick={onClose}>
                {state.kind === 'error' ? 'Close' : 'Later'}
              </Button>
            )}
            {primary && (
              <Button variant="rust" size="sm" disabled={primary.disabled} onClick={primary.run}>
                {primary.spin && <RefreshCw className="h-3.5 w-3.5 animate-spin" />}
                {primary.label}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

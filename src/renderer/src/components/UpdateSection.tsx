import { useRef, useState } from 'react'
import { Download, RefreshCw } from 'lucide-react'
import { Button } from './ui/button'
import { Label } from './ui/label'
import { Switch } from './ui/switch'
import { useUpdates } from '../hooks/useIpc'
import type { UpdateOutcome, UpdateState } from '../types'

/** "152.3 MB", "820 KB": a size a person can read at a glance. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

function outcomeText(outcome: UpdateOutcome | null): string | null {
  if (!outcome) return null
  return outcome.kind === 'updated'
    ? `Updated to v${outcome.to}.`
    : `The update to v${outcome.to} didn’t install. You’re still on v${outcome.from}.`
}

function statusText(state: UpdateState): string {
  switch (state.kind) {
    case 'unsupported':
      return state.reason
    case 'idle':
      return state.lastCheckedAt === null
        ? 'Not checked yet.'
        : `Last checked at ${new Date(state.lastCheckedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`
    case 'checking':
      return 'Checking for updates…'
    case 'up-to-date':
      return 'You have the latest version.'
    case 'available': {
      const size = formatBytes(state.sizeBytes)
      return `Version ${state.version} is available${size ? ` (${size} to download)` : ''}.`
    }
    case 'downloading':
      return `Downloading version ${state.version}… ${state.percent}%`
    case 'ready':
      return `Version ${state.version} is ready. Restart to update installs it.`
    case 'installing':
      return `Restarting to install version ${state.version}…`
    case 'error':
      return state.message
  }
}

/**
 * Settings → Updates: what the updater is doing, the button for the next step, and the switch for
 * checking in the background. All state comes from the main process; this only starts steps.
 */
export function UpdateSection({
  autoCheck,
  onAutoCheckChange
}: {
  autoCheck: boolean
  onAutoCheckChange: (value: boolean) => void
}) {
  const { state, outcome } = useUpdates()
  // Why the last "Restart to update" did nothing, so the user knows what to do.
  const [installNote, setInstallNote] = useState<string | null>(null)
  // True from the click until the main process has answered. The ref blocks a second click that lands
  // before the next render; the state disables the button so the user can see it was taken.
  const installPending = useRef(false)
  const [installBusy, setInstallBusy] = useState(false)

  async function install() {
    if (installPending.current) return
    installPending.current = true
    setInstallBusy(true)
    setInstallNote(null)
    try {
      const result = await window.electronAPI.installUpdate()
      if (result === 'busy') setInstallNote('Stop recording and wait for saving to finish, then try again.')
      else if (result === 'not-ready') setInstallNote('The update isn’t ready yet.')
    } catch {
      setInstallNote('Couldn’t start the update. Try again.')
    } finally {
      installPending.current = false
      setInstallBusy(false)
    }
  }

  const action: { label: string; run: () => void; disabled?: boolean } | null = (() => {
    if (!state) return null
    switch (state.kind) {
      case 'unsupported':
      case 'installing':
        return null
      case 'available':
        return { label: 'Download', run: () => void window.electronAPI.downloadUpdate() }
      case 'downloading':
        return { label: 'Downloading…', run: () => {}, disabled: true }
      case 'checking':
        return { label: 'Checking…', run: () => {}, disabled: true }
      case 'ready':
        return { label: 'Restart to update', run: () => void install(), disabled: installBusy }
      case 'error':
        if (state.during === 'download') return { label: 'Try again', run: () => void window.electronAPI.downloadUpdate() }
        if (state.during === 'install') return { label: 'Try again', run: () => void install(), disabled: installBusy }
        return { label: 'Check again', run: () => void window.electronAPI.checkForUpdates() }
      default:
        return { label: 'Check for updates', run: () => void window.electronAPI.checkForUpdates() }
    }
  })()

  const note = outcomeText(outcome)
  const isError = state?.kind === 'error' || outcome?.kind === 'failed'

  return (
    <div className="flex flex-col gap-3">
      <h3 className="flex items-center gap-1.5 text-[0.65625rem] font-semibold uppercase tracking-widest select-none text-zinc-500">
        <Download className="w-3.5 h-3.5" />
        Updates
      </h3>

      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <p role="status" aria-live="polite" className="min-h-5 text-sm text-zinc-300 select-text">
            {state ? statusText(state) : ''}
          </p>
          {state?.kind === 'downloading' && (
            <div
              role="progressbar"
              aria-label="Download progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={state.percent}
              className="h-1.5 w-48 overflow-hidden rounded-full bg-zinc-800"
            >
              <div className="h-full bg-emerald-600" style={{ width: `${state.percent}%` }} />
            </div>
          )}
        </div>
        {action && (
          <Button variant="outline" size="sm" className="shrink-0" disabled={action.disabled} onClick={action.run}>
            {(state?.kind === 'checking' || state?.kind === 'downloading') && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
            {action.label}
          </Button>
        )}
      </div>

      {installNote && (
        <p role="alert" className="text-xs text-[var(--rec-500)]">
          {installNote}
        </p>
      )}
      {note && (
        <p role={isError ? 'alert' : 'status'} className={`text-xs ${isError ? 'text-[var(--rec-500)]' : 'text-zinc-500'}`}>
          {note}
        </p>
      )}

      {state && state.kind !== 'unsupported' && (
        <div className="flex items-center justify-between gap-3">
          <div className="flex flex-col gap-0.5">
            <Label htmlFor="auto-check-updates">Check for updates automatically</Label>
            <p className="text-xs text-zinc-500">
              Looks for a new version when Autotape starts and every few hours. Each check contacts GitHub, which sees
              your IP address. Nothing is downloaded until you ask for it.
            </p>
          </div>
          <Switch id="auto-check-updates" checked={autoCheck} onCheckedChange={onAutoCheckChange} />
        </div>
      )}
    </div>
  )
}

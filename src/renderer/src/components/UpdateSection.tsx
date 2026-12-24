import { RefreshCw } from 'lucide-react'
import { Button } from './ui/button'
import { Label } from './ui/label'
import { Switch } from './ui/switch'
import { useUpdates } from '../hooks/useIpc'
import { useInstallUpdate } from '../hooks/useInstallUpdate'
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
 * The update rows of Settings → App: what the updater is doing, the button for the next step, and the switch for
 * checking in the background. All state comes from the main process; this only starts steps.
 */
export function UpdateSection({
  appVersion,
  autoCheck,
  onAutoCheckChange
}: {
  appVersion?: string | null
  autoCheck: boolean
  onAutoCheckChange: (value: boolean) => void
}) {
  const { state, outcome } = useUpdates()
  // Why the last "Restart to update" did nothing, so the user knows what to do.
  const { install, busy: installBusy, note: installNote } = useInstallUpdate()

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
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <p role="status" aria-live="polite" className="min-h-5 text-[0.8125rem] font-semibold leading-snug text-zinc-100 select-text">
            {state ? statusText(state) : ''}
          </p>
          <p className="text-xs leading-4 text-zinc-500 select-text">
            Autotape 3000{appVersion ? ` v${appVersion}` : ''}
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
              <div className="h-full bg-amber-400" style={{ width: `${state.percent}%` }} />
            </div>
          )}
        </div>
        {action && (
          <Button variant="outline" className="shrink-0 border-field-edge" disabled={action.disabled} onClick={action.run}>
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
        <div className="flex items-center justify-between gap-6">
          <div className="flex flex-col gap-0.5">
            <Label htmlFor="auto-check-updates">Check for updates automatically</Label>
            <p id="auto-check-updates-help" className="text-xs leading-4 text-zinc-500">
              Looks for a new version when Autotape starts and every few hours. Each check contacts GitHub, which sees
              your IP address. Nothing is downloaded until you ask for it.
            </p>
          </div>
          <Switch id="auto-check-updates" aria-describedby="auto-check-updates-help" checked={autoCheck} onCheckedChange={onAutoCheckChange} />
        </div>
      )}
    </div>
  )
}

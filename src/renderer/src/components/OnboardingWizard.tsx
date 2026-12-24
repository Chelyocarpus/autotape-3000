import { useState, useEffect, useCallback, useRef } from 'react'
import type { ComponentType } from 'react'
import {
  Loader2,
  FolderOpen,
  ChevronRight,
  ChevronLeft,
  Check,
  Mic2,
  Disc,
  ExternalLink,
  AlertTriangle,
  X,
} from 'lucide-react'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Select, SelectContent, SelectTrigger, SelectValue } from './ui/select'
import { cn } from '../lib/utils'
import { AUTO_DEVICE_ID, isRecommendedDevice } from '../lib/audioDevice'
import { isAbsoluteWindowsPath } from '../../../shared/paths'
import { useFocusTrap } from '../lib/focusTrap'
import { DeviceSelectItems } from './DeviceSelectItems'
import { useSettings, useAudioDevices } from '../hooks/useIpc'
import type { AudioDevice, UserSettings } from '../types'

export const ONBOARDING_KEY = 'autotape-onboarding-done'

const STEP_LABELS = ['Welcome', 'Audio Device', 'Save To'] as const

// ─── Root wizard ──────────────────────────────────────────────────────────────

export function OnboardingWizard({
  onComplete,
  onCancel
}: {
  onComplete: () => void
  /** Omit to suppress the close affordance entirely — reserved for true first-run, where setup can't be skipped. */
  onCancel?: () => void
}) {
  const [step, setStep] = useState(0)
  const { settings, save, loadError, retry } = useSettings()
  const devices = useAudioDevices()
  const dialogRef = useRef<HTMLDivElement>(null)

  const handleComplete = useCallback(() => {
    localStorage.setItem(ONBOARDING_KEY, '1')
    onComplete()
  }, [onComplete])

  // Each step swaps in different focusable content, so re-run initial focus
  // whenever the step changes — the previous target no longer exists once
  // the step body swaps.
  useFocusTrap(dialogRef, { onEscape: onCancel, refocusKey: step })

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label="First-time setup"
      tabIndex={-1}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm outline-none"
    >
      <div
        className="w-115 rounded-2xl overflow-hidden flex flex-col wizard-card animate-[on-air-in_0.25s_ease_forwards]"
      >
        {/* Step indicator header */}
        <div
          className="px-7 pt-5 pb-4 flex items-center gap-2 bg-zinc-950 border-b border-zinc-800"
        >
          {STEP_LABELS.map((label, i) => (
            <div key={label} className="flex items-center gap-2">
              <div className="flex items-center gap-1.5">
                <div
                  className={cn(
                    'transition-all duration-300 rounded-full',
                    i < step
                      ? 'w-2 h-2 bg-amber-500'
                      : i === step
                        ? 'w-2.5 h-2.5 bg-amber-400 shadow-[0_0_6px_color-mix(in_srgb,var(--color-amber-400)_33%,transparent)]'
                        : 'w-2 h-2 bg-zinc-700'
                  )}
                />
                <span
                  className={cn(
                    'text-[11px] font-semibold tracking-wider uppercase transition-colors duration-200',
                    i === step ? 'text-zinc-300' : 'text-zinc-500'
                  )}
                >
                  {label}
                </span>
              </div>
              {i < STEP_LABELS.length - 1 && (
                <div
                  className={cn(
                    'h-px w-6 transition-all duration-500',
                    i < step ? 'bg-amber-700' : 'bg-zinc-800'
                  )}
                />
              )}
            </div>
          ))}
          {onCancel && (
            <button
              className="ml-auto text-zinc-500 hover:text-zinc-300 transition-colors"
              onClick={onCancel}
              aria-label="Close"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* Step body */}
        <div className="px-7 py-6 flex flex-col gap-4 min-h-75 bg-zinc-900">
          {step === 0 && <WelcomeStep onNext={() => setStep(1)} />}
          {step === 1 && (
            <DeviceStep
              devices={devices}
              settings={settings}
              save={save}
              loadError={loadError}
              onRetry={retry}
              onNext={() => setStep(2)}
              onBack={() => setStep(0)}
            />
          )}
          {step === 2 && (
            <OutputStep
              settings={settings}
              save={save}
              loadError={loadError}
              onRetry={retry}
              onComplete={handleComplete}
              onBack={() => setStep(1)}
            />
          )}
        </div>
      </div>
    </div>
  )
}

// ─── Step 1: Welcome ──────────────────────────────────────────────────────────

function WelcomeStep({ onNext }: { onNext: () => void }) {
  return (
    <div className="flex flex-col flex-1 gap-6">
      <div className="flex flex-col gap-3 flex-1">
        <div className="flex items-center gap-3">
          <div
            className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0 bg-zinc-800 border border-zinc-700"
          >
            <Disc className="w-5 h-5 text-amber-400" />
          </div>
          <div>
            <h1 className="text-base font-semibold text-zinc-100">Welcome to Autotape 3000</h1>
            <p className="text-xs text-zinc-500">Let's get you set up in 3 steps.</p>
          </div>
        </div>

        <div
          className="rounded-xl p-4 flex flex-col gap-2.5 mt-1 bg-zinc-800 border border-zinc-700"
        >
          {[
            { icon: Mic2, label: 'Choose your audio capture device' },
            { icon: FolderOpen, label: 'Set your recordings folder' },
          ].map(({ icon: Icon, label }) => (
            <div key={label} className="flex items-center gap-2.5 text-sm text-zinc-400">
              <Icon className="w-3.5 h-3.5 text-amber-500 shrink-0" />
              {label}
            </div>
          ))}
        </div>

        <p className="text-xs text-zinc-500 leading-relaxed px-0.5 mt-auto">
          Autotape records audio playing through your PC and splits it into individual tracks.
          Track metadata and album art are embedded when the source app reports them.
        </p>
      </div>

      <div className="flex justify-end">
        <Button onClick={onNext} size="sm" className="gap-1.5">
          Get started
          <ChevronRight className="w-3.5 h-3.5" />
        </Button>
      </div>
    </div>
  )
}

// ─── Step 2: Audio device ─────────────────────────────────────────────────────

interface DeviceStepProps {
  devices: AudioDevice[]
  settings: UserSettings | null
  save: (s: UserSettings) => Promise<void>
  loadError: boolean
  onRetry: () => void
  onNext: () => void
  onBack: () => void
}

/**
 * What a step needs to say about saving: settings that never loaded (nothing can be saved, and
 * guessing defaults could overwrite the user's real ones) or a save that failed.
 */
function SaveStatus({
  settingsReady,
  loadError,
  onRetry,
  saveFailed
}: {
  settingsReady: boolean
  loadError: boolean
  onRetry: () => void
  saveFailed: boolean
}) {
  if (!settingsReady) {
    return loadError ? (
      <div role="alert" className="flex items-center gap-2 text-xs text-[var(--rec-500)]">
        Couldn&rsquo;t load your settings.
        <Button variant="outline" size="sm" onClick={onRetry}>
          Try again
        </Button>
      </div>
    ) : (
      <div className="flex items-center gap-2 text-xs text-zinc-500">
        <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-500" />
        Loading your settings…
      </div>
    )
  }
  if (saveFailed) {
    return (
      <p role="alert" className="text-xs text-[var(--rec-500)]">
        Couldn&rsquo;t save. Check the details and try again.
      </p>
    )
  }
  return null
}

function DeviceStep({ devices, settings, save, loadError, onRetry, onNext, onBack }: DeviceStepProps) {
  const [selectedId, setSelectedId] = useState<string>(() => settings?.deviceId ?? 'default')
  const [saving, setSaving] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)

  // When settings load, seed the selection (keep 'default' if nothing else is set)
  useEffect(() => {
    if (settings?.deviceId && !selectedId) {
      setSelectedId(settings.deviceId)
    }
  }, [settings, selectedId])

  const loopbackDevices = devices.filter(isRecommendedDevice)
  // Set when the list is not the whole list, so nothing can be said about a missing cable.
  const listing = devices.find((d) => d.id === AUTO_DEVICE_ID)?.listing
  const selectedDevice = devices.find((d) => d.id === selectedId)

  /**
   * Robustness / pitfalls guarded against:
   * - Moving on without saving: the step only advances after the save resolves; with no settings
   *   loaded, or a rejected save, it stays put and says so (the button is also off meanwhile).
   * - A second click during the save: ignored while one is running.
   */
  const handleContinue = async () => {
    if (!settings || !selectedId || saving) return
    setSaving(true)
    setSaveFailed(false)
    try {
      await save({ ...settings, deviceId: selectedId })
      onNext()
    } catch {
      setSaveFailed(true)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-col flex-1 gap-5">
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <Mic2 className="w-4 h-4 text-amber-400 shrink-0" />
          <h2 className="text-sm font-semibold text-zinc-100">Audio Capture Device</h2>
        </div>
        <p className="text-xs text-zinc-500 leading-relaxed">
          Choose the device to record from. It has to be one that carries your music, such as a virtual
          cable or "Stereo Mix"; a microphone won't work. "Automatic" picks a virtual cable or Stereo Mix
          if it finds one, otherwise the first device Windows lists.
        </p>
      </div>

      {devices.length === 0 ? (
        <div className="flex items-center gap-2 text-xs text-zinc-500">
          <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-500" />
          Loading devices…
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {loopbackDevices.length === 0 && (
            <div className="flex items-start gap-2 rounded-md border border-amber-700/40 bg-amber-950/30 px-3 py-2 text-xs text-amber-300">
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              {listing ? (
                <span>
                  {listing === 'failed'
                    ? 'Autotape couldn’t read your audio devices.'
                    : 'The device search was cut short, so a virtual audio cable may be missing from this list.'}{' '}
                  You can continue with Automatic and check your device in Settings later.
                </span>
              ) : (
                <span>
                  No virtual audio cable detected, so every device below captures all system audio,
                  not just your music. For isolated captures, install one like{' '}
                  <a
                    href="https://vb-audio.com/Cable/"
                    target="_blank"
                    rel="noreferrer"
                    className="underline hover:text-amber-200"
                  >
                    VB-Audio Virtual Cable
                  </a>
                  , route your player through it, then pick it below — or continue with a device now
                  and revisit this in Settings later.
                </span>
              )}
            </div>
          )}

          <Select value={selectedId} onValueChange={setSelectedId}>
            <SelectTrigger>
              <SelectValue placeholder="Select a capture device…" />
            </SelectTrigger>
            <SelectContent>
              <DeviceSelectItems devices={devices} />
            </SelectContent>
          </Select>

          {/* Automatic already prefers a virtual cable when one exists (and one does, here). */}
          {loopbackDevices.length > 0 && selectedDevice && selectedId !== AUTO_DEVICE_ID && !isRecommendedDevice(selectedDevice) && (
            <p className="text-[11px] text-zinc-500 leading-relaxed">
              For best results, route your music player through a virtual cable (e.g. VB-Audio) so
              only music is captured, not all system audio.
            </p>
          )}
        </div>
      )}

      <SaveStatus settingsReady={settings !== null} loadError={loadError} onRetry={onRetry} saveFailed={saveFailed} />

      <NavRow
        onBack={onBack}
        onNext={handleContinue}
        nextDisabled={!selectedId || !settings || saving}
        nextLabel="Continue"
      />
    </div>
  )
}

// ─── Step 4: Output folder ────────────────────────────────────────────────────

interface OutputStepProps {
  settings: UserSettings | null
  save: (s: UserSettings) => Promise<void>
  loadError: boolean
  onRetry: () => void
  onComplete: () => void
  onBack: () => void
}

function OutputStep({ settings, save, loadError, onRetry, onComplete, onBack }: OutputStepProps) {
  const [dir, setDir] = useState<string>(() => settings?.outputDir ?? '')
  const [saving, setSaving] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)

  useEffect(() => {
    if (settings?.outputDir && !dir) {
      setDir(settings.outputDir)
    }
  }, [settings, dir])

  const pickFolder = async () => {
    const picked = await window.electronAPI.pickOutputDir()
    if (picked) setDir(picked)
  }

  /**
   * Robustness / pitfalls guarded against:
   * - Finishing setup without saving: onComplete() (which marks first-run setup as done, so the
   *   wizard never returns) only runs after the save resolves. With no settings loaded, or a
   *   rejected save, the wizard stays open and says so, so the chosen folder isn't silently lost.
   * - A second click during the save: ignored while one is running.
   */
  const handleComplete = async () => {
    if (!settings || saving) return
    setSaving(true)
    setSaveFailed(false)
    try {
      await save({ ...settings, outputDir: dir })
      onComplete()
    } catch {
      setSaveFailed(true)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-col flex-1 gap-5">
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <FolderOpen className="w-4 h-4 text-amber-400 shrink-0" />
          <h2 className="text-sm font-semibold text-zinc-100">Save Location</h2>
        </div>
        <p className="text-xs text-zinc-500 leading-relaxed">
          Recordings will be saved here with artist and track name as the file name.
        </p>
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex gap-2">
          <Input
            value={dir}
            onChange={(e) => setDir(e.target.value)}
            className="flex-1 font-mono text-xs select-text"
            spellCheck={false}
          />
          <Button variant="outline" size="icon" onClick={pickFolder} aria-label="Browse…">
            <FolderOpen className="w-4 h-4" />
          </Button>
        </div>
        {dir.trim() !== '' && !isAbsoluteWindowsPath(dir.trim()) && (
          <p role="alert" className="text-[11px] text-[var(--rec-500)]">
            Enter a full path, like C:\Music, or use Browse.
          </p>
        )}
        {dir && (
          <button
            onClick={() => window.electronAPI.openPath(dir)}
            className="flex items-center gap-1.5 text-[11px] text-zinc-500 hover:text-zinc-400 transition-colors w-fit"
          >
            <ExternalLink className="w-3 h-3" />
            Open in Explorer
          </button>
        )}
      </div>

      <div className="rounded-xl px-4 py-3 text-[11px] text-zinc-500 leading-relaxed mt-auto bg-zinc-800 border border-zinc-700">
        Recordings are saved as MP3 files unless you pick FLAC, Opus, AAC (M4A) or WAV. Metadata — title,
        artist, album, and album art — is embedded when the source app reports it (Opus has no album art,
        WAV has no metadata). You can change the format in Settings at any time.
      </div>

      <SaveStatus settingsReady={settings !== null} loadError={loadError} onRetry={onRetry} saveFailed={saveFailed} />

      <NavRow
        onBack={onBack}
        onNext={handleComplete}
        nextDisabled={!isAbsoluteWindowsPath(dir.trim()) || !settings || saving}
        nextLabel="Finish setup"
        nextIcon={Check}
      />
    </div>
  )
}

// ─── Shared nav row ───────────────────────────────────────────────────────────

function NavRow({
  onBack,
  onNext,
  nextDisabled,
  nextLabel,
  nextIcon: NextIcon = ChevronRight,
}: {
  onBack: () => void
  onNext: () => void
  nextDisabled?: boolean
  nextLabel: string
  nextIcon?: ComponentType<{ className?: string }>
}) {
  return (
    <div className="flex items-center justify-between mt-auto pt-2">
      <Button variant="ghost" size="sm" onClick={onBack} className="gap-1 text-zinc-500">
        <ChevronLeft className="w-3.5 h-3.5" />
        Back
      </Button>
      <Button size="sm" onClick={onNext} disabled={nextDisabled} className="gap-1.5">
        {nextLabel}
        <NextIcon className="w-3.5 h-3.5" />
      </Button>
    </div>
  )
}

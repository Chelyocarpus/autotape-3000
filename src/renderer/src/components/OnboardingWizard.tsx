import { useState, useCallback, useRef } from 'react'
import type { ReactNode } from 'react'
import { AlertTriangle, BellOff, FolderOpen, Loader2, Music2, PhoneOff, VolumeX, X } from 'lucide-react'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Select, SelectContent, SelectTrigger, SelectValue } from './ui/select'
import { AUTO_DEVICE_ID, PLAYER_DEVICE_ID, PLAYER_DEVICE_NAME, isLoopbackDevice } from '../lib/audioDevice'
import { pickAutoDevice } from '../../../shared/audioDevice'
import { appName } from '../../../shared/appName'
import { getAudioFormat } from '../../../shared/audioFormats'
import { previewFolderPath } from '../../../shared/folderTemplate'
import { isAbsoluteWindowsPath } from '../../../shared/paths'
import { useFocusTrap } from '../lib/focusTrap'
import { DeviceSelectItems } from './DeviceSelectItems'
import { TapeCassette } from './RecordButton'
import { useSettings, useAudioDevices, useGsmtcTrack } from '../hooks/useIpc'
import type { AudioDevice, GsmtcTrack, UserSettings } from '../types'

export const ONBOARDING_KEY = 'autotape-onboarding-done'

const CABLE_URL = 'https://vb-audio.com/Cable/'

/**
 * Setup in two steps: what to record, then where to save it. What the user picked is kept here, so
 * going back and forth between the steps never loses it.
 */
export function OnboardingWizard({
  onComplete,
  onCancel
}: {
  onComplete: () => void
  /** Omit to suppress the close affordance entirely — reserved for true first-run, where setup can't be skipped. */
  onCancel?: () => void
}) {
  const [step, setStep] = useState<'sound' | 'folder'>('sound')
  const { settings, save, loadError, retry } = useSettings()
  const devices = useAudioDevices()
  const track = useGsmtcTrack()
  // null: not touched yet, so the saved value counts, also when it arrives after the step is shown.
  const [pickedDevice, setPickedDevice] = useState<string | null>(null)
  const [pickedDir, setPickedDir] = useState<string | null>(null)
  // The device to go back to when the user looks at "Music player only" and changes their mind.
  const [lastDevice, setLastDevice] = useState(AUTO_DEVICE_ID)
  const [saving, setSaving] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)
  const dialogRef = useRef<HTMLDivElement>(null)

  // Each step swaps in different focusable content, so re-run initial focus whenever the step
  // changes — the previous target no longer exists once the step body swaps.
  useFocusTrap(dialogRef, { onEscape: saving ? undefined : onCancel, refocusKey: step })

  const canRecordPlayer = devices.some((d) => d.id === PLAYER_DEVICE_ID)
  const wanted = pickedDevice ?? settings?.deviceId ?? ''
  // Settings brought over from a newer Windows can name the player on a PC that can't record it.
  const deviceId = wanted === PLAYER_DEVICE_ID && devices.length > 0 && !canRecordPlayer ? AUTO_DEVICE_ID : wanted
  if (deviceId && deviceId !== PLAYER_DEVICE_ID && deviceId !== lastDevice) setLastDevice(deviceId)
  const dir = pickedDir ?? settings?.outputDir ?? ''

  /**
   * Robustness / pitfalls guarded against:
   * - Moving on without saving: `then` (the next step, or marking setup as done so it never returns)
   *   only runs after the save resolves. With no settings loaded, or a rejected save, the wizard
   *   stays where it is and says so.
   * - A second click during the save: the buttons are off while one is running (`ready`).
   * - A choice changed while its save was running: the last step saves both answers, and its folder
   *   can't be changed during that save.
   * - Closing during a save, which would store the answers of a setup that was cancelled: off meanwhile.
   */
  const saveAnd = async (patch: Partial<UserSettings>, then: () => void): Promise<void> => {
    if (!settings) return
    setSaving(true)
    setSaveFailed(false)
    try {
      await save({ ...settings, ...patch })
      then()
    } catch {
      setSaveFailed(true)
    } finally {
      setSaving(false)
    }
  }

  const finish = useCallback(() => {
    localStorage.setItem(ONBOARDING_KEY, '1')
    onComplete()
  }, [onComplete])

  const ready = settings !== null && !saving
  const status = (
    <SaveStatus settingsReady={settings !== null} loadError={loadError} onRetry={retry} saveFailed={saveFailed} />
  )

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label="Autotape setup"
      tabIndex={-1}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm outline-none"
    >
      <div className="wizard-card flex max-h-full w-136 max-w-full flex-col overflow-hidden rounded-2xl animate-[on-air-in_0.25s_ease_forwards]">
        <header className="flex shrink-0 items-center gap-3 px-7 pt-5">
          <p className="text-xs text-zinc-500">
            Setup, step {step === 'sound' ? 1 : 2} of 2
          </p>
          {onCancel && (
            <button
              type="button"
              className="ml-auto text-zinc-500 hover:text-zinc-300 transition-colors"
              onClick={onCancel}
              disabled={saving}
              aria-label="Close"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </header>

        {step === 'sound' ? (
          <SoundStep
            devices={devices}
            deviceId={deviceId}
            lastDevice={lastDevice}
            canRecordPlayer={canRecordPlayer}
            track={track}
            onPick={setPickedDevice}
            status={status}
          />
        ) : (
          <FolderStep settings={settings} dir={dir} onChange={setPickedDir} saving={saving} status={status} />
        )}

        <footer className="flex shrink-0 items-center justify-between border-t border-zinc-800 px-7 py-4">
          {step === 'folder' ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={saving}
              onClick={() => {
                setSaveFailed(false)
                setStep('sound')
              }}
            >
              Back
            </Button>
          ) : (
            <span />
          )}
          {step === 'sound' ? (
            <Button
              size="sm"
              disabled={!deviceId || devices.length === 0 || !ready}
              onClick={() => saveAnd({ deviceId }, () => setStep('folder'))}
            >
              Continue
            </Button>
          ) : (
            <Button
              size="sm"
              disabled={!isAbsoluteWindowsPath(dir.trim()) || !ready}
              onClick={() => saveAnd({ deviceId, outputDir: dir }, finish)}
            >
              Finish setup
            </Button>
          )}
        </footer>
      </div>
    </div>
  )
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
      <Loading>Loading your settings…</Loading>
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

function Loading({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-center gap-2 text-xs text-zinc-500">
      <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-500" />
      {children}
    </div>
  )
}

function StepBody({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="min-h-0 flex-auto overflow-y-auto">
      {/* As tall as the fullest step, so the buttons stay where they are from step to step. */}
      <div className="flex min-h-104 flex-col gap-4 px-7 pt-1 pb-6">
        <h1 className="text-xl font-semibold tracking-tight text-zinc-100">{title}</h1>
        {children}
      </div>
    </div>
  )
}

// ─── Step 1: what to record ───────────────────────────────────────────────────

function SoundStep({
  devices,
  deviceId,
  lastDevice,
  canRecordPlayer,
  track,
  onPick,
  status
}: {
  devices: AudioDevice[]
  deviceId: string
  lastDevice: string
  canRecordPlayer: boolean
  track: GsmtcTrack
  onPick: (deviceId: string) => void
  status: ReactNode
}) {
  const player = deviceId === PLAYER_DEVICE_ID
  const listing = devices.find((d) => d.id === AUTO_DEVICE_ID)?.listing

  const devicePicker = (
    <div className="flex flex-col gap-2">
      <Select value={deviceId} onValueChange={onPick}>
        <SelectTrigger aria-label="Sound device">
          <SelectValue placeholder="Pick a sound device" />
        </SelectTrigger>
        <SelectContent>
          <DeviceSelectItems devices={devices.filter((d) => d.id !== PLAYER_DEVICE_ID)} />
        </SelectContent>
      </Select>
      <DeviceNote devices={devices} deviceId={deviceId} />
    </div>
  )

  return (
    <StepBody title="What should Autotape record?">
      {devices.length === 0 ? (
        <Loading>Looking for your sound devices…</Loading>
      ) : canRecordPlayer ? (
        <>
          <fieldset className="flex flex-col gap-2">
            <legend className="sr-only">What to record</legend>
            <Choice
              checked={player}
              onChange={() => onPick(PLAYER_DEVICE_ID)}
              title={PLAYER_DEVICE_NAME}
              tag="Recommended"
            >
              Records the app that plays your music, and moves along when you switch to another one.
            </Choice>
            <Choice
              checked={deviceId !== '' && !player}
              onChange={() => onPick(lastDevice)}
              title="A sound device"
            >
              For a virtual cable, Stereo Mix or a line-in.
            </Choice>
          </fieldset>
          {player ? <Signal track={track} /> : deviceId !== '' && devicePicker}
        </>
      ) : (
        <>
          <p className="text-sm leading-relaxed text-zinc-400">
            {/* A list that couldn't be read says nothing about this PC. */}
            {listing !== 'failed' && 'Recording only your music player needs Windows 11. On this PC, '}
            {listing !== 'failed' ? 'pick' : 'Pick'} the sound device that carries your music, such as a virtual cable.
          </p>
          {devicePicker}
        </>
      )}
      {status}
    </StepBody>
  )
}

function Choice({
  checked,
  onChange,
  title,
  tag,
  children
}: {
  checked: boolean
  onChange: () => void
  title: string
  tag?: string
  children: ReactNode
}) {
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-zinc-800 px-3.5 py-3 transition-colors hover:bg-zinc-800/40 has-checked:border-amber-500 has-checked:bg-zinc-800/60 has-focus-visible:ring-2 has-focus-visible:ring-amber-500">
      <input
        type="radio"
        name="wizard-source"
        checked={checked}
        onChange={onChange}
        className="mt-0.5 h-4 w-4 shrink-0 appearance-none rounded-full border border-[var(--field-edge)] outline-none checked:border-5 checked:border-amber-500"
      />
      <span className="flex flex-col gap-0.5">
        <span className="flex items-baseline gap-2 text-sm font-semibold text-zinc-100">
          {title}
          {tag && <span className="text-xs font-normal text-zinc-500">{tag}</span>}
        </span>
        <span className="text-xs leading-relaxed text-zinc-500">{children}</span>
      </span>
    </label>
  )
}

/**
 * What ends up on the tape when the player is recorded. The player's tile is live: the song that plays
 * on this PC shows up in it, which is how the user sees that Autotape has found their player before
 * recording. It says "finds" and not "hears": nothing is recorded during setup.
 */
function Signal({ track }: { track: GsmtcTrack }) {
  const running = track.isPlaying && track.title !== ''
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-zinc-800 bg-zinc-950 p-4">
      <div className="flex items-center gap-4">
        <PlayerTile track={track} />
        <div className="relative h-18 w-28 shrink-0">
          <TapeCassette isRecording={false} paused={false} elapsed={0} ready={running} />
        </div>
      </div>
      <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-zinc-500">
        <span>Stays off the tape:</span>
        {[
          { Icon: PhoneOff, label: 'Calls' },
          { Icon: BellOff, label: 'Notifications' },
          { Icon: VolumeX, label: 'Other apps' }
        ].map(({ Icon, label }) => (
          <span key={label} className="inline-flex items-center gap-1.5">
            <Icon className="w-3.5 h-3.5" aria-hidden="true" />
            {label}
          </span>
        ))}
      </p>
      <p className="text-xs leading-relaxed text-zinc-500">
        Keep your player&rsquo;s volume up. A quiet player makes a quiet recording.
      </p>
    </div>
  )
}

function PlayerTile({ track }: { track: GsmtcTrack }) {
  const [brokenArt, setBrokenArt] = useState('')
  const art = track.albumArtFile && track.albumArtFile !== brokenArt ? track.albumArtFile : ''
  const app = track.sourceAppId ? ` in ${appName(track.sourceAppId)}` : ''
  return (
    <div role="status" className="flex min-w-0 flex-1 items-center gap-3">
      <div className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-zinc-800 text-zinc-500">
        {track.title && art ? (
          <img
            src={`autotape-art://image?path=${encodeURIComponent(art)}`}
            alt=""
            className="h-full w-full object-cover"
            onError={() => setBrokenArt(art)}
          />
        ) : (
          <Music2 className="w-5 h-5" aria-hidden="true" />
        )}
      </div>
      <div className="min-w-0">
        <p className="truncate text-sm font-semibold text-zinc-100">{track.title || 'Play a song'}</p>
        <p className="line-clamp-2 text-xs leading-snug text-zinc-500">
          {track.title
            ? `${track.isPlaying ? 'Playing' : 'Paused'}${app}`
            : 'It shows up here once Autotape finds your player.'}
        </p>
      </div>
    </div>
  )
}

/**
 * What the chosen device will record. "Automatic" is judged by the device it stands for, never by its
 * label, and nothing is said to be missing unless the whole list was read.
 */
function DeviceNote({ devices, deviceId }: { devices: AudioDevice[]; deviceId: string }) {
  const auto = deviceId === AUTO_DEVICE_ID
  const real = devices.filter((d) => d.id !== AUTO_DEVICE_ID && d.id !== PLAYER_DEVICE_ID)
  const listing = devices.find((d) => d.id === AUTO_DEVICE_ID)?.listing
  const device = auto ? pickAutoDevice(real) : real.find((d) => d.id === deviceId)

  if (device && isLoopbackDevice(device.name)) {
    return <p className="text-xs leading-relaxed text-zinc-500">This device carries sound from your PC.</p>
  }

  let text: ReactNode
  if (device && (listing || real.some((d) => isLoopbackDevice(d.name)))) {
    text = `This may be a microphone, which records the room and not your PC. ${
      listing ? 'The device search was cut short, so a virtual cable may be missing from this list.' : 'For your music, pick a virtual cable or Stereo Mix from the list.'
    }`
  } else if (listing) {
    text = `${
      listing === 'failed'
        ? 'Autotape couldn’t read your sound devices.'
        : 'The device search was cut short, so a virtual cable may be missing from this list.'
    } You can continue with Automatic and check your device in Settings later.`
  } else if (!device && !auto) {
    text = 'The device you chose isn’t in the list right now. Connect it, or pick another one.'
  } else {
    text = (
      <>
        {device ? 'This may be a microphone, which records the room and not your PC.' : 'Windows lists no sound device to record from.'}{' '}
        For your music, install the free{' '}
        <a href={CABLE_URL} target="_blank" rel="noreferrer" className="underline hover:text-amber-200">
          VB-Cable
        </a>
        , send your player&rsquo;s sound to CABLE Input, then open this setup again from Settings and pick CABLE Output.
      </>
    )
  }
  return (
    <p className="flex items-start gap-2 rounded-md border border-amber-700/40 bg-amber-950/30 px-3 py-2 text-xs leading-relaxed text-amber-300">
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{text}</span>
    </p>
  )
}

// ─── Step 2: where to save ────────────────────────────────────────────────────

function FolderStep({
  settings,
  dir,
  onChange,
  saving,
  status
}: {
  settings: UserSettings | null
  dir: string
  onChange: (dir: string) => void
  saving: boolean
  status: ReactNode
}) {
  const pickFolder = async (): Promise<void> => {
    const picked = await window.electronAPI.pickOutputDir()
    if (picked) onChange(picked)
  }
  const valid = isAbsoluteWindowsPath(dir.trim())

  return (
    <StepBody title="Where should your songs go?">
      <div className="flex flex-col gap-2">
        <div className="flex gap-2">
          <Input
            aria-label="Folder"
            aria-describedby="wizard-folder-help"
            value={dir}
            onChange={(e) => onChange(e.target.value)}
            readOnly={saving}
            className="flex-1 font-mono text-xs select-text"
            spellCheck={false}
          />
          <Button variant="outline" onClick={pickFolder} disabled={saving}>
            <FolderOpen className="w-4 h-4" />
            Browse
          </Button>
        </div>
        <div id="wizard-folder-help">
          {dir.trim() !== '' && !valid && (
            <p role="alert" className="text-xs text-[var(--rec-500)]">
              Enter a full path, like C:\Music, or use Browse.
            </p>
          )}
          {valid && settings && (
            <p className="text-xs leading-relaxed text-zinc-500 break-all">
              Example:{' '}
              <span className="font-mono text-zinc-400 select-text">
                {previewFolderPath(
                  dir.trim(),
                  settings.folderTemplate,
                  { artist: 'Artist', album: 'Album', recordedAt: Date.now() },
                  `Artist - Title.${settings.format}`
                )}
              </span>
            </p>
          )}
        </div>
      </div>

      {settings && (
        <p className="text-xs leading-relaxed text-zinc-500">
          Autotape saves songs as {getAudioFormat(settings.format).label}. You can change the format and sort songs into
          folders in Settings.
        </p>
      )}

      <div className="rounded-xl border border-zinc-800 bg-zinc-950 px-4 py-3.5">
        <h2 className="text-sm font-semibold text-zinc-100">Your first recording</h2>
        <p className="mt-1 text-xs leading-relaxed text-zinc-500">
          Press the record button, then play music as usual. Each song shows up in the list when it ends.
        </p>
      </div>

      {status}
    </StepBody>
  )
}

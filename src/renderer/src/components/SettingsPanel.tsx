import { useState, useEffect, useRef } from 'react'
import { FolderOpen, RefreshCw } from 'lucide-react'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'
import { DeviceSelectItems } from './DeviceSelectItems'
import { SettingRow, SettingsSection } from './SettingRow'
import type { FieldProps } from './SettingRow'
import { UpdateSection } from './UpdateSection'
import { appName } from '../../../shared/appName'
import { useSettings, useAudioDevices, useSourceSessions, useFfmpegPath, useAppVersion } from '../hooks/useIpc'
import type { RecordStyle } from './RecordButton'
import type { ThumbSize } from './RecordingLog'
import {
  CUSTOM_PRESET_ID,
  FOLDER_PRESETS,
  FOLDER_TOKENS,
  MAX_FOLDER_DEPTH,
  MAX_TEMPLATE_LENGTH,
  presetIdFor,
  previewFolderPath
} from '../../../shared/folderTemplate'
import { isAbsoluteWindowsPath, isValidFfmpegPath } from '../../../shared/paths'
import { AUDIO_FORMATS, getAudioFormat, nearestBitrate, usesBitrate } from '../../../shared/audioFormats'
import { AUTO_DEVICE_ID, PLAYER_DEVICE_ID, PLAYER_DEVICE_NAME, isLoopbackDevice, pickAutoDevice } from '../../../shared/audioDevice'
import { MAX_MIN_SAVE_SECONDS } from '../../../shared/settingsLimits'
import type { AudioDevice, UserSettings } from '../types'

/**
 * The choices of each list, with what each one does. The text is shown inside the open list, so
 * everyone knows what a choice costs before picking it: that "Replace the old file" deletes a
 * recording, or that "Restart the song" can be heard. Keep these plain and even-handed, and check
 * them against the code when the behavior changes.
 */
interface Choice<T extends string> {
  value: T
  label: string
  description?: string
}

const MID_SONG_CHOICES: readonly Choice<UserSettings['midSongStart']>[] = [
  { value: 'ask', label: 'Ask me', description: 'You choose each time.' },
  {
    value: 'restart',
    label: 'Restart the song',
    description: 'Jumps your player back to 0:00, so you will hear it. If the player can’t, waits for the next song.'
  },
  { value: 'wait', label: 'Wait for the next song', description: 'This song is not recorded.' },
  { value: 'here', label: 'Record from here', description: 'Saves the rest of the song, marked as started late.' }
]

/**
 * The two song settings can cancel each other out: "Record from here" makes a song without its start,
 * and "Don't save them" drops exactly those. Said on the choice itself, where it can still be avoided.
 */
function midSongChoices(partialSongs: UserSettings['partialSongs']): typeof MID_SONG_CHOICES {
  if (partialSongs !== 'skip') return MID_SONG_CHOICES
  return MID_SONG_CHOICES.map((c) =>
    c.value === 'here'
      ? { ...c, description: 'Usually not saved, because Incomplete songs is set to “Don’t save them”.' }
      : c
  )
}

const PARTIAL_CHOICES: readonly Choice<UserSettings['partialSongs']>[] = [
  { value: 'keep', label: 'Keep with the rest', description: 'Saved like any other song, and marked in your list.' },
  {
    value: 'folder',
    label: 'Move to a _partial folder',
    description: 'Saved in _partial inside your output folder, apart from whole songs.'
  },
  {
    value: 'skip',
    label: 'Don’t save them',
    description:
      'Drops songs you skip past or start recording partway through. If you stop or pause the recording yourself, the song goes to _partial instead.'
  }
]

const DUPLICATE_CHOICES: readonly Choice<UserSettings['duplicateAction']>[] = [
  { value: 'increment', label: 'Save a numbered copy', description: 'Keeps both. The new one is named Artist - Title (2).' },
  {
    value: 'overwrite',
    label: 'Replace the old file',
    description: 'Permanently deletes the older recording once the new one is saved.'
  },
  { value: 'skip', label: 'Don’t record it again', description: 'Keeps the older recording and skips the new one. Looks only in the folder the song would go to.' }
]

const FORMAT_NOTES: Record<UserSettings['format'], string> = {
  mp3: 'Plays almost everywhere.',
  flac: 'Keeps full quality in larger files.',
  opus: 'Good sound in small files. No cover picture.',
  m4a: 'Plays on most phones and computers.',
  wav: 'Keeps full quality in the largest files. No song details or cover.'
}

const FORMAT_CHOICES: readonly Choice<UserSettings['format']>[] = AUDIO_FORMATS.map((f) => ({
  value: f.id,
  label: f.label,
  description: FORMAT_NOTES[f.id]
}))

const RECORD_STYLE_CHOICES: readonly Choice<RecordStyle>[] = [
  { value: 'cassette', label: 'Cassette tape' },
  { value: 'vinyl', label: 'Vinyl record' }
]

const THUMB_SIZE_CHOICES: readonly Choice<ThumbSize>[] = [
  { value: 'small', label: 'Small' },
  { value: 'medium', label: 'Medium' },
  { value: 'big', label: 'Big' }
]

const describe = <T extends string>(choices: readonly Choice<T>[], value: T): string | undefined =>
  choices.find((c) => c.value === value)?.description

/** A list with a fixed set of choices, each with its description. */
function ChoiceSelect<T extends string>({
  field,
  value,
  choices,
  onChange
}: {
  field: FieldProps
  value: T
  choices: readonly Choice<T>[]
  onChange: (value: T) => void
}) {
  return (
    <Select value={value} onValueChange={(v) => onChange(v as T)}>
      <SelectTrigger {...field}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent className="max-w-80">
        {choices.map((c) => (
          <SelectItem key={c.value} value={c.value} description={c.description}>
            {c.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/**
 * What the chosen device will record. A microphone records the room and everyone in it, so that is
 * said whenever the device is not known to carry the PC's sound. "Automatic" is judged by the device
 * it stands for, never by its label: that label can read "… (no virtual cable found)".
 */
function deviceHelp(deviceId: string, devices: readonly AudioDevice[]): { text: string; warn: boolean } {
  if (deviceId === PLAYER_DEVICE_ID) {
    // An empty list is still loading.
    return devices.length === 0 || devices.some((d) => d.id === PLAYER_DEVICE_ID)
      ? { text: 'Records only the app that plays your music, and moves along when you switch to another one. Calls and other sounds stay out.', warn: false }
      : { text: 'Recording only the music player needs Windows 11. Pick another device.', warn: true }
  }
  const auto = deviceId === AUTO_DEVICE_ID
  const real = devices.filter((d) => d.id !== AUTO_DEVICE_ID && d.id !== PLAYER_DEVICE_ID)
  const device = auto ? pickAutoDevice(real) : real.find((d) => d.id === deviceId)
  const listing = devices.find((d) => d.id === AUTO_DEVICE_ID)?.listing
  const rule = auto ? 'Automatic uses a virtual audio cable or Stereo Mix if there is one, otherwise the first device listed. ' : ''
  // A saved device that is not in the list leaves the field blank, so say why. Only a whole list
  // shows that the device is gone; after a search that broke off it may well be connected.
  if (!device && listing === 'failed') {
    return { text: 'Autotape couldn’t read your audio devices. Check the ffmpeg path under App, then open Settings again.', warn: true }
  }
  if (!device && listing === 'incomplete') {
    return { text: 'The device search was cut short, so your device may be missing from the list. Open Settings again to repeat the search.', warn: true }
  }
  // An empty list is still loading.
  if (!device && !auto && devices.length > 0) {
    return { text: 'The device you chose isn’t in the list right now. Connect it, or pick another one.', warn: true }
  }
  if (!device) {
    return { text: `${rule}Pick a device that carries your music, like a virtual audio cable or Stereo Mix.`, warn: false }
  }
  if (isLoopbackDevice(device.name)) return { text: `${rule}This device carries what your PC plays.`, warn: false }
  const cutShort = auto && listing === 'incomplete' ? ' The device search was cut short, so a cable may be missing from the list.' : ''
  return {
    text: `${rule}This may be a microphone, which records the room, not your PC. For your music, use a virtual audio cable or Stereo Mix.${cutShort}`,
    warn: true
  }
}

export function SettingsPanel({
  onOpenWizard,
  onOpenCalibration,
  recordStyle = 'cassette',
  onRecordStyleChange,
  thumbSize = 'big',
  onThumbSizeChange
}: {
  onOpenWizard?: () => void
  onOpenCalibration?: () => void
  recordStyle?: RecordStyle
  onRecordStyleChange?: (style: RecordStyle) => void
  thumbSize?: ThumbSize
  onThumbSizeChange?: (size: ThumbSize) => void
}) {
  const { settings, save, loadError, retry } = useSettings()
  const devices = useAudioDevices()
  const sourceSessions = useSourceSessions()
  const { resolvedPath, detecting, detect } = useFfmpegPath()
  const appVersion = useAppVersion()
  // Seeded from the shared cache, so on every visit after the first there is no render without data.
  const [local, setLocal] = useState<UserSettings | null>(settings)
  // "Custom pattern" is a mode, not just a template value: picking it must reveal the field even
  // while the template still equals one of the presets.
  const [customFolders, setCustomFolders] = useState<boolean | null>(null)
  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingSaveRef = useRef<UserSettings | null>(null)
  const [saveFailed, setSaveFailed] = useState(false)
  // True while "Skip recordings under" is cleared to type a new number. An empty field is no number,
  // so nothing is saved for it, and leaving it empty brings the stored number back.
  const [minSaveCleared, setMinSaveCleared] = useState(false)
  // The newest values, for an edit that is made after waiting for something (see update).
  const latestRef = useRef(local)
  useEffect(() => {
    latestRef.current = local
  }, [local])

  // Follow the shared settings: the first load, a change made elsewhere (the setup wizard saves
  // the device and folder while this panel stays mounted behind it), and a failed save being
  // rolled back. An edit still waiting in the debounce is the user's newest word, so it is kept.
  useEffect(() => {
    if (settings && !pendingSaveRef.current) setLocal(settings)
  }, [settings])

  // Flush any debounced save that hasn't fired yet so a change isn't lost if the panel closes quickly.
  useEffect(() => {
    return () => {
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current)
        // The panel is gone, so there is nowhere to show a failure; just don't leave it unhandled.
        if (pendingSaveRef.current) save(pendingSaveRef.current).catch(() => {})
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (!local) {
    // Settings are fetched at startup and cached, so this is normally never reached. If the
    // fetch failed, say so and offer a retry rather than waiting forever; otherwise render an
    // empty (not text-bearing) placeholder for the instant before they arrive.
    return loadError ? (
      <div role="alert" className="flex flex-col items-start gap-2 p-4 text-sm text-zinc-400">
        <p>Couldn&rsquo;t load your settings.</p>
        <Button variant="outline" size="sm" onClick={retry}>
          Try again
        </Button>
      </div>
    ) : (
      <div aria-busy="true" className="min-h-40" />
    )
  }

  const formatSpec = getAudioFormat(local.format)

  const foldersCustom = customFolders ?? presetIdFor(local.folderTemplate) === CUSTOM_PRESET_ID

  /**
   * Apply an edit now and save it after a short pause.
   *
   * Robustness / pitfalls guarded against:
   * - Stale base: `local` follows the shared settings (effect above), so an edit never writes
   *   back an older device or folder that another screen has since saved. The base is read from a
   *   ref, not from the render that made this function: looking for ffmpeg and the folder dialog
   *   take a while, and what was changed in the meantime must survive their result.
   * - A burst of edits: only the last one is saved, and it carries all the earlier ones.
   * - A failed save: the shared value is rolled back (see useSettings), the field follows it,
   *   and the warning below tells the user instead of leaving a value that was never stored.
   */
  function update(patch: Partial<UserSettings>) {
    const next = { ...latestRef.current!, ...patch }
    latestRef.current = next
    setLocal(next)
    pendingSaveRef.current = next
    if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current)
    saveTimeoutRef.current = setTimeout(() => {
      saveTimeoutRef.current = null
      pendingSaveRef.current = null
      save(next).then(
        () => setSaveFailed(false),
        () => setSaveFailed(true)
      )
    }, 500)
  }

  /**
   * Changing the format also moves the bitrate to the closest one the new format offers, so the
   * saved bitrate is always one the Bitrate list can show (320 kbps has no place in Opus's list).
   * Going back to a format with more choices does not bring the old value back.
   */
  function changeFormat(format: UserSettings['format']) {
    update({ format, bitrate: nearestBitrate(getAudioFormat(format), local!.bitrate) })
  }

  async function pickFolder() {
    const dir = await window.electronAPI.pickOutputDir()
    if (dir) update({ outputDir: dir })
  }

  const device = deviceHelp(local.deviceId, devices)
  const midSongStart = local.midSongStart ?? 'ask'
  const partialSongs = local.partialSongs ?? 'keep'
  const folderError = isAbsoluteWindowsPath(local.outputDir.trim())
    ? null
    : 'Not saved: enter a full path, like C:\\Music.'
  const ffmpegError =
    local.ffmpegPath.trim() !== '' && !isValidFfmpegPath(local.ffmpegPath.trim())
      ? 'Not saved: enter the full path to ffmpeg.exe, or clear the field to find it automatically.'
      : null

  return (
    <div className="divide-y divide-zinc-700/40 px-1">
      {/* Stays in view while scrolling: the change that failed can be far down the page. The negative
          offset is the panel's own top padding, where text would otherwise show above the message. */}
      {saveFailed && (
        <p
          role="alert"
          className="sticky -top-1.5 z-10 -mx-1 bg-zinc-900 px-1 py-2 text-xs text-[var(--rec-500)]"
        >
          Couldn&rsquo;t save your last change, so it was undone. Try again.
        </p>
      )}

      <SettingsSection title="Sound">
        <SettingRow
          label="Audio device"
          wide
          help={<span className={device.warn ? 'text-[var(--rec-500)]' : undefined}>{device.text}</span>}
        >
          {(field) => (
            <Select value={local.deviceId} onValueChange={(v) => update({ deviceId: v })}>
              <SelectTrigger {...field}>
                <SelectValue placeholder="Select device…" />
              </SelectTrigger>
              <SelectContent>
                {devices.length === 0 && (
                  <>
                    <SelectItem value={PLAYER_DEVICE_ID}>{PLAYER_DEVICE_NAME}</SelectItem>
                    <SelectItem value={AUTO_DEVICE_ID}>Automatic</SelectItem>
                  </>
                )}
                <DeviceSelectItems devices={devices} />
              </SelectContent>
            </Select>
          )}
        </SettingRow>

        <SettingRow
          label="Player to follow"
          wide
          help={
            local.sessionFilter === 'auto'
              ? 'Stays with the player whose song is playing, and moves to another one about 5 seconds after it stops.'
              : 'Only this app’s songs are followed. If other apps make sound at the same time, it can still end up in the recording.'
          }
        >
          {(field) => (
            <Select value={local.sessionFilter} onValueChange={(v) => update({ sessionFilter: v })}>
              <SelectTrigger {...field}>
                <SelectValue placeholder="Select player…" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="auto">Automatic (whichever is playing)</SelectItem>
                {/* The chosen app isn't in the list while it is closed; without this the field would be blank. */}
                {local.sessionFilter !== 'auto' && !sourceSessions.some((s) => s.sourceAppId === local.sessionFilter) && (
                  <SelectItem value={local.sessionFilter}>{appName(local.sessionFilter)}</SelectItem>
                )}
                {sourceSessions.map((s) => {
                  const title = [s.artist, s.title].filter(Boolean).join(' — ')
                  return (
                    <SelectItem
                      key={s.sourceAppId}
                      value={s.sourceAppId}
                      description={`${s.isPlaying ? 'Playing' : 'Not playing'}, ${s.hasArtwork ? 'with a cover' : 'no cover'}`}
                    >
                      {`${appName(s.sourceAppId)}${title ? `: ${title}` : ''}`}
                    </SelectItem>
                  )
                })}
              </SelectContent>
            </Select>
          )}
        </SettingRow>
      </SettingsSection>

      <SettingsSection title="Songs">
        <SettingRow
          label="Starting mid-song"
          help={`When you press record more than a few seconds into a song. ${describe(midSongChoices(partialSongs), midSongStart) ?? ''}`}
        >
          {(field) => (
            <ChoiceSelect
              field={field}
              value={midSongStart}
              choices={midSongChoices(partialSongs)}
              onChange={(v) => update({ midSongStart: v })}
            />
          )}
        </SettingRow>

        <SettingRow
          label="Incomplete songs"
          help={
            <>
              <p>{describe(PARTIAL_CHOICES, partialSongs)}</p>
              <p className="mt-1">
                A song is incomplete when its start or end is missing. A song with no known length is judged by its
                start alone.
              </p>
            </>
          }
        >
          {(field) => (
            <ChoiceSelect
              field={field}
              value={partialSongs}
              choices={PARTIAL_CHOICES}
              onChange={(v) => update({ partialSongs: v })}
            />
          )}
        </SettingRow>

        {/* One text for every number. A text that changes with it can take more or fewer lines, which
            moves the field's arrows away from the pointer between two clicks. */}
        <SettingRow
          label="Skip recordings under"
          help="Shorter recordings are not saved. Leftovers under a second from a song change or pause never are."
        >
          {(field) => (
            <div className="flex items-center gap-2 text-sm text-zinc-500">
              <Input
                {...field}
                type="number"
                min={0}
                max={MAX_MIN_SAVE_SECONDS}
                step={1}
                value={minSaveCleared ? '' : local.minSaveSeconds}
                aria-label="Skip recordings under, in seconds"
                onChange={(e) => {
                  const parsed = Number.parseInt(e.target.value, 10)
                  setMinSaveCleared(!Number.isFinite(parsed))
                  if (Number.isFinite(parsed)) update({ minSaveSeconds: Math.min(MAX_MIN_SAVE_SECONDS, Math.max(0, parsed)) })
                }}
                onBlur={() => setMinSaveCleared(false)}
                className="w-24"
              />
              <span aria-hidden="true">seconds</span>
            </div>
          )}
        </SettingRow>

        <SettingRow
          label="Where songs are cut"
          action
          help="If songs start with a bit of the one before, or lose their first moment, set the cut by eye on your own recordings."
        >
          {(field) => (
            <Button {...field} variant="outline" className="border-field-edge" onClick={() => onOpenCalibration?.()}>
              Calibrate cuts
            </Button>
          )}
        </SettingRow>
      </SettingsSection>

      <SettingsSection title="Files">
        {/* The app refuses a relative path, so say so instead of letting the field look saved. */}
        <SettingRow label="Save to" wide error={folderError}>
          {(field) => (
            <div className="flex gap-2">
              <Input
                {...field}
                value={local.outputDir}
                onChange={(e) => update({ outputDir: e.target.value })}
                className="flex-1 font-mono text-xs select-text"
              />
              <Button variant="outline" className="shrink-0 border-field-edge" onClick={pickFolder}>
                <FolderOpen className="w-4 h-4" aria-hidden="true" />
                Browse…
              </Button>
            </div>
          )}
        </SettingRow>

        <SettingRow label="Sort into folders" help="Folders are only created when a recording is saved.">
          {(field) => (
            <Select
              value={foldersCustom ? CUSTOM_PRESET_ID : presetIdFor(local.folderTemplate)}
              onValueChange={(id) => {
                if (id === CUSTOM_PRESET_ID) {
                  setCustomFolders(true)
                  return
                }
                setCustomFolders(false)
                update({ folderTemplate: FOLDER_PRESETS.find((p) => p.id === id)?.template ?? '' })
              }}
            >
              <SelectTrigger {...field} aria-describedby={`${field['aria-describedby']} folder-example`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {FOLDER_PRESETS.map((p) => (
                  <SelectItem key={p.id} value={p.id}>{p.label}</SelectItem>
                ))}
                <SelectItem value={CUSTOM_PRESET_ID}>Custom pattern…</SelectItem>
              </SelectContent>
            </Select>
          )}
        </SettingRow>

        {foldersCustom && (
          <SettingRow
            label="Folder pattern"
            wide
            help={
              <>
                Use {FOLDER_TOKENS.map((t) => t.token).join(' ')}. A <span className="font-mono">/</span> starts a new
                folder, up to {MAX_FOLDER_DEPTH} deep. Characters Windows doesn&rsquo;t allow become _.
              </>
            }
          >
            {(field) => (
              <Input
                {...field}
                aria-describedby={`${field['aria-describedby']} folder-example`}
                value={local.folderTemplate}
                maxLength={MAX_TEMPLATE_LENGTH}
                onChange={(e) => update({ folderTemplate: e.target.value })}
                placeholder="{artist}/{album}"
                className="font-mono text-xs select-text"
              />
            )}
          </SettingRow>
        )}

        <p id="folder-example" aria-live="polite" className="text-xs leading-4 text-zinc-500 break-all select-text">
          Example:{' '}
          <span className="font-mono text-zinc-400">
            {previewFolderPath(
              local.outputDir,
              local.folderTemplate,
              { artist: 'Daft Punk', album: 'Discovery', recordedAt: Date.now() },
              `Daft Punk - One More Time.${local.format}`
            )}
          </span>
        </p>

        <SettingRow
          label="Format"
          help={
            <>
              {describe(FORMAT_CHOICES, local.format)}
              {usesBitrate(formatSpec) && ' A higher bitrate sounds better and makes larger files.'}
            </>
          }
        >
          {(field) => (
            <div className="flex gap-2">
              <div className="min-w-0 flex-1">
                <ChoiceSelect field={field} value={local.format} choices={FORMAT_CHOICES} onChange={changeFormat} />
              </div>
              {usesBitrate(formatSpec) && (
                <Select value={String(local.bitrate)} onValueChange={(v) => update({ bitrate: Number(v) })}>
                  <SelectTrigger aria-label="Bitrate" aria-describedby={field['aria-describedby']} className="w-26 shrink-0">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {formatSpec.bitrates.map((kbps) => (
                      <SelectItem key={kbps} value={String(kbps)}>
                        {kbps} kbps
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </div>
          )}
        </SettingRow>

        <SettingRow
          label="If the file already exists"
          help={describe(DUPLICATE_CHOICES, local.duplicateAction)}
        >
          {(field) => (
            <ChoiceSelect
              field={field}
              value={local.duplicateAction}
              choices={DUPLICATE_CHOICES}
              onChange={(v) => update({ duplicateAction: v })}
            />
          )}
        </SettingRow>
      </SettingsSection>

      <SettingsSection title="Look">
        <SettingRow label="Record button">
          {(field) => (
            <ChoiceSelect
              field={field}
              value={recordStyle}
              choices={RECORD_STYLE_CHOICES}
              onChange={(v) => onRecordStyleChange?.(v)}
            />
          )}
        </SettingRow>

        <SettingRow label="Covers in the list">
          {(field) => (
            <ChoiceSelect
              field={field}
              value={thumbSize}
              choices={THUMB_SIZE_CHOICES}
              onChange={(v) => onThumbSizeChange?.(v)}
            />
          )}
        </SettingRow>
      </SettingsSection>

      <SettingsSection title="App">
        <UpdateSection
          appVersion={appVersion}
          autoCheck={local.autoCheckUpdates ?? true}
          onAutoCheckChange={(value) => update({ autoCheckUpdates: value })}
        />

        <SettingRow
          label="ffmpeg"
          wide
          error={ffmpegError}
          help={
            local.ffmpegPath.trim()
              ? 'Using your own copy. Clear the field to find it automatically.'
              : 'Turns recordings into audio files. Leave empty to find it automatically.'
          }
        >
          {(field) => (
            <div className="flex gap-2">
              <Input
                {...field}
                value={local.ffmpegPath}
                onChange={(e) => update({ ffmpegPath: e.target.value })}
                placeholder={resolvedPath || 'Found automatically'}
                className="flex-1 font-mono text-xs select-text"
              />
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="outline"
                    size="icon"
                    className="shrink-0 border-field-edge"
                    aria-label="Find ffmpeg automatically"
                    onClick={async () => {
                      const before = latestRef.current?.ffmpegPath
                      const detected = await detect()
                      // Only clear the custom override if detection actually found something —
                      // a failed detect() shouldn't silently wipe a working custom path. A path typed
                      // while the search ran is newer than the click, so that one stays too.
                      if (detected && latestRef.current?.ffmpegPath === before) update({ ffmpegPath: '' })
                    }}
                    disabled={detecting}
                  >
                    <RefreshCw className={`w-4 h-4${detecting ? ' animate-spin' : ''}`} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">Find ffmpeg automatically</TooltipContent>
              </Tooltip>
            </div>
          )}
        </SettingRow>

        <SettingRow label="First-time setup" action help="Choose your audio device and save location step by step.">
          {(field) => (
            <Button {...field} variant="outline" className="border-field-edge" onClick={() => onOpenWizard?.()}>
              Open setup wizard
            </Button>
          )}
        </SettingRow>
      </SettingsSection>
    </div>
  )
}

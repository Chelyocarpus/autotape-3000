import { useState, useEffect, useRef } from 'react'
import type { ComponentType } from 'react'
import {
  FolderOpen, RefreshCw, FileAudio, Gauge, Radio, Timer, Headphones, FileMinus2, Cpu, Clapperboard,
  Disc3, Waves, SlidersHorizontal, Wrench, CassetteTape, ImageIcon, FolderTree, SkipBack, FolderInput, AudioWaveform
} from 'lucide-react'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Label } from './ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { Separator } from './ui/separator'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'
import { DeviceSelectItems } from './DeviceSelectItems'
import { UpdateSection } from './UpdateSection'
import { appName } from '../../../shared/appName'
import { useSettings, useAudioDevices, useSourceSessions, useFfmpegPath, useAppVersion } from '../hooks/useIpc'
import type { RecordStyle } from './RecordButton'
import type { ThumbSize } from './RecordingLog'
import {
  CUSTOM_PRESET_ID,
  FOLDER_PRESETS,
  FOLDER_TOKENS,
  MAX_TEMPLATE_LENGTH,
  presetIdFor,
  previewFolderPath
} from '../../../shared/folderTemplate'
import { isAbsoluteWindowsPath, isValidFfmpegPath } from '../../../shared/paths'
import { AUDIO_FORMATS, getAudioFormat, nearestBitrate, usesBitrate } from '../../../shared/audioFormats'
import type { UserSettings } from '../types'

// Groups fields into named chunks (≤4 fields each) so the panel doesn't read as one flat
// undifferentiated list — the "muted" variant de-emphasizes the rarely-touched Advanced block.
function SectionHeader({
  icon: Icon,
  children,
  muted = false
}: {
  icon: ComponentType<{ className?: string }>
  children: React.ReactNode
  muted?: boolean
}) {
  return (
    <h3
      className={`flex items-center gap-1.5 text-[0.65625rem] font-semibold uppercase tracking-widest select-none ${
        muted ? 'text-zinc-600' : 'text-zinc-500'
      }`}
    >
      <Icon className="w-3.5 h-3.5" />
      {children}
    </h3>
  )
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
   *   back an older device or folder that another screen has since saved.
   * - A burst of edits: only the last one is saved, and it carries all the earlier ones.
   * - A failed save: the shared value is rolled back (see useSettings), the field follows it,
   *   and the warning below tells the user instead of leaving a value that was never stored.
   */
  function update(patch: Partial<UserSettings>) {
    const next = { ...local!, ...patch }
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

  return (
    <div className="flex flex-col gap-6 p-1">
      {saveFailed && (
        <p role="alert" className="text-xs text-[var(--rec-500)]">
          Couldn&rsquo;t save your last change, so it was undone. Try again.
        </p>
      )}

      {/* ── Output ── */}
      <div className="flex flex-col gap-3">
        <SectionHeader icon={Disc3}>Output</SectionHeader>

        <div className="flex flex-col gap-1.5">
          <Label className="flex items-center gap-1.5"><FolderOpen className="w-3.5 h-3.5 text-zinc-500" />Output Folder</Label>
          <div className="flex gap-2">
            <Input
              value={local.outputDir}
              onChange={(e) => update({ outputDir: e.target.value })}
              className="flex-1 font-mono text-xs select-text"
            />
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="outline" size="icon" onClick={pickFolder}>
                  <FolderOpen className="w-4 h-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">Browse…</TooltipContent>
            </Tooltip>
          </div>
          {/* The app refuses a relative path, so say so instead of letting the field look saved. */}
          {!isAbsoluteWindowsPath(local.outputDir.trim()) && (
            <p role="alert" className="text-xs text-[var(--rec-500)]">
              Not saved: enter a full path, like C:\Music.
            </p>
          )}
        </div>

        <div className="flex flex-col gap-1.5">
          <Label className="flex items-center gap-1.5"><FolderTree className="w-3.5 h-3.5 text-zinc-500" />Save Into Folders</Label>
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
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {FOLDER_PRESETS.map((p) => (
                <SelectItem key={p.id} value={p.id}>{p.label}</SelectItem>
              ))}
              <SelectItem value={CUSTOM_PRESET_ID}>Custom pattern…</SelectItem>
            </SelectContent>
          </Select>

          {foldersCustom && (
            <>
              <Input
                value={local.folderTemplate}
                maxLength={MAX_TEMPLATE_LENGTH}
                onChange={(e) => update({ folderTemplate: e.target.value })}
                placeholder="{artist}/{album}"
                aria-label="Folder pattern"
                className="font-mono text-xs select-text"
              />
              <p className="text-xs text-zinc-500">
                Use {FOLDER_TOKENS.map((t) => t.token).join(' ')}. A <span className="font-mono">/</span> starts
                a new folder. Everything else is kept as typed.
              </p>
            </>
          )}

          <p className="text-xs text-zinc-500 break-all select-text" aria-live="polite">
            Example:{' '}
            <span className="font-mono">
              {previewFolderPath(
                local.outputDir,
                local.folderTemplate,
                { artist: 'Daft Punk', album: 'Discovery', recordedAt: Date.now() },
                `Daft Punk - One More Time.${local.format}`
              )}
            </span>
          </p>
          <p className="text-xs text-zinc-500">
            Folders are only created when a recording is saved. A song counts as a duplicate only if it is
            already in the folder it would be saved to.
          </p>
        </div>

        <div className="flex flex-col gap-1.5">
          <Label className="flex items-center gap-1.5"><FileAudio className="w-3.5 h-3.5 text-zinc-500" />Format</Label>
          <Select
            value={local.format}
            onValueChange={(v) => changeFormat(v as UserSettings['format'])}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {AUDIO_FORMATS.map((f) => (
                <SelectItem key={f.id} value={f.id}>{f.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {usesBitrate(formatSpec) && (
          <div className="flex flex-col gap-1.5">
            <Label className="flex items-center gap-1.5"><Gauge className="w-3.5 h-3.5 text-zinc-500" />Bitrate</Label>
            <Select
              value={String(local.bitrate)}
              onValueChange={(v) => update({ bitrate: Number(v) })}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {formatSpec.bitrates.map((kbps) => (
                  <SelectItem key={kbps} value={String(kbps)}>
                    {kbps} kbps{kbps === 160 && formatSpec.id === 'mp3' ? ' (Spotify High)' : ''}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
      </div>

      <Separator />

      {/* ── Source ── */}
      <div className="flex flex-col gap-3">
        <SectionHeader icon={Waves}>Source</SectionHeader>

        <div className="flex flex-col gap-1.5">
          <Label className="flex items-center gap-1.5"><Radio className="w-3.5 h-3.5 text-zinc-500" />Media Source (for track detection &amp; artwork)</Label>
          <Select
            value={local.sessionFilter}
            onValueChange={(v) => update({ sessionFilter: v })}
          >
            <SelectTrigger>
              <SelectValue placeholder="Select source…" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">Auto (best detected stream)</SelectItem>
              {/* The chosen app isn't in the list while it is closed; without this the field would be blank. */}
              {local.sessionFilter !== 'auto' && !sourceSessions.some((s) => s.sourceAppId === local.sessionFilter) && (
                <SelectItem value={local.sessionFilter}>{appName(local.sessionFilter)}</SelectItem>
              )}
              {sourceSessions.map((s) => {
                const state = s.isPlaying ? 'Playing' : 'Idle'
                const art = s.hasArtwork ? 'Art' : 'No art'
                const title = [s.artist, s.title].filter(Boolean).join(' — ')
                return (
                  <SelectItem key={s.sourceAppId} value={s.sourceAppId}>
                    {`${appName(s.sourceAppId)}${title ? `: ${title}` : ''} (${state}, ${art})`}
                  </SelectItem>
                )
              })}
            </SelectContent>
          </Select>
          <p className="text-xs text-zinc-500">
            Auto stays with the player whose song is playing and moves to another one about 5 seconds after
            it stops. Pick an app to follow only that one.
          </p>
        </div>

        <div className="flex flex-col gap-1.5">
          <Label className="flex items-center gap-1.5"><Headphones className="w-3.5 h-3.5 text-zinc-500" />Audio Device</Label>
          <Select
            value={local.deviceId}
            onValueChange={(v) => update({ deviceId: v })}
          >
            <SelectTrigger>
              <SelectValue placeholder="Select device…" />
            </SelectTrigger>
            <SelectContent>
              {devices.length === 0 && (
                <SelectItem value="default">Automatic</SelectItem>
              )}
              <DeviceSelectItems devices={devices} />
            </SelectContent>
          </Select>
          <p className="text-xs text-zinc-500">
            Must be a device that carries your music, like a virtual audio cable or Stereo Mix; a
            microphone records the room, not the PC. Automatic uses one of those if found, otherwise
            the first device listed.
          </p>
        </div>
      </div>

      <Separator />

      {/* ── Behavior ── */}
      <div className="flex flex-col gap-3">
        <SectionHeader icon={SlidersHorizontal}>Behavior</SectionHeader>

        <div className="flex flex-col gap-1.5">
          <Label className="flex items-center gap-1.5"><Timer className="w-3.5 h-3.5 text-zinc-500" />Don't Save Below (seconds)</Label>
          <Input
            type="number"
            min={0}
            step={1}
            value={local.minSaveSeconds}
            onChange={(e) => {
              const parsed = Number.parseInt(e.target.value, 10)
              const minSaveSeconds = Number.isFinite(parsed) ? Math.max(0, parsed) : 0
              update({ minSaveSeconds })
            }}
          />
          <p className="text-xs text-zinc-500">Any recording shorter than this is skipped.</p>
        </div>

        <div className="flex flex-col gap-1.5">
          <Label className="flex items-center gap-1.5"><FileMinus2 className="w-3.5 h-3.5 text-zinc-500" />If File Already Exists</Label>
          <Select
            value={local.duplicateAction}
            onValueChange={(v) => update({ duplicateAction: v as UserSettings['duplicateAction'] })}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="increment">Add number suffix  (Artist - Title (2))</SelectItem>
              <SelectItem value="overwrite">Overwrite existing</SelectItem>
              <SelectItem value="skip">Skip (don't record)</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="flex flex-col gap-1.5">
          <Label className="flex items-center gap-1.5"><SkipBack className="w-3.5 h-3.5 text-zinc-500" />When Recording Starts Mid-Song</Label>
          <Select
            value={local.midSongStart ?? 'ask'}
            onValueChange={(v) => update({ midSongStart: v as UserSettings['midSongStart'] })}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ask">Ask me</SelectItem>
              <SelectItem value="restart">Restart the song</SelectItem>
              <SelectItem value="wait">Wait for the next song</SelectItem>
              <SelectItem value="here">Record from here</SelectItem>
            </SelectContent>
          </Select>
          <p className="text-xs text-zinc-500">
            What to do when you press record more than a few seconds into a song. Restarting jumps your
            player back to 0:00, so you will hear it. Recording from here saves a file that is marked
            as started late.
          </p>
        </div>

        <div className="flex flex-col gap-1.5">
          <Label className="flex items-center gap-1.5"><FolderInput className="w-3.5 h-3.5 text-zinc-500" />Incomplete Songs</Label>
          <Select
            value={local.partialSongs ?? 'keep'}
            onValueChange={(v) => update({ partialSongs: v as UserSettings['partialSongs'] })}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="keep">Keep them with the rest</SelectItem>
              <SelectItem value="folder">Move them to a _partial folder</SelectItem>
              <SelectItem value="skip">Don't save them</SelectItem>
            </SelectContent>
          </Select>
          <p className="text-xs text-zinc-500">
            A song is incomplete when its start or end is missing. Autotape checks the end only when your
            player reports the song's length, so a song with no known length is judged by its start alone.
            "Don't save them" drops songs your player skipped past and songs you start recording
            partway through. A recording you stop or pause yourself goes to the _partial folder instead,
            even if it started partway through.
          </p>
        </div>

        <div className="flex flex-col gap-1.5">
          <Label className="flex items-center gap-1.5"><AudioWaveform className="w-3.5 h-3.5 text-zinc-500" />Where Songs Are Cut</Label>
          <Button variant="outline" size="sm" className="w-fit" onClick={() => onOpenCalibration?.()}>
            Calibrate cuts
          </Button>
          <p className="text-xs text-zinc-500">
            If songs start with a bit of the one before, or lose their first moment, set the cut by eye on
            your own recordings.
          </p>
        </div>

        <div className="flex flex-col gap-1.5">
          <Label className="flex items-center gap-1.5"><CassetteTape className="w-3.5 h-3.5 text-zinc-500" />Record Button</Label>
          <Select
            value={recordStyle}
            onValueChange={(v) => onRecordStyleChange?.(v as RecordStyle)}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="vinyl">Vinyl record (spinning disc)</SelectItem>
              <SelectItem value="cassette">Cassette tape (turning reels)</SelectItem>
            </SelectContent>
          </Select>
          <p className="text-xs text-zinc-500">How the button in the sidebar looks and animates while recording.</p>
        </div>

        <div className="flex flex-col gap-1.5">
          <Label className="flex items-center gap-1.5"><ImageIcon className="w-3.5 h-3.5 text-zinc-500" />Album Art Size</Label>
          <Select
            value={thumbSize}
            onValueChange={(v) => onThumbSizeChange?.(v as ThumbSize)}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="small">Small (compact list)</SelectItem>
              <SelectItem value="medium">Medium</SelectItem>
              <SelectItem value="big">Big</SelectItem>
            </SelectContent>
          </Select>
          <p className="text-xs text-zinc-500">Size of the cover thumbnails in the recording list.</p>
        </div>
      </div>

      <Separator />

      {/* ── Advanced (rarely touched — de-emphasized) ── */}
      <div className="flex flex-col gap-3">
        <SectionHeader icon={Wrench} muted>Advanced</SectionHeader>

        <div className="flex flex-col gap-1.5">
          <Label className="flex items-center gap-1.5"><Cpu className="w-3.5 h-3.5 text-zinc-500" />ffmpeg Binary</Label>
          <div className="flex gap-2">
            <Input
              value={local.ffmpegPath}
              onChange={(e) => update({ ffmpegPath: e.target.value })}
              placeholder={resolvedPath || 'Auto-detect…'}
              className="flex-1 font-mono text-xs select-text"
            />
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="outline"
                  size="icon"
                  onClick={async () => {
                    const detected = await detect()
                    // Only clear the custom override if detection actually found something —
                    // a failed detect() shouldn't silently wipe a working custom path.
                    if (detected) update({ ffmpegPath: '' })
                  }}
                  disabled={detecting}
                >
                  <RefreshCw className={`w-4 h-4${detecting ? ' animate-spin' : ''}`} />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">Auto-detect ffmpeg</TooltipContent>
            </Tooltip>
          </div>
          {local.ffmpegPath.trim() !== '' && !isValidFfmpegPath(local.ffmpegPath.trim()) && (
            <p role="alert" className="text-xs text-[var(--rec-500)]">
              Not saved: enter the full path to ffmpeg.exe, or clear the field to auto-detect.
            </p>
          )}
          <p className="text-xs text-zinc-500 select-text">
            {local.ffmpegPath
              ? 'Custom path — clear the field to auto-detect.'
              : resolvedPath
                ? `Auto-detected: ${resolvedPath}`
                : 'Leave blank to auto-detect (bundled, then system PATH).'}
          </p>
        </div>

        <div className="flex flex-col gap-1.5">
          <Label className="flex items-center gap-1.5">
            <Clapperboard className="w-3.5 h-3.5 text-zinc-500" />
            Setup
          </Label>
          <Button
            variant="outline"
            size="sm"
            className="w-fit"
            onClick={() => onOpenWizard?.()}
          >
            Open setup wizard
          </Button>
          <p className="text-xs text-zinc-500">Re-run the first-time setup to change your audio device or save location.</p>
        </div>
      </div>

      <Separator />

      <UpdateSection
        autoCheck={local.autoCheckUpdates ?? true}
        onAutoCheckChange={(value) => update({ autoCheckUpdates: value })}
      />

      <Separator />

      <p className="text-xs text-zinc-500 select-text">
        Autotape 3000{appVersion ? ` v${appVersion}` : ''}
      </p>
    </div>
  )
}

import { resolveFfmpegPath } from './FfmpegResolver'
import { listDshowDevices, type ListingStatus } from './ffmpegRun'
import { log, logDebug, logWarn } from './log'
import { canCapturePlayer } from './PlayerHelper'
import { AUTO_DEVICE_ID, PLAYER_DEVICE_ID, PLAYER_DEVICE_NAME, isLoopbackDevice, parseDshowAudioNames, pickAutoDevice } from '../../shared/audioDevice'
import type { AudioDevice } from '../../shared/types'

export type { AudioDevice } from '../../shared/types'

/**
 * What can be recorded from: the player itself where Windows can do that, an "Automatic" entry (id
 * AUTO_DEVICE_ID) that names the device it currently stands for, and the DirectShow audio capture
 * devices ffmpeg lists.
 */
export async function listAudioDevices(): Promise<AudioDevice[]> {
  const binary = await resolveFfmpegPath()
  log(`[AudioDevices] ffmpeg path: ${binary}`)
  const { output, status } = await listDshowDevices(binary)
  if (status !== 'complete') logWarn(`[AudioDevices] device listing is ${status}`)
  logDebug(`[AudioDevices] dshow raw output: ${output.slice(0, 500)}`)
  const devices = buildDeviceList(parseDshowAudioNames(output), status)
  return canCapturePlayer() ? [{ id: PLAYER_DEVICE_ID, name: PLAYER_DEVICE_NAME }, ...devices] : devices
}

/**
 * The picker's device list for the given DirectShow device names.
 *
 * Robustness / pitfalls guarded against:
 * - A label that over-promises: the "Automatic" entry used to read "Default Audio Output", which
 *   it never was (DirectShow has no output capture). It now says which device it resolves to and,
 *   when that isn't a loopback device, that no virtual cable was found.
 * - Drift from what actually records: the entry is resolved with the same pickAutoDevice() the
 *   recorder uses, so the label and the capture can't disagree.
 * - Saved settings: the id stays 'default', so existing configs keep working.
 * - A broken ffmpeg looking like missing hardware: when ffmpeg itself could not run, the label
 *   says so and points at the setting to fix, instead of claiming no capture device exists.
 * - A cut-off list shown as the whole list: when the listing was killed by its timeout, the label
 *   says the list may be incomplete (and a run that printed nothing says it timed out), instead of
 *   claiming no virtual cable exists. Only a listing that ran to the end counts as complete. The
 *   status goes along as `listing`, so the window does not have to read it out of the label.
 */
export function buildDeviceList(names: readonly string[], status: ListingStatus = 'complete'): AudioDevice[] {
  const devices: AudioDevice[] = names.map((name) => ({ id: `dshow:audio=${name}`, name }))
  const auto = pickAutoDevice(devices)
  const incomplete = status === 'incomplete'

  let label: string
  if (!auto && status === 'failed') label = 'Automatic (ffmpeg couldn’t run — check its path in Settings)'
  else if (!auto && status === 'incomplete') label = 'Automatic (the device search timed out — try again)'
  else if (!auto) label = 'Automatic (no capture device found)'
  else if (isLoopbackDevice(auto.name)) label = `Automatic: ${auto.name}${incomplete ? ' (list may be incomplete)' : ''}`
  else label = `Automatic: ${auto.name} (no virtual cable found${incomplete ? ', list may be incomplete' : ''})`

  const automatic: AudioDevice = { id: AUTO_DEVICE_ID, name: label }
  if (status !== 'complete') automatic.listing = status
  return [automatic, ...devices]
}

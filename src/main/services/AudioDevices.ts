import { execFile } from 'child_process'
import { resolveFfmpegPath } from './FfmpegResolver'
import { log, logDebug, logWarn } from './log'
import { AUTO_DEVICE_ID, isLoopbackDevice, parseDshowAudioNames, pickAutoDevice } from '../../shared/audioDevice'
import type { AudioDevice } from '../../shared/types'

export type { AudioDevice } from '../../shared/types'

/**
 * Lists available DirectShow audio capture devices by asking ffmpeg, preceded by an "Automatic"
 * entry (id AUTO_DEVICE_ID) that names the device it currently stands for.
 */
export async function listAudioDevices(): Promise<AudioDevice[]> {
  const binary = await resolveFfmpegPath()
  log(`[AudioDevices] ffmpeg path: ${binary}`)
  const { output, failed } = await runFfmpeg(binary, ['-hide_banner', '-f', 'dshow', '-list_devices', 'true', '-i', 'dummy'])
  logDebug(`[AudioDevices] dshow raw output: ${output.slice(0, 500)}`)
  return buildDeviceList(parseDshowAudioNames(output), failed)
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
 */
export function buildDeviceList(names: readonly string[], ffmpegFailed = false): AudioDevice[] {
  const devices: AudioDevice[] = names.map((name) => ({ id: `dshow:audio=${name}`, name }))
  const auto = pickAutoDevice(devices)

  let label: string
  if (!auto && ffmpegFailed) label = 'Automatic (ffmpeg couldn’t run — check its path in Settings)'
  else if (!auto) label = 'Automatic (no capture device found)'
  else if (isLoopbackDevice(auto.name)) label = `Automatic: ${auto.name}`
  else label = `Automatic: ${auto.name} (no virtual cable found)`

  return [{ id: AUTO_DEVICE_ID, name: label }, ...devices]
}

/**
 * `ffmpeg -list_devices … -i dummy` always exits non-zero (there is no real input), so an error
 * alone does not mean failure. It failed only if it also produced no output at all (not found,
 * not executable, or killed by the timeout before printing anything).
 */
function runFfmpeg(binary: string, args: string[]): Promise<{ output: string; failed: boolean }> {
  return new Promise((resolve) => {
    execFile(binary, args, { timeout: 8000, windowsHide: true }, (err, stdout, stderr) => {
      const failed = Boolean(err) && !stdout && !stderr
      if (failed) {
        logWarn('[AudioDevices] ffmpeg could not list devices', err)
      }
      // Combine both streams — different ffmpeg builds write to different streams
      resolve({ output: `${stdout ?? ''}\n${stderr ?? ''}`, failed })
    })
  })
}

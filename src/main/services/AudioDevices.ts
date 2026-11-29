import { execFile } from 'child_process'
import { resolveFfmpegPath } from './FfmpegResolver'
import { log } from './log'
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
  const output = await runFfmpeg(binary, ['-hide_banner', '-f', 'dshow', '-list_devices', 'true', '-i', 'dummy'])
  log(`[AudioDevices] dshow raw output: ${output.slice(0, 500)}`)
  return buildDeviceList(parseDshowAudioNames(output))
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
 */
export function buildDeviceList(names: readonly string[]): AudioDevice[] {
  const devices: AudioDevice[] = names.map((name) => ({ id: `dshow:audio=${name}`, name }))
  const auto = pickAutoDevice(devices)

  let label: string
  if (!auto) label = 'Automatic (no capture device found)'
  else if (isLoopbackDevice(auto.name)) label = `Automatic: ${auto.name}`
  else label = `Automatic: ${auto.name} (no virtual cable found)`

  return [{ id: AUTO_DEVICE_ID, name: label }, ...devices]
}

function runFfmpeg(binary: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(binary, args, { timeout: 8000, windowsHide: true }, (err, stdout, stderr) => {
      if (err && !stdout && !stderr) {
        log(`[AudioDevices] ffmpeg spawn error: ${err.message}`)
      }
      // Combine both streams — different ffmpeg builds write to different streams
      resolve(`${stdout ?? ''}\n${stderr ?? ''}`)
    })
  })
}

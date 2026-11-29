/**
 * Audio capture device helpers shared by the main process (which lists devices and picks the one
 * "Automatic" stands for) and the renderer (which groups them in pickers).
 *
 * Capture is DirectShow via ffmpeg. DirectShow can only record from *input* devices, so there is
 * no such thing as "the default output": to record what the PC is playing you need a loopback
 * device (a virtual cable, or "Stereo Mix" where the sound driver offers one).
 */

/** Stored in settings as the device id when the user hasn't picked a specific device. */
export const AUTO_DEVICE_ID = 'default'

const LOOPBACK_HINTS = ['stereo mix', 'wave out', 'what u hear', 'loopback', 'virtual cable', 'vb-audio']

/** True for devices that capture what the PC plays (virtual cables, Stereo Mix) rather than a mic. */
export function isLoopbackDevice(name: string): boolean {
  const lower = name.toLowerCase()
  return LOOPBACK_HINTS.some((hint) => lower.includes(hint))
}

/**
 * The device "Automatic" resolves to: the first loopback device if there is one, otherwise the
 * first device Windows lists (which may well be a microphone), or null when there are none.
 *
 * Robustness / pitfalls guarded against:
 * - Silently recording the wrong thing: taking "the first device" alone picked a microphone on
 *   machines where a loopback device was listed later; loopback devices now win.
 * - Callers can tell the two outcomes apart (isLoopbackDevice on the result) so the UI can say
 *   so rather than imply the pick is always right.
 */
export function pickAutoDevice<T extends { name: string }>(devices: readonly T[]): T | null {
  return devices.find((d) => isLoopbackDevice(d.name)) ?? devices[0] ?? null
}

/**
 * Names of the DirectShow audio devices in the output of
 * `ffmpeg -f dshow -list_devices true -i dummy`, in listed order, without duplicates.
 *
 * Robustness / pitfalls guarded against:
 * - Video devices: only text from the "DirectShow audio devices" heading onward is scanned, so a
 *   camera is never offered as an audio source. (Older ffmpeg builds that print no heading are
 *   scanned whole.)
 * - Alternative-name lines (`Alternative name "@device_cm_…"`) and the `dummy` placeholder are
 *   skipped, as are blank names.
 */
export function parseDshowAudioNames(output: string): string[] {
  const headingIdx = output.indexOf('DirectShow audio devices')
  const section = headingIdx >= 0 ? output.slice(headingIdx) : output

  // [dshow @ addr]  "Device Name" — alternative-name lines have text before the first quote, so
  // the whitespace-then-quote anchor doesn't match them.
  const lineRe = /\[dshow[^\]]*\]\s+"([^"]+)"/g
  const names: string[] = []
  let m: RegExpExecArray | null
  while ((m = lineRe.exec(section)) !== null) {
    const name = m[1].trim()
    if (!name || name === 'dummy' || name.startsWith('@device_')) continue
    if (!names.includes(name)) names.push(name)
  }
  return names
}

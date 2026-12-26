/**
 * Audio capture device helpers shared by the main process (which lists devices and picks the one
 * "Automatic" stands for) and the renderer (which groups them in pickers).
 *
 * There are two ways to record. "The player" (PLAYER_DEVICE_ID) takes the sound of the app that is
 * playing, straight from Windows. Everything else is DirectShow via ffmpeg, which can only record from
 * *input* devices, so there is no such thing as "the default output": to record what the PC is playing
 * you need a loopback device (a virtual cable, or "Stereo Mix" where the sound driver offers one).
 */

/** Stored in settings as the device id for recording the player itself, whichever one is playing. */
export const PLAYER_DEVICE_ID = 'player'
/** What the pickers call it. */
export const PLAYER_DEVICE_NAME = 'Music player only'
/** What the recorder is given to record a player, followed by the player's app id. */
export const PLAYER_PREFIX = `${PLAYER_DEVICE_ID}:`

/**
 * What to give the recorder for this device setting, or null when the player isn't known yet. Two songs can
 * use the same recorder only when this is the same for both.
 */
export function captureSource(deviceId: string, playerAppId: string | undefined): string | null {
  if (deviceId !== PLAYER_DEVICE_ID) return deviceId
  const player = (playerAppId ?? '').trim().toLowerCase()
  return player ? PLAYER_PREFIX + player : null
}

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
 * - Video devices: ffmpeg prints devices in one of two layouts and both are handled, so a camera
 *   is never offered as an audio source. Older builds (≤ 4.x) group them under a "DirectShow
 *   audio devices" heading, so only text from that heading onward is scanned. Newer builds (5.x+,
 *   including the bundled one) print no headings and instead tag every line with its type, e.g.
 *   `"Name" (audio)` or `"Name" (video)`; only lines whose tag includes `audio` are kept.
 *   Without the tag handling, a camera would be listed as a capture device on the newer layout.
 * - Output with neither a heading nor a tag is scanned whole, as before.
 * - Alternative-name lines (`Alternative name "@device_cm_…"`) and the `dummy` placeholder are
 *   skipped, as are blank names.
 */
export function parseDshowAudioNames(output: string): string[] {
  const headingIdx = output.indexOf('DirectShow audio devices')
  const section = headingIdx >= 0 ? output.slice(headingIdx) : output

  // [dshow @ addr]  "Device Name" (audio) — alternative-name lines have text before the first
  // quote, so the whitespace-then-quote anchor doesn't match them. The trailing (type) is optional.
  const lineRe = /\[dshow[^\]]*\]\s+"([^"]+)"(?:[ \t]+\(([^)\r\n]*)\))?/g
  const names: string[] = []
  let m: RegExpExecArray | null
  while ((m = lineRe.exec(section)) !== null) {
    const name = m[1].trim()
    if (!name || name === 'dummy' || name.startsWith('@device_')) continue
    // A type tag always wins over the heading: a line tagged "(video)" is never an audio device,
    // even if it appears after the audio heading. Untagged lines (the old layout) are kept.
    const type = m[2]
    if (type !== undefined && !/\baudio\b/i.test(type)) continue
    if (!names.includes(name)) names.push(name)
  }
  return names
}

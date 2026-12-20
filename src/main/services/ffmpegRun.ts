import { execFile } from 'child_process'

/**
 * Run ffmpeg and hand back everything it printed (stdout and stderr together), whether or not it
 * exited cleanly. For probes, where ffmpeg exits with an error (no output file given) but still
 * prints the information we want. Never rejects; times out after 8 s.
 */
export function runFfmpegAsync(binary: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(binary, args, { windowsHide: true, timeout: 8_000 }, (_err, stdout, stderr) => {
      resolve(`${stdout ?? ''}\n${stderr ?? ''}`)
    })
  })
}

/** Longest the DirectShow device listing may run before it is cut off. */
export const DEVICE_LIST_TIMEOUT_MS = 8_000

/**
 * How a device listing ended.
 * - `complete`: ffmpeg ran to the end and printed what it had, so the list is the whole list.
 * - `incomplete`: ffmpeg was killed (the timeout, or anything else) and may have printed only part
 *   of the list. Whatever it printed is a lead, not the answer.
 * - `failed`: ffmpeg could not run, or printed nothing.
 * `incomplete` and `failed` both mean "unknown": neither may be stored as "there is no device".
 */
export type ListingStatus = 'complete' | 'incomplete' | 'failed'

export interface DeviceListing {
  /** stdout and stderr together: different ffmpeg builds write the list to different streams. */
  output: string
  status: ListingStatus
}

/**
 * Tell a finished device listing from a cut-off one.
 *
 * `ffmpeg -list_devices true -i dummy` can exit non-zero (there is no real input), so an error alone
 * says nothing. A run that Node killed (the timeout) has `killed` or `signal` set, which a normal
 * exit never has, and a crash exits non-zero without printing the end-of-listing line.
 */
export function classifyListing(err: Error | null, stdout: string, stderr: string): ListingStatus {
  let code: number | undefined
  if (err) {
    const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null }
    if (e.killed || e.signal) return 'incomplete'
    // A string code is a system error (ENOENT, EACCES, ...): the process never ran to the end.
    if (typeof e.code === 'string') return 'failed'
    if (typeof e.code === 'number') code = e.code
  }
  if (!stdout && !stderr) return 'failed'
  // ffmpeg ends a finished listing with "Error opening input: Immediate exit requested" (the bundled
  // build, run in this app, exits with code 0 after it). A non-zero exit that never printed it is a
  // crash part-way through the list. A build that exits 0 without the line is taken as finished.
  if (code !== undefined && code !== 0 && !LISTING_END_MARKER.test(`${stdout}\n${stderr}`)) return 'incomplete'
  return 'complete'
}

/** The line ffmpeg prints when a device listing has run to its end. */
const LISTING_END_MARKER = /Immediate exit requested/i

/**
 * Ask ffmpeg for the DirectShow device list. Never rejects.
 *
 * Robustness / pitfalls guarded against:
 * - A cut-off list taken for the whole list: the status says so (see classifyListing), so callers
 *   can refuse to treat it as final. Not reproduced on a slow machine; the distinction rests on
 *   Node's documented `killed` and `signal` fields on a timed-out child.
 * - A hang: the run is killed after DEVICE_LIST_TIMEOUT_MS.
 */
export function listDshowDevices(binary: string): Promise<DeviceListing> {
  return new Promise((resolve) => {
    execFile(
      binary,
      ['-hide_banner', '-f', 'dshow', '-list_devices', 'true', '-i', 'dummy'],
      { windowsHide: true, timeout: DEVICE_LIST_TIMEOUT_MS },
      (err, stdout, stderr) => {
        const out = String(stdout ?? '')
        const errText = String(stderr ?? '')
        resolve({ output: `${out}\n${errText}`, status: classifyListing(err, out, errText) })
      }
    )
  })
}

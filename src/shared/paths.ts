/**
 * Path checks shared by the main process (which enforces them when settings are saved) and the
 * Settings screen (which uses the same rule to tell the user a value wasn't accepted). Windows-only
 * app, so these are written for Windows paths and don't depend on the OS the code runs on.
 */

/** Longest path string accepted from the UI. Far above Windows' 260-character limit; just a sanity bound. */
export const MAX_PATH_INPUT_LENGTH = 1024

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f]/

/** `C:\folder`, `C:/folder` or a `\\server\share` UNC path. A bare `C:` or a relative path is not. */
export function isAbsoluteWindowsPath(p: string): boolean {
  if (typeof p !== 'string' || p.length > MAX_PATH_INPUT_LENGTH || CONTROL_CHARS.test(p)) return false
  return /^[a-zA-Z]:[\\/]/.test(p) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(p)
}

/**
 * A usable custom ffmpeg location: an absolute path to an .exe.
 *
 * Robustness / pitfalls guarded against:
 * - Running something unintended: this value is executed. A bare name ("ffmpeg") is resolved by
 *   Windows against the current directory and PATH, and a script or other file type isn't ffmpeg
 *   at all, so only a full path to an .exe is accepted. (Empty means "auto-detect" and is handled
 *   by the caller, not here.)
 */
export function isValidFfmpegPath(p: string): boolean {
  return isAbsoluteWindowsPath(p) && /\.exe$/i.test(p)
}

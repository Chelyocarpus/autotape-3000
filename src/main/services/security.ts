/**
 * Checks for data that crosses the renderer → main boundary. Kept free of Electron imports so they
 * can be unit-tested; index.ts wires them to the real window and IPC.
 */

/**
 * Whether a URL the page asked to open may be handed to the OS (default browser).
 *
 * Robustness / pitfalls guarded against:
 * - Dangerous schemes: shell.openExternal will launch whatever handles the scheme (`file:`,
 *   `ms-msdt:`, custom protocol handlers), so only plain web links pass.
 * - Misleading links: URLs with embedded credentials (`https://good.com@evil.com`) are refused.
 * - Garbage: anything that doesn't parse as an absolute URL is refused.
 */
export function isSafeExternalUrl(raw: unknown): boolean {
  if (typeof raw !== 'string' || raw.length > 2048) return false
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  return (url.protocol === 'https:' || url.protocol === 'http:') && url.username === '' && url.password === ''
}

export interface TrustedFrames {
  /** Origin of the dev server, when running under electron-vite dev. */
  devOrigin?: string
  /** `file://` URL of the packaged renderer's index.html. */
  indexFileUrl: string
}

/** True if a frame's URL is the app's own page (dev server origin, or the bundled index.html). */
export function isTrustedFrameUrl(frameUrl: unknown, trusted: TrustedFrames): boolean {
  if (typeof frameUrl !== 'string') return false
  let url: URL
  try {
    url = new URL(frameUrl)
  } catch {
    return false
  }
  if (trusted.devOrigin) {
    try {
      if (url.origin !== 'null' && url.origin === new URL(trusted.devOrigin).origin) return true
    } catch {
      /* malformed dev origin: fall through to the file check */
    }
  }
  url.hash = ''
  url.search = ''
  return url.protocol === 'file:' && url.href.toLowerCase() === trusted.indexFileUrl.toLowerCase()
}

export interface SenderLike {
  sender: unknown
  senderFrame?: { url: string } | null
}

export interface WindowLike {
  isDestroyed(): boolean
  webContents: unknown
}

/**
 * Whether an IPC message really comes from the app's own page in the main window.
 *
 * Robustness / pitfalls guarded against:
 * - Any other web contents or frame (a child window, an iframe, a page navigated away from the
 *   app) invoking a privileged handler: the sender must be the main window's own webContents AND
 *   the frame it came from must still be the app's page, since a navigation can leave the same
 *   webContents showing different content.
 * - A destroyed window or missing frame is "not trusted", never an exception.
 */
export function isTrustedSender(event: SenderLike, win: WindowLike | null, trusted: TrustedFrames): boolean {
  if (!win || win.isDestroyed()) return false
  if (event.sender !== win.webContents) return false
  return isTrustedFrameUrl(event.senderFrame?.url, trusted)
}

/** The longest span a trim may keep (24 h): well past any real recording, but a hard stop on absurd input. */
export const MAX_TRIM_SECONDS = 24 * 60 * 60
const MIN_TRIM_SPAN_SECONDS = 0.1

/** Throws if a trim range isn't two finite numbers with 0 <= start and a positive, bounded span. */
export function assertValidTrimRange(startSec: unknown, endSec: unknown): void {
  if (
    typeof startSec !== 'number' ||
    typeof endSec !== 'number' ||
    !Number.isFinite(startSec) ||
    !Number.isFinite(endSec) ||
    startSec < 0 ||
    endSec - startSec < MIN_TRIM_SPAN_SECONDS ||
    endSec > MAX_TRIM_SECONDS
  ) {
    throw new Error('Invalid trim range')
  }
}

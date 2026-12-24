/** Windows gives some apps an id that says nothing to a reader. Firefox uses a hash of its folder. */
const KNOWN = new Map([
  ['308046b0af4a39cb', 'Firefox'],
  ['msedge', 'Microsoft Edge'],
  ['chrome', 'Google Chrome']
])

/**
 * A readable name for the app id Windows gives a media player (its AppUserModelID).
 *
 * - `Spotify.exe` → Spotify
 * - `SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify` → Spotify (a Store app: the part after the "!",
 *   or the package name when that part is only "App")
 * - `Chromium.SQMKDU6YP47IOPXUYE7XS6SN3I` → Chromium (a browser adds a code for the installation)
 * - anything else is shown as it is
 */
export function appName(appId: string): string {
  const id = appId.trim()
  const known = KNOWN.get(id.toLowerCase())
  if (known) return known

  const store = /^([^!]+)_[a-z0-9]{13}!(.+)$/i.exec(id)
  if (store) {
    const [, pkg, app] = store
    return /^app$/i.test(app) ? (pkg.split('.').pop() ?? pkg) : app
  }

  const name = id.replace(/\.exe$/i, '').replace(/\.[A-Z0-9]{20,}$/, '')
  return KNOWN.get(name.toLowerCase()) ?? (name || id)
}

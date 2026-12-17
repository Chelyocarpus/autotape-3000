/** Where a saved recording lives, split for the hover card on a track. */
export interface EntryFileInfo {
  /** "Song.mp3" */
  fileName: string
  /** Everything before the file name, without the trailing separator. Empty for a bare name. */
  folder: string
  /** Upper-case extension ("MP3"), or '' when the name has none. */
  format: string
}

/**
 * Splits a saved file's path into name, folder and format. Returns null for an entry with no
 * file (skipped or failed). Handles both `\` and `/` — paths come from Windows, but the
 * renderer has no `path` module and must not throw on an unexpected shape.
 */
export function describeFile(filePath: string): EntryFileInfo | null {
  const path = filePath.trim()
  if (!path) return null
  const cut = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'))
  const fileName = path.slice(cut + 1)
  if (!fileName) return null
  const folder = cut > 0 ? path.slice(0, cut) : ''
  const dot = fileName.lastIndexOf('.')
  const ext = dot > 0 ? fileName.slice(dot + 1) : ''
  // A "." inside a long name with no real extension shouldn't print half the title as a format.
  const format = /^[A-Za-z0-9]{1,5}$/.test(ext) ? ext.toUpperCase() : ''
  return { fileName, folder, format }
}

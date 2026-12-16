/**
 * Folder templates: turn a pattern such as "{artist}/{album}" plus a recording's details into
 * a list of safe folder names. Pure string logic with no Node imports, so the main process
 * (which builds the real path) and the Settings preview (which only displays an example) run
 * the exact same code and can never disagree about where a file will land.
 *
 * Tokens: {artist} {album} {date} (2026-10-01) {year} {month} (01-12) {day} (01-31).
 * "/" or "\" separates folders. An empty template means "no subfolders".
 */

export interface FolderContext {
  artist: string
  album: string
  /** When the recording started (ms since epoch). Local time is used for the date tokens. */
  recordedAt: number
}

/** A preset is just a named template; the setting stores the template itself. */
export interface FolderPreset {
  id: string
  label: string
  template: string
}

export const FOLDER_PRESETS: readonly FolderPreset[] = [
  { id: 'flat', label: 'One folder (no subfolders)', template: '' },
  { id: 'artist', label: 'By artist', template: '{artist}' },
  { id: 'artist-album', label: 'By artist, then album', template: '{artist}/{album}' },
  { id: 'date', label: 'By recording date', template: '{date}' },
  { id: 'month', label: 'By year, then month', template: '{year}/{month}' },
  { id: 'date-artist', label: 'By date, then artist', template: '{date}/{artist}' }
]

export const CUSTOM_PRESET_ID = 'custom'

/** Tokens shown as help next to the custom field. */
export const FOLDER_TOKENS: readonly { token: string; meaning: string }[] = [
  { token: '{artist}', meaning: 'artist' },
  { token: '{album}', meaning: 'album' },
  { token: '{date}', meaning: 'recording date, 2026-10-01' },
  { token: '{year}', meaning: 'year' },
  { token: '{month}', meaning: 'month, 01–12' },
  { token: '{day}', meaning: 'day, 01–31' }
]

/** Which preset a stored template corresponds to, or 'custom' if it matches none. */
export function presetIdFor(template: string): string {
  const t = (template ?? '').trim()
  return FOLDER_PRESETS.find((p) => p.template === t)?.id ?? CUSTOM_PRESET_ID
}

// ─── Limits ─────────────────────────────────────────────────────────────────
/** Longest template text considered; the rest is ignored. */
export const MAX_TEMPLATE_LENGTH = 200
/** Deepest folder nesting produced; deeper levels are dropped. */
export const MAX_FOLDER_DEPTH = 4
/** Longest single folder name, in characters. */
export const MAX_SEGMENT_LENGTH = 80

const INVALID_CHARS = /[/\\:*?"<>|]/g
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f]/g
/** Names Windows reserves for devices; a folder called "CON" can't be created or opened normally. */
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(\..*)?$/i

/**
 * Make one string safe to use as ONE folder name. Returns '' when nothing usable is left, so
 * the caller can substitute a readable fallback.
 *
 * Robustness / pitfalls guarded against:
 * - Path separators and Windows-invalid characters (artist/album come from the playing app's
 *   media metadata, which any local program can set) become "_", so a value can never add
 *   folder levels of its own — "AC/DC" is one folder, "AC_DC".
 * - A name made only of dots ("." / "..") would mean "this/parent folder" — dropped.
 * - Windows silently strips trailing dots and spaces from folder names, which can make two
 *   different names collide or point somewhere unexpected — stripped here, explicitly.
 * - Reserved device names (CON, NUL, COM1 …, including the superscript forms COM¹ COM² COM³ and
 *   LPT¹ LPT² LPT³ that Windows also reserves) are prefixed with "_" so the folder can exist.
 * - Over-long names are cut to MAX_SEGMENT_LENGTH (and re-trimmed after cutting). A cut that
 *   would leave half an emoji (a lone surrogate) drops that half, so two different names can't
 *   both end in the same replacement character and land in one folder.
 */
export function sanitizeSegment(raw: string): string {
  let s = (raw ?? '').replace(CONTROL_CHARS, '').replace(INVALID_CHARS, '_')
  const trim = (v: string): string => v.replace(/^\s+/, '').replace(/[\s.]+$/, '')
  s = trim(s)
  if (!s || /^\.+$/.test(s)) return ''
  if (s.length > MAX_SEGMENT_LENGTH) {
    let cut = s.slice(0, MAX_SEGMENT_LENGTH)
    if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1)
    s = trim(cut)
  }
  if (!s) return ''
  if (RESERVED_NAME.test(s)) s = `_${s}`
  return s
}

const pad2 = (n: number): string => String(n).padStart(2, '0')

function dateParts(recordedAt: number): { year: string; month: string; day: string } {
  // A missing or invalid timestamp falls back to "now" rather than producing "NaN" folders.
  const d = Number.isFinite(recordedAt) && recordedAt > 0 ? new Date(recordedAt) : new Date()
  return { year: String(d.getFullYear()), month: pad2(d.getMonth() + 1), day: pad2(d.getDate()) }
}

/**
 * Expand a template into folder names (outermost first). Always returns safe, non-empty names,
 * at most MAX_FOLDER_DEPTH of them; an empty or blank template returns [] (no subfolders).
 *
 * Robustness / pitfalls guarded against:
 * - Template text is length-capped and depth-capped, so a pasted essay can't create a deep tree.
 * - Each token VALUE is sanitized on its own before it is joined into the segment (see
 *   sanitizeSegment), and then the whole segment is sanitized again, so neither hostile
 *   metadata nor hostile template text can inject separators or "..".
 * - Unknown tokens expand to nothing rather than appearing literally; a level that ends up
 *   empty is dropped instead of becoming a nameless folder.
 * - Missing artist/album become "Unknown Artist" / "Unknown Album", so every recording still
 *   lands somewhere predictable.
 * - The date is the recording's START time in local time, passed in by the caller — not read from
 *   the clock here — so one recording resolves to the same folder every time it is asked (a
 *   track that crosses midnight must not move between the duplicate check and the final save).
 */
export function expandFolderTemplate(template: string, ctx: FolderContext): string[] {
  const text = (template ?? '').slice(0, MAX_TEMPLATE_LENGTH).trim()
  if (!text) return []

  const { year, month, day } = dateParts(ctx.recordedAt)
  const value = (token: string): string => {
    switch (token.toLowerCase()) {
      case 'artist': return sanitizeSegment(ctx.artist) || 'Unknown Artist'
      case 'album': return sanitizeSegment(ctx.album) || 'Unknown Album'
      case 'year': return year
      case 'month': return month
      case 'day': return day
      case 'date': return `${year}-${month}-${day}`
      default: return ''
    }
  }

  const segments: string[] = []
  for (const part of text.split(/[\\/]+/)) {
    if (segments.length >= MAX_FOLDER_DEPTH) break
    const expanded = part.replace(/\{([a-zA-Z]+)\}/g, (_m, token: string) => value(token))
    const safe = sanitizeSegment(expanded)
    if (safe) segments.push(safe)
  }
  return segments
}

/** Display-only example path for the Settings preview ("D:\Music\Daft Punk\Discovery\…"). */
export function previewFolderPath(outputDir: string, template: string, ctx: FolderContext, fileName: string): string {
  const base = (outputDir ?? '').replace(/[\\/]+$/, '')
  return [base, ...expandFolderTemplate(template, ctx), fileName].filter(Boolean).join('\\')
}

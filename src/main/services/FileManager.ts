import { existsSync, mkdirSync } from 'fs'
import { join, extname, basename, dirname, resolve, relative, isAbsolute } from 'path'
import { expandFolderTemplate } from '../../shared/folderTemplate'
import { getAudioFormat } from '../../shared/audioFormats'
import type { DuplicateAction, MediaFormat } from '../../shared/types'
import { log, logWarn } from './log'

export type { DuplicateAction, MediaFormat } from '../../shared/types'

export interface OutputFileOptions {
  outputDir: string
  artist: string
  title: string
  format: MediaFormat
  duplicateAction: DuplicateAction
  /** Album of the track, for {album} in folderTemplate. */
  album?: string
  /** When the recording started (ms), for the date tokens in folderTemplate. Defaults to now. */
  recordedAt?: number
  /** Subfolders under outputDir to save into, e.g. "{artist}/{album}". Empty/omitted = none. */
  folderTemplate?: string
  /**
   * Paths a caller has already claimed for an in-flight write (e.g. an encode
   * still running) but that don't exist on disk yet. Treated as taken alongside
   * existsSync() — see resolveOutputPath's doc comment for why this is needed.
   */
  reservedPaths?: Pick<ReadonlySet<string>, 'has'>
  /**
   * The song is missing its start or its end: save it under "_partial" inside outputDir (the folder
   * template still applies inside it). Duplicates are judged there, apart from whole songs.
   */
  partial?: boolean
}

/** Where songs that are missing their start or end go, directly under the output folder. */
export const PARTIAL_FOLDER_NAME = '_partial'

const INVALID_CHARS = /[/\\:*?"<>|]/g
const FALLBACK_BASE_NAME = 'Unknown Artist - Unknown Title'

function sanitize(s: string): string {
  const cleaned = (s ?? '').replace(INVALID_CHARS, '_').trim()
  // artist/title come from GSMTC media-session metadata, which any local app can
  // set — reject a value that's nothing but dots (e.g. "..") since that's the
  // exact sequence that means "parent directory" if it ever became a whole path
  // segment, even though it's inert as a fragment inside "Artist - Title".
  return /^\.+$/.test(cleaned) ? '' : cleaned
}

export function buildBaseName(artist: string, title: string): string {
  const a = sanitize(artist) || 'Unknown Artist'
  const t = sanitize(title) || 'Unknown Title'
  return `${a} - ${t}`
}

/**
 * Joins `fileName` under `outputDir` and verifies the result still resolves
 * directly inside `outputDir` — a structural guard against path traversal
 * that's independent of sanitize()'s character stripping, so it still holds
 * if that regex is ever loosened, bypassed, or fed something it doesn't
 * anticipate (e.g. a raw separator smuggled in some other encoding). Falls
 * back to a fixed safe name rather than throwing, since callers don't expect
 * this to fail and an uncaught exception here would crash the recording loop.
 */
function buildCandidatePath(outputDir: string, fileName: string, rootDir: string = outputDir): string {
  const resolvedDir = resolve(outputDir)
  const safeName = basename(fileName)
  const candidate = resolve(resolvedDir, safeName)
  // Two independent checks: the file sits directly in the folder asked for, AND that folder is
  // the output root or somewhere inside it (folder templates add levels, so "directly inside
  // outputDir" is no longer the whole story).
  if (dirname(candidate) !== resolvedDir || !isInside(resolve(rootDir), candidate)) {
    logWarn(`[FileManager] Rejected output path that escaped outputDir: "${fileName}"`)
    return join(resolve(rootDir), FALLBACK_BASE_NAME + extname(fileName))
  }
  return join(outputDir, safeName)
}

/** True if `target` is `root` itself or lies inside it. Uses relative() so it holds for any
 *  spelling of the same location (case differences, "." segments, trailing separators). */
function isInside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** Windows' classic path limit is 260 characters including the terminator; stay clear of it. */
const MAX_PATH_CHARS = 240
/** Folder names are shortened to this when the full path would be too long. */
const SHRUNK_SEGMENT_LENGTH = 24

/**
 * Work out which directory a track belongs in: outputDir plus the folders the template yields.
 *
 * Robustness / pitfalls guarded against:
 * - Over-long paths: deep or long folder names + a long file name can pass Windows' path limit,
 *   after which the write fails. Folder names are first shortened, and if that is not enough
 *   the file goes straight in outputDir — saving somewhere sensible beats losing the recording.
 * - Containment: every folder name already went through sanitizeSegment (no separators, no ".."),
 *   and buildCandidatePath re-verifies the final location is inside outputDir regardless.
 * - A base folder (outputDir, or "_partial" inside it) that is itself the fallback: a partial song
 *   never falls back past "_partial" into the folder of whole songs, and a whole song never lands
 *   in "_partial" through a template folder of that name.
 */
function resolveTargetDir(outputDir: string, segments: string[], longestFileName: string): string {
  if (segments.length === 0) return outputDir
  const fits = (parts: string[]): boolean =>
    join(resolve(outputDir), ...parts, longestFileName).length <= MAX_PATH_CHARS
  if (fits(segments)) return join(outputDir, ...segments)

  const shrunk = segments.map((s) => s.slice(0, SHRUNK_SEGMENT_LENGTH).replace(/[\s.]+$/, '') || '_')
  if (fits(shrunk)) {
    log(`[FileManager] Shortened folder names to keep the path under ${MAX_PATH_CHARS} characters`)
    return join(outputDir, ...shrunk)
  }
  logWarn('[FileManager] Path too long even with short folder names — saving directly in the output folder')
  return outputDir
}

/**
 * Create the folder a resolved output path will be written into. Resolving a path deliberately
 * does NOT create subfolders (a recording that is then skipped as a duplicate, or discarded as
 * too short, would otherwise leave an empty "Artist/Album" folder behind); the caller invokes
 * this right before it writes. Recursive, so it is safe if another recording just made it.
 */
export function ensureParentDir(filePath: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
}

/**
 * Resolves the final output path for a track, handling duplicates.
 * Returns null if the file should be skipped (duplicate action = skip and file exists).
 * Safe to call just to look: it creates outputDir, and changes nothing else on disk.
 *
 * Robustness / pitfalls guarded against:
 * - Losing the old song when the new one can't be saved: with 'overwrite' the path of the existing file
 *   is returned and the file is left alone. Every writer finishes the new song under another name first
 *   and then replaces the old one in one step (see runToTempThenReplace).
 * - TOCTOU race between two concurrent callers targeting the same artist+title:
 *   this only checks existsSync(), but the caller's actual write (an mp3 encode
 *   can take real seconds) happens well after this returns. Two callers racing
 *   for the same track identity — e.g. a song replayed while its first
 *   recording is still encoding, each finalized by TrackSplitter's detached,
 *   unserialized background task — would otherwise both see "not on disk yet"
 *   and resolve to the identical candidate, so the second write silently
 *   clobbers the first instead of getting "(2)". `reservedPaths` lets a caller
 *   that holds a path for an in-flight write make later calls see it as taken,
 *   closing that gap. It's the caller's responsibility to reserve/release it
 *   (see SongFiles) — this function only reads it. 'overwrite' returns the path
 *   all the same, and SongFiles makes the second write wait for the first.
 */
export function resolveOutputPath(opts: OutputFileOptions): string | null {
  const { outputDir, artist, title, format, duplicateAction, reservedPaths } = opts
  const isTaken = (p: string): boolean => existsSync(p) || (reservedPaths?.has(p) ?? false)

  mkdirSync(outputDir, { recursive: true })

  const baseName = buildBaseName(artist, title)
  const ext = getAudioFormat(format).extension

  // Subfolders from the template (artist, album, date …). Duplicates are judged inside the
  // folder a track would be saved to, so the same song recorded on two different days (with
  // date folders) is not treated as a duplicate of the first.
  const segments = expandFolderTemplate(opts.folderTemplate ?? '', {
    artist,
    album: opts.album ?? '',
    recordedAt: opts.recordedAt ?? Date.now()
  })
  // A partial song's folders live inside "_partial". Its too-long-path fallback is "_partial"
  // itself, so it never ends up among the whole songs. buildCandidatePath still checks every
  // result against outputDir.
  // Whole songs keep out of "_partial": a template folder that happens to have that name (an artist
  // called "_partial", NTFS ignores case) gets an underscore, so the folder holds partial songs only.
  if (!opts.partial && segments.length > 0 && segments[0].toLowerCase() === PARTIAL_FOLDER_NAME) {
    segments[0] = `${segments[0]}_`
  }
  const baseDir = opts.partial ? join(outputDir, PARTIAL_FOLDER_NAME) : outputDir
  // Reserve room for the longest name this call may try: the "(1000)" increment suffix.
  const targetDir = resolveTargetDir(baseDir, segments, `${baseName} (1000)${ext}`)
  const candidate = buildCandidatePath(targetDir, `${baseName}${ext}`, outputDir)

  if (!isTaken(candidate)) {
    return candidate
  }

  // File exists — apply duplicate action
  switch (duplicateAction) {
    case 'skip':
      return null // caller should skip recording

    case 'overwrite':
      return candidate // replaced by the caller once the new song is complete

    case 'increment': {
      // Bounded so a pathological run of collisions (or a repeatedly-escaping
      // candidate — see buildCandidatePath's fallback) can't spin forever.
      const MAX_INCREMENT_ATTEMPTS = 1000
      for (let i = 2; i <= MAX_INCREMENT_ATTEMPTS; i++) {
        const attempt = buildCandidatePath(targetDir, `${baseName} (${i})${ext}`, outputDir)
        if (!isTaken(attempt)) return attempt
      }
      // Give up finding a free "(n)" slot — fall back to a timestamped name so
      // we still terminate and return a usable, near-certainly-unique path.
      return buildCandidatePath(targetDir, `${baseName} (${Date.now()})${ext}`, outputDir)
    }
  }
}

/**
 * Returns the ext without the dot, based on the existing file path.
 */
export function swapExtension(filePath: string, newExt: string): string {
  const dir = dirname(filePath)
  const base = basename(filePath, extname(filePath))
  return join(dir, `${base}.${newExt}`)
}

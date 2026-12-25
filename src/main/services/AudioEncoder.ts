import { execFile } from 'child_process'
import { chmodSync, renameSync, statSync, unlinkSync } from 'fs'
import { getFfmpegPath } from './FfmpegResolver'
import { logWarn } from './log'
import { partOf, type LosslessSource } from './LosslessSourceCache'
import { runFfmpegAsync } from './ffmpegRun'
import { audioFormatOfPath, getAudioFormat, usesBitrate, type MediaFormat } from '../../shared/audioFormats'

/** The tags a saved song gets. Every field is optional; an empty one is left out of the file. */
export interface EncodeTags {
  title?: string
  artist?: string
  album?: string
  /** A local image file to embed as the front cover. */
  coverPath?: string
}

export interface EncodeRequest {
  /** Must be a format that is encoded (not a plain copy). */
  format: MediaFormat
  /** The captured, lossless recording. */
  input: string
  /** Where the finished file goes. Written only when it is complete. */
  output: string
  bitrateKbps: number
  /** Skip this many seconds at the start of the input. */
  startSec?: number
  /** Keep at most this many seconds of the input. */
  durationSec?: number
  tags?: EncodeTags
}

/** Moves a finished file to its final name, or somewhere else if the caller wants that. Throws when it can't. */
export type PlaceFile = (from: string, to: string) => void

/** An encode or a trim of a few minutes of audio is seconds; this only stops a hung ffmpeg. */
const FFMPEG_TIMEOUT_MS = 120_000
/** How long to wait before each new try at a move that Windows refused, about two seconds in all. */
const MOVE_RETRY_MS = [100, 300, 600, 1000]
/** A tag value longer than this is cut: it is a title, not a document, and every value is a command-line argument. */
const MAX_TAG_LENGTH = 1024

/**
 * Make a tag value safe to hand to ffmpeg as one command-line argument.
 * - A NUL character makes Node refuse to start the process at all, so a title containing one
 *   (any local app can set it) would fail the whole save. Other control characters are dropped too;
 *   tab and newline stay.
 * - A lone surrogate half cannot be turned into the Windows argument text; it becomes U+FFFD.
 * - Length is capped (by character, so a pair is never split).
 * Returns undefined for a value that is empty after this, so no empty tag is written.
 */
export function sanitizeTagValue(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  // eslint-disable-next-line no-control-regex
  const cleaned = value.toWellFormed().replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim()
  const capped = Array.from(cleaned).slice(0, MAX_TAG_LENGTH).join('').trim()
  return capped === '' ? undefined : capped
}

function seconds(n: number): string {
  return n.toFixed(3)
}

/**
 * The ffmpeg arguments that turn the input audio into this format, ending with the muxer. The muxer
 * is always named, so the temp file's name does not decide the container.
 * - MP3: ID3v2.3 (the version Windows Explorer reads), at the chosen bitrate in average-bitrate mode.
 * - FLAC: lossless; level 5 is ffmpeg's default and a fair size/speed balance.
 * - Opus: libopus only takes 48 kHz (and a few lower rates), so the capture rate, which follows the
 *   device, is converted explicitly.
 * - AAC: ffmpeg's own encoder in an M4A file (the "ipod" muxer, which writes M4A). No faststart
 *   option: it would rewrite the whole file after the encode, the very thing this encoder avoids.
 */
function audioCodecArgs(format: MediaFormat, bitrateKbps: number): string[] {
  switch (format) {
    case 'mp3':
      return ['-codec:a', 'libmp3lame', '-b:a', `${bitrateKbps}k`, '-abr', '1', '-id3v2_version', '3', '-f', 'mp3']
    case 'flac':
      return ['-codec:a', 'flac', '-compression_level', '5', '-f', 'flac']
    case 'opus':
      return ['-codec:a', 'libopus', '-b:a', `${bitrateKbps}k`, '-vbr', 'on', '-ar', '48000', '-f', 'opus']
    case 'm4a':
      return ['-codec:a', 'aac', '-b:a', `${bitrateKbps}k`, '-f', 'ipod']
    case 'wav':
      throw new Error('WAV is copied, not encoded')
    default: {
      const unreachable: never = format
      throw new Error(`No encoder for format: ${String(unreachable)}`)
    }
  }
}

function metadataArgs(tags: EncodeTags | undefined): string[] {
  const out: string[] = []
  const add = (key: string, value: string | undefined): void => {
    const clean = sanitizeTagValue(value)
    if (clean !== undefined) out.push('-metadata', `${key}=${clean}`)
  }
  add('title', tags?.title)
  add('artist', tags?.artist)
  add('album', tags?.album)
  return out
}

/**
 * Marks the cover stream as an attached picture. MP3 and FLAC also say it is the front cover (their
 * picture type comes from the stream's comment); an M4A cover has no such type.
 */
function coverStreamArgs(format: MediaFormat): string[] {
  const args = ['-c:v', 'copy', '-disposition:v', 'attached_pic']
  if (format === 'mp3' || format === 'flac') args.push('-metadata:s:v', 'title=Cover', '-metadata:s:v', 'comment=Cover (front)')
  return args
}

/**
 * The full ffmpeg arguments for one encode. Pure, so the exact command can be tested.
 * `tmpOutput` is where ffmpeg writes; the muxer is named explicitly so its extension doesn't matter.
 */
export function buildEncodeArgs(req: EncodeRequest, tmpOutput: string, withCover: boolean): string[] {
  const cover = withCover && getAudioFormat(req.format).embedsCover ? req.tags?.coverPath : undefined
  return [
    '-y',
    ...(req.startSec !== undefined && req.startSec > 0 ? ['-ss', seconds(req.startSec)] : []),
    ...(req.durationSec !== undefined ? ['-t', seconds(req.durationSec)] : []),
    '-i', req.input,
    ...(cover ? ['-i', cover] : []),
    '-map', '0:a',
    ...(cover ? ['-map', '1:v', ...coverStreamArgs(req.format)] : []),
    ...audioCodecArgs(req.format, req.bitrateKbps),
    ...metadataArgs(req.tags),
    tmpOutput
  ]
}

/**
 * An error for the user's list and the log. execFile's own message is "Command failed: <the whole
 * command line>", which here contains the song's title and artist and paths, so it is replaced by
 * the last lines ffmpeg printed. `killed` and `code` are kept: callers decide on them.
 */
function toFfmpegError(err: Error & { killed?: boolean; code?: unknown }, stderr: string | Buffer | undefined): Error {
  let message: string
  if (err.killed) {
    message = `ffmpeg took longer than ${FFMPEG_TIMEOUT_MS / 1000} seconds and was stopped`
  } else {
    const tail = String(stderr ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(-2)
      .join(' ')
    const firstLine = err.message.split('\n')[0]
    message = tail
      ? `ffmpeg failed: ${tail}`
      : firstLine.startsWith('Command failed:')
        ? `ffmpeg exited with code ${String(err.code)}`
        : firstLine
  }
  return Object.assign(new Error(message.slice(0, 500)), { killed: err.killed, code: err.code })
}

function runFfmpeg(binary: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { windowsHide: true, timeout: FFMPEG_TIMEOUT_MS }, (err, _stdout, stderr) => {
      if (err) reject(toFfmpegError(err, stderr))
      else resolve()
    })
  })
}

/** The finished file is fine, but it could not be moved to its final name. Has the message and code of the move's own error. */
export class MoveError extends Error {
  readonly code?: string
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.code = (cause as NodeJS.ErrnoException | undefined)?.code
  }
}

/** Running ffmpeg again cannot help: it timed out, cannot be started, or did its work and only the move failed. */
function isHopeless(err: unknown): boolean {
  if (err instanceof MoveError) return true
  const e = err as NodeJS.ErrnoException & { killed?: boolean }
  return e.killed === true || e.code === 'ENOENT'
}

function removeQuietly(path: string): void {
  try { unlinkSync(path) } catch { /* not there, or not ours to worry about */ }
}

/**
 * Move a finished song onto its final name, also when the song there now is write-protected: the user
 * chose to replace it, and Windows refuses to rename over such a file.
 *
 * Robustness / pitfalls guarded against:
 * - The old song lost when the new one can't take its place: it is never deleted first. The rename
 *   replaces it in one step or fails and leaves it, for example while a player has it open.
 * - A protection taken off for nothing: only a file that is write-protected is touched, only after the
 *   rename was refused, and it is protected again when the second try fails too.
 */
export function replaceSong(tmpPath: string, finalPath: string): void {
  try {
    renameSync(tmpPath, finalPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if ((code !== 'EPERM' && code !== 'EACCES') || !isWriteProtected(finalPath)) throw err
    chmodSync(finalPath, 0o666)
    try {
      renameSync(tmpPath, finalPath)
    } catch (again) {
      try {
        chmodSync(finalPath, 0o444)
      } catch (err) {
        // The caller gets the rename's own error, which says more.
        logWarn('[AudioEncoder] the write protection of the old song could not be put back', err)
      }
      throw again
    }
  }
}

/**
 * Put a new recording in its place like replaceSong. When the old song can't be replaced (a player has
 * it open), the new one goes to `nextFreePath()` instead. Returns where it is now.
 *
 * Robustness / pitfalls guarded against:
 * - The new recording lost because of the old one: a finished song is never thrown away while it can
 *   still be saved next to it. The old song stays as it was.
 * - A second name for another problem (full disk, folder gone): only when Windows refused the rename and
 *   something is at `finalPath`. Otherwise, and when there is no other name or that fails too, the first
 *   error is reported and the finished file is still at `tmpPath`.
 * - Overwriting a third song: the free name is asked for and used without a pause in between, so nothing
 *   else in this app can take it.
 */
export function placeSong(tmpPath: string, finalPath: string, nextFreePath: () => string | null): string {
  try {
    replaceSong(tmpPath, finalPath)
    return finalPath
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if ((code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') || !exists(finalPath)) throw err
    try {
      const free = nextFreePath()
      if (!free || free === finalPath) throw err
      renameSync(tmpPath, free)
      logWarn('[AudioEncoder] the old song could not be replaced, saved the new one next to it', err)
      return free
    } catch {
      throw err
    }
  }
}

/**
 * Put a recording that could not be cut to its song in its place. It can hold minutes of the song before, so
 * it never replaces a song: with one at `finalPath` it goes to `nextFreePath()`. Returns where it is now.
 *
 * Robustness / pitfalls guarded against:
 * - A good old song lost for a worse new file (#70): anything at `finalPath` stays, whatever the settings say.
 * - The recording lost: when there is no other name or the rename fails, the error is reported and the file is
 *   still at `tmpPath`.
 * - Overwriting a third song: the name is checked and used without a pause in between, so nothing else in
 *   this app can take it.
 */
export function placeUncut(tmpPath: string, finalPath: string, nextFreePath: () => string | null): string {
  const path = exists(finalPath) ? nextFreePath() : finalPath
  if (!path) throw new Error('No free name for the recording')
  renameSync(tmpPath, path)
  return path
}

/**
 * Move a finished file with `place`, and try again for about two seconds while Windows refuses it: a virus
 * scanner or the search index often has a new file open for a moment.
 *
 * Robustness / pitfalls guarded against:
 * - A good file given up for a lock that lasts a moment: refused moves (EPERM, EACCES, EBUSY) are tried again.
 *   Another problem (full disk, folder gone) is reported at once.
 * - Waiting for ever: MOVE_RETRY_MS bounds the number of tries. Then the last error is thrown as a MoveError.
 * - Moving twice: a try that throws has moved nothing, so the next one starts from the same state. `place` looks
 *   at the target and asks for a free name again each time, because both can have changed during the wait.
 * - A failed move taken for a failed ffmpeg run, which made callers do or drop good work: only a move throws MoveError.
 * - Another write to the target during the wait: not handled here, callers hold the path (SongFiles).
 */
export async function moveIntoPlace(from: string, to: string, place: PlaceFile): Promise<void> {
  for (let tries = 0; ; tries++) {
    try {
      place(from, to)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      const refused = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'
      if (!refused || tries >= MOVE_RETRY_MS.length) throw new MoveError(err)
      await new Promise((resolve) => setTimeout(resolve, MOVE_RETRY_MS[tries]))
    }
  }
}

function exists(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

function isWriteProtected(path: string): boolean {
  try {
    return (statSync(path).mode & 0o222) === 0
  } catch {
    return false
  }
}

/**
 * Run ffmpeg into `tmpPath`, check the result, then move it onto `finalPath`.
 *
 * Robustness / pitfalls guarded against:
 * - A half-written song reported as saved: ffmpeg never writes to `finalPath`. It writes `tmpPath`,
 *   and only a file that exists and is not empty is renamed over `finalPath`. A crash or a failure
 *   before the rename leaves `finalPath` exactly as it was (a retrim keeps the original song).
 * - ffmpeg "succeeding" without producing a file: the exit code alone is not trusted; the file is
 *   checked afterwards, and a missing or empty one is an error.
 * - A leftover temp file after a failure: it is removed on every error path (a stale one from an
 *   earlier crash is cleared first, so it can never be mistaken for this run's output).
 * - The rename failing (the destination is open in a player, no permission): tried again for a moment, then
 *   reported as a MoveError (see moveIntoPlace), and the temp file is removed, so nothing is left half-done
 *   and the caller does not say "saved".
 *   How it is moved is up to `place`: a trim keeps to a plain rename, so it never changes a
 *   write-protected song or makes a second one; a new recording can use placeSong.
 * - A concurrent write to the same `finalPath`: not handled here. Callers hold the path (the splitter
 *   reserves it, trims claim the file), so two runs never share a temp or final path.
 */
export async function runToTempThenReplace(
  binary: string,
  args: string[],
  tmpPath: string,
  finalPath: string,
  place: PlaceFile = renameSync
): Promise<void> {
  removeQuietly(tmpPath)
  try {
    await runFfmpeg(binary, args)
    const size = statSync(tmpPath).size
    if (size <= 0) throw new Error('ffmpeg produced an empty file')
    await moveIntoPlace(tmpPath, finalPath, place)
  } catch (err) {
    removeQuietly(tmpPath)
    throw err
  }
}

function validateRequest(req: EncodeRequest): void {
  if (!getAudioFormat(req.format).encoded) throw new Error(`${req.format} is not an encoded format`)
  // FLAC has no bitrate, so whatever the setting holds is ignored for it.
  if (usesBitrate(getAudioFormat(req.format)) && (!Number.isFinite(req.bitrateKbps) || req.bitrateKbps <= 0)) {
    throw new Error('Invalid bitrate')
  }
  if (req.startSec !== undefined && (!Number.isFinite(req.startSec) || req.startSec < 0)) throw new Error('Invalid start time')
  if (req.durationSec !== undefined && (!Number.isFinite(req.durationSec) || req.durationSec <= 0)) throw new Error('Invalid length')
}

/**
 * Encode a recording into its final file, with its tags and cover, in one ffmpeg run.
 *
 * Robustness / pitfalls guarded against:
 * - The file being written twice (encode, then rewrite to add tags): everything goes in the one run,
 *   so there is no second full read and rewrite, and no point where a crash leaves a song without
 *   tags that was already reported as saved.
 * - A cover ffmpeg cannot use (corrupt, unknown format): the encode is tried once more without it, so
 *   the song is saved with its text tags instead of lost. Safe to repeat: the first attempt only ever
 *   wrote the temp file, which is cleared before the second. Not repeated when ffmpeg timed out or
 *   cannot be started: that would double the wait, or fail the same way.
 * - A good cover dropped because the finished song could not be moved: that is not the cover's fault, so
 *   the move is tried again, never the encode (see moveIntoPlace).
 * - Nonsense numbers (NaN, negative, zero length) and tag text a command line cannot carry (NUL,
 *   lone surrogates, huge values): rejected or cleaned before ffmpeg runs (see validateRequest and
 *   sanitizeTagValue), so one bad title cannot fail the save or inject arguments (each value is one
 *   argument, passed without a shell).
 * - Result not the song: see runToTempThenReplace (temp file, size check, rename).
 */
export async function encodeRecording(req: EncodeRequest, place: PlaceFile = replaceSong): Promise<void> {
  validateRequest(req)
  const binary = getFfmpegPath()
  const tmpPath = `${req.output}.part`
  // A format that cannot hold a picture (Opus) is encoded without it from the start, not retried.
  const hasCover = Boolean(req.tags?.coverPath) && getAudioFormat(req.format).embedsCover

  try {
    await runToTempThenReplace(binary, buildEncodeArgs(req, tmpPath, hasCover), tmpPath, req.output, place)
  } catch (err) {
    if (!hasCover || isHopeless(err)) throw err
    logWarn(`[AudioEncoder] encode with the cover failed, trying again without it`, err)
    await runToTempThenReplace(binary, buildEncodeArgs(req, tmpPath, false), tmpPath, req.output, place)
  }
}

/**
 * Best-effort read of an encoded file's nominal bitrate (in kbps) from ffmpeg's own
 * stream-info output, so a re-trim can preserve it instead of guessing.
 */
async function probeBitrateKbps(binary: string, filePath: string): Promise<number | null> {
  const output = await runFfmpegAsync(binary, ['-i', filePath])
  const match = /\bbitrate:\s*(\d+)\s*kb\/s/.exec(output)
  return match ? Number(match[1]) : null
}

/** A plain stream-copy cut of a lossless file (WAV): no re-encode, nothing lost. */
function retrimByCopy(binary: string, filePath: string, startSec: number, endSec: number, tmpPath: string): Promise<void> {
  const duration = Math.max(0.1, endSec - startSec)
  const args = ['-y', '-ss', seconds(startSec), '-t', seconds(duration), '-i', filePath, '-c', 'copy', tmpPath]
  return runToTempThenReplace(binary, args, tmpPath, filePath)
}

/**
 * Re-encode from the still-lossless temp WAV instead of the already-lossy file: a single lossy
 * generation. The old file is a second input, used only for its tags and cover, which are copied
 * across in the same run (no tag reading before and no tag writing after).
 */
function retrimFromSource(
  binary: string,
  filePath: string,
  format: MediaFormat,
  source: LosslessSource,
  startSec: number,
  endSec: number,
  bitrateKbps: number,
  tmpPath: string
): Promise<void> {
  const part = partOf(source, startSec, endSec)
  const duration = Math.max(0.1, part.endSec - part.startSec)
  const args = [
    '-y', '-ss', seconds(part.startSec), '-t', seconds(duration),
    '-i', source.path,
    '-i', filePath,
    '-map', '0:a',
    ...(getAudioFormat(format).embedsCover ? ['-map', '1:v?', ...coverStreamArgs(format)] : []),
    '-map_metadata', '1',
    // Opus keeps its tags on the audio stream, not on the file, so they are copied separately.
    '-map_metadata:s:a:0', '1:s:a:0',
    ...audioCodecArgs(format, bitrateKbps),
    tmpPath
  ]
  return runToTempThenReplace(binary, args, tmpPath, filePath)
}

/**
 * Re-encode the file itself. For a lossy format this is the fallback used when there's no lossless
 * source, or it failed (a second lossy generation). For FLAC it loses nothing: the audio is decoded
 * and encoded again exactly, which also cuts to the sample, unlike a stream copy.
 */
function retrimReencode(
  binary: string,
  filePath: string,
  format: MediaFormat,
  startSec: number,
  endSec: number,
  bitrateKbps: number,
  tmpPath: string
): Promise<void> {
  const duration = Math.max(0.1, endSec - startSec)
  const args = [
    '-y', '-ss', seconds(startSec), '-t', seconds(duration),
    '-i', filePath,
    '-map', '0:a',
    ...(getAudioFormat(format).embedsCover ? ['-map', '0:v?', ...coverStreamArgs(format)] : []),
    '-map_metadata', '0',
    '-map_metadata:s:a:0', '0:s:a:0',
    ...audioCodecArgs(format, bitrateKbps),
    tmpPath
  ]
  return runToTempThenReplace(binary, args, tmpPath, filePath)
}

/**
 * Re-trim an already-saved file to the given [startSec, endSec] range. The result replaces the
 * original file in place, tags and cover included.
 *
 * `losslessSource`, when given (lossy files only; FLAC needs none), is the still-uncompressed temp WAV
 * captured before the original encode, and the part of it that is in the file. `startSec` and `endSec` are
 * always seconds of the file. It lets this do a single-generation re-encode instead of
 * decoding and re-encoding the already-lossy file a second time.
 *
 * The returned `usedLosslessSource` tells the caller whether a provided source was actually used:
 * false means either none was given, or the given one failed (e.g. evicted mid-race) and this fell
 * back to the lossy path, letting the caller evict a now-known-bad cache entry.
 *
 * Robustness / pitfalls guarded against:
 * - The original lost or damaged by a failed trim: ffmpeg writes a temp file next to it and the
 *   original is replaced only by a complete result (see runToTempThenReplace).
 * - Another part of the recording than the one picked on the file's waveform, even the song before (#73):
 *   the range is moved to where the file starts in the source, and ends where the file ends (partOf).
 * - The source WAV vanishing between the caller's cache lookup and ffmpeg starting: the attempt
 *   fails, nothing was replaced, and the lossy path still gives the user their trim. Not when only the move
 *   failed: that would compress the song a second time for nothing.
 * - Losing the tags or cover: they are copied from the original in the same run, not rewritten
 *   afterwards.
 * - Re-compressing at a different quality: the original's bitrate is probed and reused; a failed
 *   probe falls back to 192 kbps.
 * - A file that is not one of ours: rejected before ffmpeg runs.
 */
export async function retrimFile(
  filePath: string,
  startSec: number,
  endSec: number,
  losslessSource?: LosslessSource | null
): Promise<{ usedLosslessSource: boolean }> {
  const spec = audioFormatOfPath(filePath)
  if (!spec) throw new Error('Unsupported file')
  const binary = getFfmpegPath()
  const tmpPath = `${filePath}.retrim${spec.extension}`

  if (!spec.encoded) {
    await retrimByCopy(binary, filePath, startSec, endSec, tmpPath)
    return { usedLosslessSource: false }
  }

  if (!spec.lossy) {
    // FLAC: decoding and encoding again loses nothing, so the file itself is as good a source as the
    // original recording, and there is no bitrate to preserve.
    await retrimReencode(binary, filePath, spec.id, startSec, endSec, 0, tmpPath)
    return { usedLosslessSource: false }
  }

  // Re-encode at the file's original bitrate rather than a fixed VBR quality,
  // so trimming a 128kbps recording doesn't balloon it to ~245kbps. Resolved
  // once up front so both the lossless attempt and its lossy fallback agree.
  const bitrate = (await probeBitrateKbps(binary, filePath)) ?? 192

  if (losslessSource) {
    try {
      await retrimFromSource(binary, filePath, spec.id, losslessSource, startSec, endSec, bitrate, tmpPath)
      return { usedLosslessSource: true }
    } catch (err) {
      // A timeout, a missing ffmpeg or a refused move would fail the same way again, and a timeout would
      // make the user wait twice as long for the same error.
      if (isHopeless(err)) throw err
      logWarn('[AudioEncoder] retrim from lossless source failed, falling back to lossy re-encode', err)
    }
  }

  await retrimReencode(binary, filePath, spec.id, startSec, endSec, bitrate, tmpPath)
  return { usedLosslessSource: false }
}

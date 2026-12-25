import { randomUUID } from 'crypto'
import { mkdirSync, readdirSync, renameSync, rmSync, statSync, unlinkSync } from 'fs'
import { copyFile } from 'fs/promises'
import { join } from 'path'
import { moveIntoPlace } from './AudioEncoder'
import { buildBaseName } from './FileManager'
import { markKept } from './LosslessSourceCache'
import { log, logError, logWarn } from './log'

/** What all kept recordings may take up together: about eight hours of CD quality. */
export const MAX_KEPT_BYTES = 5 * 1024 ** 3
/** A WAV this small holds a header and no sound worth keeping. */
const EMPTY_WAV_BYTES = 1024
/** In UTF-16 units, as Windows counts them. A whole name may have 255. */
const MAX_BASE_LENGTH = 120
/** The end of every name given here, for example " [2026-12-25 14.03.22 1f3a9c07].wav", also of a copy that was cut off. */
const OUR_NAME = / \[\d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d [0-9a-f]{8}\]\.wav(\.part)?$/

/**
 * Recordings that could not be saved, for example because the disk was full or the output drive was gone.
 * They wait in a folder of their own in the app's data folder, where the user can fetch them.
 */
export class UnsavedRecordings {
  constructor(private readonly _dir: string, private readonly _maxBytes = MAX_KEPT_BYTES) {}

  /**
   * Take over the captured WAV of a song that could not be saved. Returns where it is now, or null when there
   * is nothing to keep. Never throws: the caller is already reporting a failed save.
   *
   * Robustness / pitfalls guarded against:
   * - The disk that made the save fail being full: the file is moved, which needs no space. Only when the temp
   *   folder is on another drive is it copied, under another name until it is complete.
   * - A recording that can't be moved: it stays in the temp folder with a mark, so the next start doesn't
   *   delete it (see sweepOrphanedLosslessSources).
   * - Overwriting another kept recording, also one of a second Autotape: every name has a random part.
   * - Promising what isn't true: when the file can be neither moved nor marked, the next start deletes it, so
   *   this returns null.
   * - A title that no file can have, perhaps the reason why the save failed: control characters are removed
   *   and the length is capped.
   * - Filling the disk: see _prune.
   */
  async keep(wavPath: string, song: { artist: string; title: string }, at = new Date()): Promise<string | null> {
    try {
      if (statSync(wavPath).size <= EMPTY_WAV_BYTES) return null
    } catch {
      return null // the recorder left no file
    }
    const kept = this._newPath(song, at)
    try {
      mkdirSync(this._dir, { recursive: true })
      try {
        await moveIntoPlace(wavPath, kept, renameSync)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
        await this._copy(wavPath, kept)
      }
    } catch (err) {
      logError(`[Unsaved] could not move ${wavPath}, it stays in the temp folder`, err)
      return markKept(wavPath) ? wavPath : null
    }
    log(`[Unsaved] kept a recording that could not be saved: ${kept}`)
    this._prune(kept)
    return kept
  }

  /**
   * Robustness / pitfalls guarded against:
   * - A half copy taken for the recording: it is called `.part` until it is complete, and removed on failure.
   * - The only copy lost: the original is deleted last, after the copy has its name.
   */
  private async _copy(wavPath: string, target: string): Promise<void> {
    const part = `${target}.part`
    try {
      await copyFile(wavPath, part)
      renameSync(part, target)
    } catch (err) {
      rmSync(part, { force: true })
      throw err
    }
    try { unlinkSync(wavPath) } catch { /* the start-up sweep removes it */ }
  }

  /** A name no other kept recording has, also not one of a second Autotape: part of it is random. */
  private _newPath(song: { artist: string; title: string }, at: Date): string {
    // eslint-disable-next-line no-control-regex
    const base = buildBaseName(song.artist, song.title).replace(/[\u0000-\u001f]/g, '').slice(0, MAX_BASE_LENGTH).toWellFormed()
    const two = (n: number): string => String(n).padStart(2, '0')
    const when = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}.${two(at.getMinutes())}.${two(at.getSeconds())}`
    return join(this._dir, `${base} [${when} ${randomUUID().slice(0, 8)}].wav`)
  }

  /**
   * Delete the oldest kept recordings while all of them together are over the limit.
   *
   * Robustness / pitfalls guarded against:
   * - The recording that was just kept: it always stays, also when it is over the limit by itself.
   * - A file somebody else put in the folder: only names given by _newPath are counted or deleted.
   * - A file that can't be read or deleted (open in a player): skipped and logged. The next kept recording
   *   tries again.
   */
  private _prune(justKept: string): void {
    try {
      const files = readdirSync(this._dir)
        .filter((name) => OUR_NAME.test(name))
        .flatMap((name) => {
          const path = join(this._dir, name)
          try {
            const { size, mtimeMs } = statSync(path)
            return [{ path, size, mtimeMs }]
          } catch {
            return []
          }
        })
        .sort((a, b) => Number(b.path === justKept) - Number(a.path === justKept) || b.mtimeMs - a.mtimeMs)
      let total = 0
      for (const { path, size } of files) {
        total += size
        if (total <= this._maxBytes || path === justKept) continue
        try {
          unlinkSync(path)
          total -= size
          log(`[Unsaved] over the limit, deleted the oldest: ${path}`)
        } catch (err) {
          logWarn(`[Unsaved] over the limit, but could not delete ${path}`, err)
        }
      }
    } catch (err) {
      logWarn('[Unsaved] could not check the size of the kept recordings', err)
    }
  }
}

/** Why a song could not be saved, in words for the list. */
export function saveProblem(err: unknown): string {
  const e = err as (NodeJS.ErrnoException & { cause?: NodeJS.ErrnoException }) | null | undefined
  const message = e instanceof Error ? e.message.trim() : typeof err === 'string' ? err.trim() : ''
  const call = e?.syscall ?? e?.cause?.syscall ?? ''
  if (e?.code === 'ENOSPC' || /no space left on device/i.test(message)) return 'the disk is full'
  if (call.startsWith('spawn')) return message
  if (e?.code === 'EPERM' || e?.code === 'EACCES' || e?.code === 'EBUSY') {
    return 'Windows did not allow it. Another program may have the file open, or the folder is protected'
  }
  if (e?.code === 'ENOENT' && (call === 'mkdir' || call === 'rename')) return "the output folder can't be reached"
  return message || 'unknown error'
}

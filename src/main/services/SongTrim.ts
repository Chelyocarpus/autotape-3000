import { retrimFile } from './AudioEncoder'
import { LosslessSourceCache } from './LosslessSourceCache'

/**
 * Trim a saved song in place to `startSec`-`endSec` (seconds of the file), from its retained recording
 * when there is one. The caller allows one trim per file at a time.
 *
 * Robustness / pitfalls guarded against (replaces the song file):
 * - A second trim cutting another part than the one shown (#73): after a trim the retained recording's
 *   part is narrowed to what is in the file now. Only after the file was replaced: a failed trim leaves
 *   the file and the entry as they were, so trying again is safe.
 * - A retained recording that can't be used: the trim came from the file itself, so the entry no longer
 *   matches it and is dropped. It also saves later trims from the same failure.
 * - The song saved again under the same path meanwhile: its entry is dropped too, because this trim has
 *   just put the older recording into the file (#72). See LosslessSourceCache.trimmed.
 */
export async function trimSong(filePath: string, startSec: number, endSec: number): Promise<void> {
  const source = LosslessSourceCache.get(filePath)
  const { usedLosslessSource } = await retrimFile(filePath, startSec, endSec, source)
  if (!source) return
  if (usedLosslessSource) LosslessSourceCache.trimmed(filePath, source, startSec, endSec)
  else LosslessSourceCache.evict(filePath)
}

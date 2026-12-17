import type { RecordingEntry } from '../types'

/**
 * Orders entries oldest song first, by when each song started, whatever order
 * they were reported in. Pure: returns a new array and never mutates `entries`.
 *
 * `entries` is in arrival order. Finalizing runs in the background, so a song
 * that is still encoding can be reported after a later song that was skipped or
 * failed at once.
 *
 * Robustness / pitfalls guarded against:
 * - Missing start time: an entry whose `startedAt` is 0, negative, NaN or
 *   absent has no usable key. It takes the largest start time of the entries
 *   that arrived before it, so it keeps its arrival position instead of
 *   jumping to the bottom of the list or the top.
 * - Ties and stability: equal keys fall back to arrival index, so the result
 *   is deterministic and does not depend on the engine's sort stability.
 * - Non-finite values (Infinity, NaN) are treated as missing, so they cannot
 *   pin an entry above or below everything else.
 * - Bounded: a single O(n log n) sort over the array, no loops that depend on
 *   caller-supplied counts.
 */
export function orderByStart(entries: readonly RecordingEntry[]): RecordingEntry[] {
  let latestSeen = 0
  const keyed = entries.map((entry, arrival) => {
    const valid = Number.isFinite(entry.startedAt) && entry.startedAt > 0
    const key = valid ? entry.startedAt : latestSeen
    if (key > latestSeen) latestSeen = key
    return { entry, key, arrival }
  })
  keyed.sort((a, b) => a.key - b.key || a.arrival - b.arrival)
  return keyed.map((k) => k.entry)
}

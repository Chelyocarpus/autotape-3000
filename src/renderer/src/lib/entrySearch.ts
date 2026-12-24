import type { RecordingEntry } from '../types'

/** The entries whose title or artist contains the text, in the order given. No text keeps them all. */
export function searchEntries(entries: RecordingEntry[], query: string): RecordingEntry[] {
  const q = query.trim().toLowerCase()
  if (!q) return entries
  return entries.filter((entry) => entry.title.toLowerCase().includes(q) || entry.artist.toLowerCase().includes(q))
}

import { existsSync } from 'fs'
import type { GsmtcTrack } from './GsmtcService'
import type { EncodeTags } from './AudioEncoder'

/**
 * Works out the tags a saved song gets: title, artist, album and the cover image's path. It writes
 * nothing: AudioEncoder puts them into the file in the same ffmpeg run that encodes it, so the file
 * is written once.
 *
 * Robustness / pitfalls guarded against:
 * - A cover that is not there: the song is still tagged, without the image. (A cover that exists but
 *   cannot be read is handled by AudioEncoder, which tries again without it.)
 * - Empty values: an empty title, artist or album is left out rather than written as an empty tag.
 */
export function buildEncodeTags(track: GsmtcTrack): EncodeTags {
  const tags: EncodeTags = {
    title: track.title || undefined,
    artist: track.artist || undefined,
    album: track.album || undefined
  }

  if (track.albumArtFile && existsSync(track.albumArtFile)) tags.coverPath = track.albumArtFile

  return tags
}

import NodeID3 from 'node-id3'
import { readFile } from 'fs/promises'
import type { GsmtcTrack } from './GsmtcService'

/**
 * Writes ID3v2 tags to an MP3 file.
 * albumArtFile is a local temp path produced by gsmtc.ps1.
 *
 * Uses NodeID3.Promise.write (not the sync NodeID3.write) and async readFile
 * (not readFileSync) so a large embedded cover doesn't block the main process's
 * event loop — see AudioRecorder.ts's _retrimMp3FromSource for the same pattern.
 *
 * Robustness / pitfalls guarded against:
 * - A bad "started late" value (NaN, Infinity, zero, negative, not a number): no comment is
 *   written, so the file is never marked with nonsense like "the first NaN:NaN is missing".
 * - A cover that cannot be read: the song is still tagged, without the image.
 * - A failed write: NodeID3.Promise.write rejects and the caller handles it; nothing is swallowed
 *   here, so a file that was not tagged is not reported as tagged.
 */
export async function writeId3Tags(
  filePath: string,
  track: GsmtcTrack,
  options?: { startedLateSec?: number }
): Promise<void> {
  const tags: NodeID3.Tags = {
    title: track.title || undefined,
    artist: track.artist || undefined,
    album: track.album || undefined
  }

  // A recording that began part-way into the song says so in the file itself, where a player or tag
  // editor shows it, not only in this app's list. Only a real, positive number of seconds counts.
  const lateSec = options?.startedLateSec
  if (typeof lateSec === 'number' && Number.isFinite(lateSec) && lateSec > 0) {
    const m = Math.floor(lateSec / 60)
    const s = String(Math.floor(lateSec % 60)).padStart(2, '0')
    tags.comment = { language: 'eng', text: `Started late: the first ${m}:${s} of this song is missing.` }
  }

  if (track.albumArtFile) {
    try {
      const imageBuffer = await readFile(track.albumArtFile)
      tags.image = {
        mime: track.albumArtMime || 'image/jpeg',
        type: { id: 3, name: 'front cover' },
        description: 'Cover',
        imageBuffer
      }
    } catch {
      // album art read failed — continue without it
    }
  }

  await NodeID3.Promise.write(tags, filePath)
}

import { EventEmitter } from 'events'
import { open } from 'fs/promises'
import { CLIP_AFTER_SEC, CLIP_BEFORE_SEC, CLIPS_PER_KIND, type CutClip } from '../../shared/cutCalibration'
import { captureLagSec } from './cutTiming'
import { log, logWarn } from './log'

/** A song change whose sound can be read from the new song's recording. Sent by TrackSplitter. */
export interface SongSwitch {
  /** The new song's recording. It began before the change and is still being written. */
  wavPath: string
  /** When that recorder was launched (epoch ms). */
  launchedAt: number
  /**
   * When the player began the new song (epoch ms). TrackSplitter still changes this and `ranOut` when
   * the player corrects itself a moment later, so read them after the wait.
   */
  switchedAt: number
  ranOut: boolean
  fromTitle: string
  /** The new song's title, or null once this recording is no longer the one running. */
  currentTitle: () => string | null
}

/** Wait past the end of a clip before reading it, for the recorder's buffer to reach the file. */
const READ_MARGIN_MS = 400
const READ_ATTEMPTS = 3
const RETRY_MS = 500
/** Song changes waiting for their clip at once; more than this is somebody skipping through a list. */
const MAX_WAITING = 4
/** ffmpeg's WAV header is under 100 bytes; this leaves room for more chunks. */
const HEADER_BYTES = 4096
const MAX_SAMPLE_RATE = 192_000
const MAX_CHANNELS = 2
const PCM = 1
const EXTENSIBLE = 0xfffe

export interface WavFormat {
  sampleRate: number
  channels: number
  /** Where the samples begin in the file. */
  dataAt: number
}

/** Reads a WAV header. Null for anything but the 16-bit mono or stereo files the recorder writes. */
export function parseWavHeader(head: Buffer): WavFormat | null {
  if (head.length < 12 || head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WAVE') return null
  let format: Omit<WavFormat, 'dataAt'> | null = null
  for (let at = 12; at + 8 <= head.length; ) {
    const id = head.toString('latin1', at, at + 4)
    const size = head.readUInt32LE(at + 4)
    const body = at + 8
    if (id === 'data') return format && { ...format, dataAt: body }
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > head.length) return null
      const tag = head.readUInt16LE(body)
      const channels = head.readUInt16LE(body + 2)
      const sampleRate = head.readUInt32LE(body + 4)
      if ((tag !== PCM && tag !== EXTENSIBLE) || head.readUInt16LE(body + 14) !== 16) return null
      if (channels < 1 || channels > MAX_CHANNELS || sampleRate < 8_000 || sampleRate > MAX_SAMPLE_RATE) return null
      format = { sampleRate, channels }
    }
    at = body + size + (size % 2)
  }
  return null
}

type Read = { pcm: Buffer; format: WavFormat } | 'too-early' | 'no-old-song' | 'unreadable'

/** Reads `CLIP_BEFORE_SEC + CLIP_AFTER_SEC` seconds from a recording that is still being written. */
async function readClip(wavPath: string, switchSec: number): Promise<Read> {
  const file = await open(wavPath, 'r')
  try {
    const head = Buffer.alloc(HEADER_BYTES)
    const { bytesRead } = await file.read(head, 0, HEADER_BYTES, 0)
    const format = parseWavHeader(head.subarray(0, bytesRead))
    if (!format) return 'unreadable'
    const frameBytes = format.channels * 2
    const fromFrame = Math.round((switchSec - CLIP_BEFORE_SEC) * format.sampleRate)
    if (fromFrame < 0) return 'no-old-song' // the recorder began too late to have the old song's end
    const pcm = Buffer.alloc(Math.round((CLIP_BEFORE_SEC + CLIP_AFTER_SEC) * format.sampleRate) * frameBytes)
    const got = await file.read(pcm, 0, pcm.length, format.dataAt + fromFrame * frameBytes)
    return got.bytesRead === pcm.length ? { pcm, format } : 'too-early'
  } finally {
    await file.close()
  }
}

export declare interface CutClips {
  /** A clip was added. */
  on(event: 'changed', listener: () => void): this
  emit(event: 'changed'): boolean
}

/**
 * Keeps the sound around the last few song changes, for setting the cut by eye. It stays in memory
 * only (about 7 MB when full at 44.1 kHz) and is gone when the app closes.
 *
 * Robustness / pitfalls guarded against:
 * - Disturbing a recording: the file is only opened for reading, and every failure ends here with a
 *   log line. Nothing the recorder does waits for a clip.
 * - Reading before the sound is there: it waits until the clip's end has passed, checks that every
 *   byte came back, and tries again a fixed number of times. A short clip is never kept.
 * - A song changed or stopped meanwhile: the clip would hold two changes, or its file may be
 *   deleted, so it is dropped (currentTitle() is null by then). Checked again after the read.
 * - Memory: CLIPS_PER_KIND clips for each kind, of a size bounded by the accepted formats, and at
 *   most MAX_WAITING changes waiting.
 */
export class CutClips extends EventEmitter {
  private _clips: CutClip[] = []
  private _waiting = 0
  private _nextId = 1

  /** Oldest first. */
  get list(): readonly CutClip[] {
    return this._clips
  }

  async capture(change: SongSwitch): Promise<void> {
    if (this._waiting >= MAX_WAITING) return
    this._waiting++
    try {
      const dueAt = change.switchedAt + CLIP_AFTER_SEC * 1000 + READ_MARGIN_MS
      // The clock can jump and a player can give an odd position, so the wait is capped.
      const waitMs = Math.min(CLIP_AFTER_SEC * 1000 + READ_MARGIN_MS, Math.max(0, dueAt - Date.now()))
      await new Promise((resolve) => setTimeout(resolve, waitMs))
      for (let attempt = 1; attempt <= READ_ATTEMPTS; attempt++) {
        if (change.currentTitle() === null) return
        const switchSec = (change.switchedAt - change.launchedAt) / 1000 - captureLagSec(change.wavPath, change.launchedAt)
        const read = await readClip(change.wavPath, switchSec)
        const toTitle = change.currentTitle()
        if (read === 'no-old-song' || toTitle === null) return
        if (read === 'unreadable') {
          logWarn('[CutClips] no clip: the recording is not a 16-bit mono or stereo WAV file')
          return
        }
        if (read !== 'too-early') {
          this._add({
            id: this._nextId++,
            ranOut: change.ranOut,
            at: change.switchedAt,
            fromTitle: change.fromTitle,
            toTitle,
            sampleRate: read.format.sampleRate,
            channels: read.format.channels,
            pcm: read.pcm
          })
          return
        }
        if (attempt < READ_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
      }
      log('[CutClips] no clip: the recording did not reach the end of it in time')
    } catch (err) {
      logWarn('[CutClips] no clip: the recording could not be read', err)
    } finally {
      this._waiting--
    }
  }

  private _add(clip: CutClip): void {
    const sameKind = this._clips.filter((c) => c.ranOut === clip.ranOut)
    const drop = sameKind.length >= CLIPS_PER_KIND ? sameKind[0] : null
    this._clips = [...this._clips.filter((c) => c !== drop), clip]
    log(`[CutClips] kept the sound of a song change (ranOut=${clip.ranOut}, ${this._clips.length} kept)`)
    this.emit('changed')
  }
}

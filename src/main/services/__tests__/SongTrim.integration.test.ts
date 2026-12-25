// Trims real files with the bundled ffmpeg and checks by pitch which part of the recording is left.
// Skipped when no ffmpeg binary is installed.
import { spawnSync } from 'child_process'
import { existsSync, mkdtempSync, renameSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import ffmpegStatic from 'ffmpeg-static'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const ffmpeg: string = typeof ffmpegStatic === 'string' ? ffmpegStatic : ''

vi.mock('../FfmpegResolver', async () => {
  const { default: bundled } = await import('ffmpeg-static')
  return { getFfmpegPath: () => bundled as string, resolveFfmpegPath: async () => bundled as string }
})
vi.mock('../log', () => ({ log: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))

import { encodeRecording } from '../AudioEncoder'
import { LosslessSourceCache } from '../LosslessSourceCache'
import { trimSong } from '../SongTrim'

const RATE = 44_100
/** The song is seconds 23 to 63 of the recording. Before and after it are its neighbours. */
const SONG_START = 23
const SONG_LENGTH = 40

function run(args: string[]): Buffer {
  const r = spawnSync(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', ...args], { maxBuffer: 64 * 1024 * 1024 })
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr}`)
  return r.stdout
}

const decode = (file: string): Buffer =>
  run(['-i', file, '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-'])

const lengthOf = (file: string): number => decode(file).length / 2 / RATE

/** Which second of the recording is heard at `sec` of the file: second n sounds at 300 + 20n Hz. */
function heardAt(file: string, sec: number): number {
  // Cut out here, not with ffmpeg's -ss: jumping into an MP3 lands only near the place.
  const from = Math.round(sec * RATE) * 2
  const pcm = decode(file).subarray(from, from + Math.round(0.4 * RATE) * 2)
  const samples = pcm.length / 2
  let waves = 0
  for (let i = 1; i < samples; i++) if (pcm.readInt16LE(2 * i - 2) < 0 && pcm.readInt16LE(2 * i) >= 0) waves++
  return Math.round((waves / (samples / RATE) - 300) / 20)
}

describe.skipIf(ffmpeg === '' || !existsSync(ffmpeg))('trimming a saved song (#73)', () => {
  let dir = ''
  let wav = ''
  let counter = 0

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'autotape-trim-'))
    wav = join(dir, 'recording.wav')
    run(['-f', 'lavfi', '-i', `aevalsrc=0.4*sin(2*PI*(300+20*floor(t))*t):s=${RATE}:d=70`, '-ac', '2', wav])
  })

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  async function saved(format: 'mp3' | 'm4a' | 'opus', source = wav): Promise<string> {
    const file = join(dir, `song${++counter}.${format}`)
    await encodeRecording({ format, input: wav, output: file, bitrateKbps: 192, startSec: SONG_START, durationSec: SONG_LENGTH })
    LosslessSourceCache.register(file, source, SONG_START, SONG_LENGTH)
    return file
  }

  it.each(['mp3', 'm4a', 'opus'] as const)('%s: keeps the part that was picked, also on the second trim', async (format) => {
    const file = await saved(format)
    expect(heardAt(file, 10.3)).toBe(33)

    await trimSong(file, 10, 35)
    expect(heardAt(file, 0.3)).toBe(33)
    expect(lengthOf(file)).toBeCloseTo(25, 0)

    await trimSong(file, 5, 20)
    expect(heardAt(file, 0.3)).toBe(38)
    expect(heardAt(file, 14.3)).toBe(52)
    expect(LosslessSourceCache.get(file)).toEqual({ path: wav, startSec: 38, endSec: 53 })
  }, 30_000)

  it('does not reach into the next song when the end is picked a little late', async () => {
    const file = await saved('mp3')
    await trimSong(file, 30, SONG_LENGTH + 3)
    expect(lengthOf(file)).toBeCloseTo(10, 0)
  }, 30_000)

  it('keeps cutting the right part when the recording can no longer be read', async () => {
    const broken = join(dir, 'broken.wav')
    run(['-f', 'lavfi', '-i', 'color=c=red:s=16x16', '-frames:v', '1', '-c:v', 'png', '-f', 'image2', join(dir, 'x.png')])
    renameSync(join(dir, 'x.png'), broken) // exists, but holds no audio
    const file = await saved('mp3', broken)

    await trimSong(file, 10, 35)
    expect(LosslessSourceCache.get(file)).toBeNull()
    await trimSong(file, 5, 20)
    expect(heardAt(file, 0.3)).toBe(38)
  }, 30_000)

  it('cuts from the file itself after the song was saved again during a trim (#72)', async () => {
    const file = await saved('mp3')
    const trim = trimSong(file, 10, 35)
    LosslessSourceCache.register(file, wav, 0, 15) // a newer recording of the song, saved meanwhile
    await trim
    expect(heardAt(file, 0.3)).toBe(33) // the trim ended last, so the file is the older recording

    await trimSong(file, 5, 20)
    expect(heardAt(file, 0.3)).toBe(38)
  }, 30_000)

  it('leaves the file and its place in the recording as they were when a trim fails', async () => {
    const file = await saved('mp3')
    const before = LosslessSourceCache.get(file)
    // No such folder any more: ffmpeg can't write its result.
    const gone = join(dir, 'gone', 'song.mp3')
    LosslessSourceCache.register(gone, wav, SONG_START, SONG_LENGTH)
    const entry = LosslessSourceCache.get(gone)
    await expect(trimSong(gone, 10, 35)).rejects.toThrow()
    expect(LosslessSourceCache.get(gone)).toBe(entry)
    expect(LosslessSourceCache.get(file)).toBe(before)
    expect(heardAt(file, 0.3)).toBe(SONG_START)
  }, 30_000)
})

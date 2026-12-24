// Runs the real bundled ffmpeg and reads the files back with a second, independent tag reader
// (node-id3). The unit tests next to this one check the commands; these check what ends up in the
// file. Skipped when no ffmpeg binary is installed.
import { spawn, spawnSync } from 'child_process'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import ffmpegStatic from 'ffmpeg-static'
import NodeID3 from 'node-id3'
import { parseFile } from 'music-metadata'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const ffmpeg: string = typeof ffmpegStatic === 'string' ? ffmpegStatic : ''

vi.mock('../FfmpegResolver', async () => {
  const { default: bundled } = await import('ffmpeg-static')
  return { getFfmpegPath: () => bundled as string, resolveFfmpegPath: async () => bundled as string }
})
vi.mock('../log', () => ({ log: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))

import { encodeRecording, placeSong, replaceSong, retrimFile, type PlaceFile } from '../AudioEncoder'
import { AudioRecorder } from '../AudioRecorder'
import { resolveOutputPath } from '../FileManager'

const haveFfmpeg = ffmpeg !== '' && existsSync(ffmpeg)

function run(args: string[]): void {
  const r = spawnSync(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', ...args], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr}`)
}

/** Length in seconds, as ffmpeg reports it. */
function durationOf(file: string): number {
  const out = spawnSync(ffmpeg, ['-hide_banner', '-i', file], { encoding: 'utf8' }).stderr
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(out)
  if (!m) throw new Error(`no duration in: ${out}`)
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
}

const TITLE = 'Quote " slash / back\\slash — Ünï 日本語 😀'

describe.skipIf(!haveFfmpeg)('AudioEncoder with the real ffmpeg', () => {
  let dir = ''
  let wav = ''
  let jpg = ''
  let png = ''
  let corrupt = ''
  let counter = 0
  const outPath = (): string => join(dir, `song${++counter}.mp3`)

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'autotape-enc-'))
    wav = join(dir, 'source.wav')
    jpg = join(dir, 'cover.jpg')
    png = join(dir, 'cover.png')
    corrupt = join(dir, 'corrupt.jpg')
    run(['-f', 'lavfi', '-i', 'sine=f=440:r=44100:d=4', '-ac', '2', '-c:a', 'pcm_s16le', wav])
    run(['-f', 'lavfi', '-i', 'color=c=red:s=64x64', '-frames:v', '1', jpg])
    run(['-f', 'lavfi', '-i', 'color=c=blue:s=64x64', '-frames:v', '1', png])
    writeFileSync(corrupt, Buffer.from('this is not an image'))
  })

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  describe.each([
    ['MP3', 'mp3', (input: string, output: string, place?: PlaceFile) => encodeRecording({ format: 'mp3', input, output, bitrateKbps: 192 }, place)],
    ['WAV', 'wav', (input: string, output: string, place?: PlaceFile) => AudioRecorder.trimWav(input, output, 1, 2, place)]
  ])('a new %s recording that replaces an older song (#70)', (_name, ext, save) => {
    const oldSong = (): string => {
      const path = outPath().replace(/mp3$/, ext)
      writeFileSync(path, 'the old song')
      return path
    }
    const leftovers = (): string[] => readdirSync(dir).filter((f) => f.endsWith('.part'))

    it('takes its place once it is complete', async () => {
      const path = oldSong()
      await save(wav, path)
      expect(durationOf(path)).toBeGreaterThan(1.9)
      expect(leftovers()).toEqual([])
    })

    it('leaves the old song as it was when the save fails', async () => {
      const path = oldSong()
      await expect(save(corrupt, path)).rejects.toThrow()
      expect(readFileSync(path, 'utf8')).toBe('the old song')
      expect(leftovers()).toEqual([])
    })

    it('replaces a write-protected song too', async () => {
      const path = oldSong()
      chmodSync(path, 0o444)
      await save(wav, path)
      expect(durationOf(path)).toBeGreaterThan(1.9)
    })

    /** Runs `use` while another program has the file open, as a music player would. */
    const whileOpen = async (path: string, use: () => Promise<void>): Promise<void> => {
      const holder = spawn('powershell', ['-NoProfile', '-Command',
        `$h=[IO.File]::Open('${path}','Open','Read','Read'); 'held'; [Console]::In.ReadLine() | Out-Null; $h.Close()`])
      try {
        await new Promise((resolve) => holder.stdout.once('data', resolve))
        await use()
      } finally {
        const closed = new Promise((resolve) => holder.once('close', resolve))
        holder.stdin.end('\n')
        await closed
        chmodSync(path, 0o666)
      }
    }

    it.runIf(process.platform === 'win32')('leaves a song another program holds open, with its write protection', async () => {
      const path = oldSong()
      chmodSync(path, 0o444)
      await whileOpen(path, async () => {
        await expect(save(wav, path)).rejects.toThrow()
        expect(readFileSync(path, 'utf8')).toBe('the old song')
        expect(statSync(path).mode & 0o222).toBe(0)
        expect(leftovers()).toEqual([])
      })
    }, 20_000)

    it.runIf(process.platform === 'win32')('is saved under the next free number while another program holds the old song open (#131)', async () => {
      const song = { outputDir: dir, artist: 'Held', title: ext, format: ext as 'mp3' | 'wav' }
      const old = resolveOutputPath({ ...song, duplicateAction: 'overwrite' })!
      writeFileSync(old, 'the old song')
      const second = join(dir, `Held - ${ext} (2).${ext}`)
      writeFileSync(second, 'another old song')
      let savedAt = ''
      const place: PlaceFile = (from, to) => {
        savedAt = placeSong(from, to, () => resolveOutputPath({ ...song, duplicateAction: 'increment' }))
      }
      await whileOpen(old, async () => {
        await save(wav, old, place)
        expect(savedAt).toBe(join(dir, `Held - ${ext} (3).${ext}`))
        expect(durationOf(savedAt)).toBeGreaterThan(1.9)
        expect(readFileSync(old, 'utf8')).toBe('the old song')
        expect(readFileSync(second, 'utf8')).toBe('another old song')
        expect(leftovers()).toEqual([])
      })
      // Closed again: now the old song is replaced as asked.
      await save(wav, old, place)
      expect(savedAt).toBe(old)
      expect(durationOf(old)).toBeGreaterThan(1.9)
    }, 30_000)
  })

  describe('placeSong when the song cannot go where it should', () => {
    it('does not hide another problem behind a second name', () => {
      const tmp = join(dir, 'done.tmp')
      writeFileSync(tmp, 'new')
      let asked = false
      expect(() => placeSong(tmp, join(dir, 'no such folder', 'x.mp3'), () => { asked = true; return outPath() })).toThrow(/ENOENT/)
      expect(asked).toBe(false)
      expect(readFileSync(tmp, 'utf8')).toBe('new')
    })

    it.each([
      ['there is no other name', () => null],
      ['the other name is the same', (taken: string) => taken],
      ['looking for one fails', () => { throw new Error('drive gone') }],
      ['it cannot go there either', () => join(dir, 'no such folder', 'y.mp3')]
    ])('reports the first error and keeps the finished song when %s', (_what, next) => {
      const tmp = join(dir, 'done.tmp')
      writeFileSync(tmp, 'new')
      // A folder under the song's name: Windows refuses to replace it, as it does for an open file.
      const taken = mkdtempSync(join(dir, 'taken-'))
      const code = (run: () => void): unknown => { try { run() } catch (err) { return (err as NodeJS.ErrnoException).code } return null }
      const first = code(() => replaceSong(tmp, taken))
      expect(first).toBeTruthy()
      expect(code(() => placeSong(tmp, taken, () => next(taken)))).toBe(first)
      expect(readFileSync(tmp, 'utf8')).toBe('new')
      expect(existsSync(taken)).toBe(true)
    })
  })

  it.each([['JPEG', () => jpg], ['PNG', () => png]])('writes ID3v2.3 title, artist, album and a front cover in one run (%s cover)', async (_n, cover) => {
    const out = outPath()
    await encodeRecording({
      format: 'mp3', input: wav, output: out, bitrateKbps: 192,
      tags: { title: TITLE, artist: 'Ärtist', album: 'Album 😀', coverPath: cover() }
    })

    const tags = NodeID3.read(out)
    expect(tags.title).toBe(TITLE)
    expect(tags.artist).toBe('Ärtist')
    expect(tags.album).toBe('Album 😀')
    const image = tags.image as { type: { id: number }; imageBuffer: Buffer }
    expect(image.type.id).toBe(3)
    expect(image.imageBuffer.length).toBeGreaterThan(100)
    // ID3v2.3, which Windows Explorer reads (a v2.4 tag would show as blank there).
    expect(readFileHeader(out)).toEqual({ id3: 'ID3', major: 3 })
    expect(readdirSync(dir).filter((f) => f.endsWith('.part'))).toEqual([])
  })

  it('saves a song without a cover', async () => {
    const out = outPath()
    await encodeRecording({ format: 'mp3', input: wav, output: out, bitrateKbps: 192, tags: { title: 'No Art', artist: 'A' } })
    const tags = NodeID3.read(out)
    expect(tags.title).toBe('No Art')
    expect(tags.image).toBeUndefined()
  })

  it('saves a song with no tags at all', async () => {
    const out = outPath()
    await encodeRecording({ format: 'mp3', input: wav, output: out, bitrateKbps: 192 })
    expect(durationOf(out)).toBeGreaterThan(3.5)
    const tags = NodeID3.read(out)
    expect(tags.title).toBeUndefined()
    expect(tags.artist).toBeUndefined()
    expect(tags.album).toBeUndefined()
    expect(tags.image).toBeUndefined()
  })

  it('saves the song with its text tags when the cover is not a usable image', async () => {
    const out = outPath()
    await encodeRecording({ format: 'mp3', input: wav, output: out, bitrateKbps: 192, tags: { title: 'Bad Art', coverPath: corrupt } })
    const tags = NodeID3.read(out)
    expect(tags.title).toBe('Bad Art')
    expect(tags.image).toBeUndefined()
    expect(readdirSync(dir).filter((f) => f.endsWith('.part'))).toEqual([])
  })

  it('cuts the audio to the start and length asked for', async () => {
    const out = outPath()
    await encodeRecording({ format: 'mp3', input: wav, output: out, bitrateKbps: 192, startSec: 1, durationSec: 2 })
    expect(durationOf(out)).toBeCloseTo(2, 0)
    expect(durationOf(out)).toBeLessThan(2.2)
  })

  it('leaves nothing behind, and no file at the target, when the folder does not exist', async () => {
    const out = join(dir, 'no-such-folder', 'song.mp3')
    await expect(encodeRecording({ format: 'mp3', input: wav, output: out, bitrateKbps: 192 })).rejects.toThrow()
    expect(existsSync(out)).toBe(false)
    expect(existsSync(`${out}.part`)).toBe(false)
  })

  it('does not touch an existing file when the input is missing', async () => {
    const out = outPath()
    await encodeRecording({ format: 'mp3', input: wav, output: out, bitrateKbps: 192, tags: { title: 'Original' } })
    await expect(encodeRecording({ format: 'mp3', input: join(dir, 'gone.wav'), output: out, bitrateKbps: 192, tags: { title: 'Replacement' } })).rejects.toThrow()
    expect(NodeID3.read(out).title).toBe('Original')
  })

  describe('retrimming', () => {
    async function savedWithCover(): Promise<string> {
      const out = outPath()
      await encodeRecording({
        format: 'mp3', input: wav, output: out, bitrateKbps: 192,
        tags: { title: TITLE, artist: 'Ärtist', album: 'Album', coverPath: jpg }
      })
      return out
    }

    function expectTagsAndCover(file: string): void {
      const tags = NodeID3.read(file)
      expect(tags.title).toBe(TITLE)
      expect(tags.artist).toBe('Ärtist')
      expect(tags.album).toBe('Album')
      const image = tags.image as { type: { id: number }; imageBuffer: Buffer }
      expect(image.type.id).toBe(3)
      expect(image.imageBuffer.length).toBeGreaterThan(100)
    }

    it('from the lossless source keeps the tags and the cover, in one run', async () => {
      const out = await savedWithCover()
      const result = await retrimFile(out, 1, 3, { path: wav, startSec: 0 })
      expect(result).toEqual({ usedLosslessSource: true })
      expectTagsAndCover(out)
      expect(durationOf(out)).toBeCloseTo(2, 0)
      expect(readdirSync(dir).filter((f) => f.includes('.retrim'))).toEqual([])
    })

    it('from the file itself (no source) keeps the tags and the cover', async () => {
      const out = await savedWithCover()
      const result = await retrimFile(out, 1, 3)
      expect(result).toEqual({ usedLosslessSource: false })
      expectTagsAndCover(out)
      expect(durationOf(out)).toBeCloseTo(2, 0)
    })

    it('falls back to the file itself, keeping tags, when the source is gone', async () => {
      const out = await savedWithCover()
      const result = await retrimFile(out, 1, 3, { path: join(dir, 'evicted.wav'), startSec: 0 })
      expect(result).toEqual({ usedLosslessSource: false })
      expectTagsAndCover(out)
    })

    it('works on a song that has no cover', async () => {
      const out = outPath()
      await encodeRecording({ format: 'mp3', input: wav, output: out, bitrateKbps: 192, tags: { title: 'No Art' } })
      await retrimFile(out, 0, 2, { path: wav, startSec: 0 })
      const tags = NodeID3.read(out)
      expect(tags.title).toBe('No Art')
      expect(tags.image).toBeUndefined()
    })

    it('trims a WAV by copy', async () => {
      const copy = join(dir, 'copy.wav')
      run(['-i', wav, '-c', 'copy', copy])
      await retrimFile(copy, 1, 2.5)
      expect(durationOf(copy)).toBeCloseTo(1.5, 1)
    })
  })

  describe.each([
    { format: 'flac' as const, ext: '.flac', cover: true, lossy: false },
    { format: 'opus' as const, ext: '.opus', cover: false, lossy: true },
    { format: 'm4a' as const, ext: '.m4a', cover: true, lossy: true }
  ])('$format', ({ format, ext, cover, lossy }) => {
    const out = (): string => join(dir, `song${++counter}${ext}`)
    const full = (path: string): Promise<Awaited<ReturnType<typeof parseFile>>> => parseFile(path)

    async function saved(withCover = true): Promise<string> {
      const file = out()
      await encodeRecording({
        format, input: wav, output: file, bitrateKbps: 128,
        tags: { title: TITLE, artist: 'Ärtist', album: 'Album 😀', coverPath: withCover ? jpg : undefined }
      })
      return file
    }

    it('writes title, artist and album, read back by a second tagger, with exact text', async () => {
      const meta = await full(await saved())
      expect(meta.common.title).toBe(TITLE)
      expect(meta.common.artist).toBe('Ärtist')
      expect(meta.common.album).toBe('Album 😀')
    })

    it(cover ? 'embeds the cover in the same run' : 'saves without a cover, because the format cannot hold one', async () => {
      const meta = await full(await saved())
      if (cover) {
        expect(meta.common.picture?.length).toBe(1)
        expect(meta.common.picture?.[0].data.length).toBeGreaterThan(100)
      } else {
        expect(meta.common.picture).toBeUndefined()
      }
    })

    it('saves a PNG cover too', async () => {
      const file = out()
      await encodeRecording({ format, input: wav, output: file, bitrateKbps: 128, tags: { title: 'Png', coverPath: png } })
      const meta = await full(file)
      expect(meta.common.title).toBe('Png')
      expect(meta.common.picture?.length ?? 0).toBe(cover ? 1 : 0)
    })

    it('saves the song with its text tags when the cover is not a usable image', async () => {
      const file = out()
      await encodeRecording({ format, input: wav, output: file, bitrateKbps: 128, tags: { title: 'Bad Art', coverPath: corrupt } })
      const meta = await full(file)
      expect(meta.common.title).toBe('Bad Art')
      expect(meta.common.picture).toBeUndefined()
      expect(readdirSync(dir).filter((f) => f.endsWith('.part'))).toEqual([])
    })

    it('cuts the audio to the start and length asked for', async () => {
      const file = out()
      await encodeRecording({ format, input: wav, output: file, bitrateKbps: 128, startSec: 1, durationSec: 2 })
      expect(durationOf(file)).toBeGreaterThan(1.9)
      expect(durationOf(file)).toBeLessThan(2.2)
    })

    it('leaves nothing behind when the folder does not exist', async () => {
      const file = join(dir, 'no-such-folder', `song${ext}`)
      await expect(encodeRecording({ format, input: wav, output: file, bitrateKbps: 128 })).rejects.toThrow()
      expect(existsSync(file)).toBe(false)
      expect(existsSync(`${file}.part`)).toBe(false)
    })

    describe('retrimming', () => {
      it('keeps the tags and the cover', async () => {
        const file = await saved()
        await retrimFile(file, 1, 3, { path: wav, startSec: 0 })
        const meta = await full(file)
        expect(meta.common.title).toBe(TITLE)
        expect(meta.common.artist).toBe('Ärtist')
        expect(meta.common.album).toBe('Album 😀')
        expect(meta.common.picture?.length ?? 0).toBe(cover ? 1 : 0)
        expect(durationOf(file)).toBeGreaterThan(1.9)
        expect(durationOf(file)).toBeLessThan(2.2)
        expect(readdirSync(dir).filter((f) => f.includes('.retrim'))).toEqual([])
      })

      it(lossy ? 'works from the file itself when there is no lossless source' : 'is exact to the sample, with no source needed', async () => {
        const file = await saved()
        const result = await retrimFile(file, 1, 3)
        expect(result).toEqual({ usedLosslessSource: false })
        const meta = await full(file)
        expect(meta.common.title).toBe(TITLE)
        expect(meta.common.picture?.length ?? 0).toBe(cover ? 1 : 0)
        if (!lossy) expect(durationOf(file)).toBeCloseTo(2, 2)
      })

      if (lossy) {
        it('uses the lossless source when it has one', async () => {
          const file = await saved()
          expect(await retrimFile(file, 0.5, 2.5, { path: wav, startSec: 0 })).toEqual({ usedLosslessSource: true })
        })

        it('falls back to the file itself when the source is gone, keeping the tags', async () => {
          const file = await saved()
          expect(await retrimFile(file, 0.5, 2.5, { path: join(dir, 'evicted.wav'), startSec: 0 })).toEqual({ usedLosslessSource: false })
          expect((await full(file)).common.title).toBe(TITLE)
        })
      }
    })
  })

  it('encodes Opus at 48 kHz from a 44.1 kHz recording', async () => {
    const file = join(dir, `rate${++counter}.opus`)
    await encodeRecording({ format: 'opus', input: wav, output: file, bitrateKbps: 128 })
    const meta = await parseFile(file)
    expect(meta.format.codec).toMatch(/opus/i)
    expect(meta.format.sampleRate).toBe(48000)
  })

  it('keeps FLAC lossless: the decoded audio equals the recording', async () => {
    const file = join(dir, `lossless${++counter}.flac`)
    await encodeRecording({ format: 'flac', input: wav, output: file, bitrateKbps: 128 })
    const md5 = (input: string): string => {
      const r = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', input, '-map', '0:a', '-f', 'md5', '-'], { encoding: 'utf8' })
      return r.stdout.trim()
    }
    expect(md5(file)).toBe(md5(wav))
  })
})

/** The first bytes of an ID3 tag: the "ID3" marker and the version it is written in. */
function readFileHeader(file: string): { id3: string; major: number } {
  const bytes = readFileSync(file)
  return { id3: bytes.subarray(0, 3).toString('latin1'), major: bytes[3] }
}

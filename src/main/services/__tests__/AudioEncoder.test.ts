import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../FfmpegResolver', () => ({
  getFfmpegPath: () => 'C:\\fake\\ffmpeg.exe',
  resolveFfmpegPath: async () => 'C:\\fake\\ffmpeg.exe'
}))

vi.mock('../log', () => ({ log: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }))

const execFileMock = vi.fn()
vi.mock('child_process', () => {
  const execFile = (...args: unknown[]) => execFileMock(...args)
  return { execFile, default: { execFile } }
})

vi.mock('fs', () => {
  const renameSync = vi.fn()
  const statSync = vi.fn()
  const unlinkSync = vi.fn()
  const chmodSync = vi.fn()
  return { renameSync, statSync, unlinkSync, chmodSync, default: { renameSync, statSync, unlinkSync, chmodSync } }
})

import { chmodSync, renameSync, statSync, unlinkSync } from 'fs'
import { logWarn } from '../log'
import { buildEncodeArgs, encodeRecording, retrimFile, sanitizeTagValue, type EncodeRequest } from '../AudioEncoder'

type ExecFileCallback = (err: Error | null, stdout?: string, stderr?: string) => void

/** Make the next execFile call finish, with an error or without. */
function nextRun(err: Error | null = null, stderr = ''): void {
  execFileMock.mockImplementationOnce((_bin: string, _args: string[], _opts: unknown, cb: ExecFileCallback) => {
    cb(err, '', stderr)
  })
}

const PROBE_192 = 'Duration: 00:03:00.00, start: 0.000000, bitrate: 192 kb/s\n  Stream #0:0: Audio: mp3, 44100 Hz, stereo, fltp, 192 kb/s'

/** ffmpeg exits non-zero when only asked to read a file; the stream info is on stderr regardless. */
function nextProbe(stderr: string): void {
  nextRun(new Error('At least one output file must be specified'), stderr)
}

function argsOf(callIndex: number): string[] {
  return execFileMock.mock.calls[callIndex][1] as string[]
}

function valueAfter(args: string[], flag: string): string {
  return args[args.indexOf(flag) + 1]
}

function request(overrides: Partial<EncodeRequest> = {}): EncodeRequest {
  return {
    format: 'mp3',
    input: 'C:\\Temp\\autotape_a.wav',
    output: 'C:\\Music\\song.mp3',
    bitrateKbps: 320,
    tags: { title: 'Title', artist: 'Artist', album: 'Album' },
    ...overrides
  }
}

beforeEach(() => {
  execFileMock.mockReset()
  vi.mocked(renameSync).mockReset()
  vi.mocked(unlinkSync).mockReset()
  vi.mocked(statSync).mockReset()
  vi.mocked(statSync).mockReturnValue({ size: 4096 } as ReturnType<typeof statSync>)
})

describe('sanitizeTagValue', () => {
  it('keeps ordinary text exactly, including quotes, slashes and non-Latin characters', () => {
    const title = 'Say "hi" / back\\slash — Ünï 日本語 😀'
    expect(sanitizeTagValue(title)).toBe(title)
  })

  it('removes NUL and other control characters, which would stop the process from starting', () => {
    expect(sanitizeTagValue('A\u0000B\u0007C\u001FD\u007F')).toBe('ABCD')
  })

  it('keeps tab and newline', () => {
    expect(sanitizeTagValue('a\tb\nc')).toBe('a\tb\nc')
  })

  it('replaces a lone surrogate half instead of passing on text that cannot be encoded', () => {
    const out = sanitizeTagValue('bad\uD800end') as string
    expect(out).toBe('bad\uFFFDend')
  })

  it('cuts a very long value without splitting an emoji', () => {
    const out = sanitizeTagValue('😀'.repeat(5000)) as string
    expect(Array.from(out)).toHaveLength(1024)
    expect(out.toWellFormed()).toBe(out)
  })

  it.each([[undefined], [''], ['   '], ['\u0000\u0001']])('gives nothing for %j, so no empty tag is written', (value) => {
    expect(sanitizeTagValue(value as string | undefined)).toBeUndefined()
  })
})

describe('buildEncodeArgs', () => {
  const tmp = 'C:\\Music\\song.mp3.part'

  it('writes the tags in the same command, one argument per value', () => {
    const args = buildEncodeArgs(request({ tags: { title: 'A "quoted" title', artist: 'Ar tist', album: 'Al' } }), tmp, false)
    const metadata = args.flatMap((a, i) => (args[i - 1] === '-metadata' ? [a] : []))
    expect(metadata).toEqual(['title=A "quoted" title', 'artist=Ar tist', 'album=Al'])
  })

  it('leaves out a tag that is empty', () => {
    const args = buildEncodeArgs(request({ tags: { title: 'T', artist: '', album: undefined } }), tmp, false)
    expect(args.filter((a) => a.startsWith('artist=') || a.startsWith('album='))).toEqual([])
  })

  it('adds the cover as a second input mapped as an attached picture', () => {
    const args = buildEncodeArgs(request({ tags: { title: 'T', coverPath: 'C:\\Temp\\art.jpg' } }), tmp, true)
    expect(args.filter((a) => a === '-i')).toHaveLength(2)
    expect(args[args.lastIndexOf('-i') + 1]).toBe('C:\\Temp\\art.jpg')
    expect(args).toContain('1:v')
    expect(valueAfter(args, '-disposition:v')).toBe('attached_pic')
    expect(args).toContain('comment=Cover (front)')
  })

  it('has no cover input when the cover is not wanted, even if a path is given', () => {
    const args = buildEncodeArgs(request({ tags: { title: 'T', coverPath: 'C:\\Temp\\art.jpg' } }), tmp, false)
    expect(args.filter((a) => a === '-i')).toHaveLength(1)
    expect(args).not.toContain('1:v')
  })

  it('applies the start and length to the audio input only (before its -i)', () => {
    const args = buildEncodeArgs(request({ startSec: 1.85, durationSec: 5.07, tags: { coverPath: 'C:\\Temp\\art.jpg' } }), tmp, true)
    expect(valueAfter(args, '-ss')).toBe('1.850')
    expect(valueAfter(args, '-t')).toBe('5.070')
    expect(args.indexOf('-ss')).toBeLessThan(args.indexOf('-i'))
    expect(args.indexOf('-t')).toBeLessThan(args.indexOf('-i'))
  })

  it('leaves out -ss for no start and for a zero start', () => {
    expect(buildEncodeArgs(request(), tmp, false)).not.toContain('-ss')
    expect(buildEncodeArgs(request({ startSec: 0 }), tmp, false)).not.toContain('-ss')
  })

  it('encodes MP3 as ID3v2.3 at the chosen bitrate, naming the muxer so the temp file name does not matter', () => {
    const args = buildEncodeArgs(request({ bitrateKbps: 256 }), tmp, false)
    expect(valueAfter(args, '-codec:a')).toBe('libmp3lame')
    expect(valueAfter(args, '-b:a')).toBe('256k')
    expect(valueAfter(args, '-abr')).toBe('1')
    expect(valueAfter(args, '-id3v2_version')).toBe('3')
    expect(valueAfter(args, '-f')).toBe('mp3')
    expect(args.at(-1)).toBe(tmp)
  })

  describe('FLAC', () => {
    it('is lossless: no bitrate, named muxer, ffmpeg default compression', () => {
      const args = buildEncodeArgs(request({ format: 'flac', output: 'C:\\Music\\song.flac' }), 'C:\\Music\\song.flac.part', false)
      expect(valueAfter(args, '-codec:a')).toBe('flac')
      expect(valueAfter(args, '-compression_level')).toBe('5')
      expect(valueAfter(args, '-f')).toBe('flac')
      expect(args).not.toContain('-b:a')
      expect(args).not.toContain('-id3v2_version')
    })

    it('embeds the cover as the front cover', () => {
      const args = buildEncodeArgs(request({ format: 'flac', tags: { title: 'T', coverPath: 'C:\\Temp\\art.jpg' } }), 'C:\\Music\\song.flac.part', true)
      expect(args.filter((a) => a === '-i')).toHaveLength(2)
      expect(valueAfter(args, '-disposition:v')).toBe('attached_pic')
      expect(args).toContain('comment=Cover (front)')
    })
  })

  describe('Opus', () => {
    it('encodes at 48 kHz at the chosen bitrate in a named Ogg Opus container', () => {
      const args = buildEncodeArgs(request({ format: 'opus', bitrateKbps: 128 }), 'C:\\Music\\song.opus.part', false)
      expect(valueAfter(args, '-codec:a')).toBe('libopus')
      expect(valueAfter(args, '-b:a')).toBe('128k')
      expect(valueAfter(args, '-ar')).toBe('48000')
      expect(valueAfter(args, '-f')).toBe('opus')
    })

    it('leaves the cover out, because the Ogg writer cannot hold a picture', () => {
      const args = buildEncodeArgs(request({ format: 'opus', tags: { title: 'T', coverPath: 'C:\\Temp\\art.jpg' } }), 'C:\\Music\\song.opus.part', true)
      expect(args.filter((a) => a === '-i')).toHaveLength(1)
      expect(args).not.toContain('C:\\Temp\\art.jpg')
      expect(args).not.toContain('1:v')
      expect(args).toContain('title=T')
    })
  })

  describe('AAC (M4A)', () => {
    it('uses the AAC encoder in the M4A container, with no second pass over the file', () => {
      const args = buildEncodeArgs(request({ format: 'm4a', bitrateKbps: 256 }), 'C:\\Music\\song.m4a.part', false)
      expect(valueAfter(args, '-codec:a')).toBe('aac')
      expect(valueAfter(args, '-b:a')).toBe('256k')
      expect(valueAfter(args, '-f')).toBe('ipod')
      expect(args).not.toContain('-movflags')
      expect(args).not.toContain('-id3v2_version')
    })

    it('embeds the cover without custom-tag mode, which would drop it', () => {
      const args = buildEncodeArgs(request({ format: 'm4a', tags: { title: 'T', coverPath: 'C:\\Temp\\art.jpg' } }), 'C:\\Music\\song.m4a.part', true)
      expect(args.filter((a) => a === '-i')).toHaveLength(2)
      expect(valueAfter(args, '-disposition:v')).toBe('attached_pic')
      expect(args).not.toContain('comment=Cover (front)')
      expect(args).not.toContain('use_metadata_tags')
    })
  })

  it('refuses to build an encode for WAV, which is copied', () => {
    expect(() => buildEncodeArgs(request({ format: 'wav' }), tmp, false)).toThrow(/WAV/)
  })
})

describe('encodeRecording', () => {
  it('writes a temp file next to the target, then moves it into place: the target is never written directly', async () => {
    nextRun()
    await encodeRecording(request())

    expect(execFileMock).toHaveBeenCalledTimes(1)
    expect(argsOf(0).at(-1)).toBe('C:\\Music\\song.mp3.part')
    expect(argsOf(0)).not.toContain('C:\\Music\\song.mp3')
    expect(renameSync).toHaveBeenCalledWith('C:\\Music\\song.mp3.part', 'C:\\Music\\song.mp3')
  })

  it('does the whole save in one ffmpeg run: audio, tags and cover together', async () => {
    nextRun()
    await encodeRecording(request({ tags: { title: 'T', artist: 'A', coverPath: 'C:\\Temp\\art.jpg' } }))
    expect(execFileMock).toHaveBeenCalledTimes(1)
    expect(argsOf(0)).toContain('title=T')
    expect(argsOf(0)).toContain('C:\\Temp\\art.jpg')
  })

  it('fails, and leaves the target alone, when ffmpeg fails', async () => {
    nextRun(new Error('ffmpeg exploded'))
    await expect(encodeRecording(request())).rejects.toThrow('ffmpeg exploded')

    expect(renameSync).not.toHaveBeenCalled()
    expect(unlinkSync).toHaveBeenCalledWith('C:\\Music\\song.mp3.part')
    expect(unlinkSync).not.toHaveBeenCalledWith('C:\\Music\\song.mp3')
  })

  describe('what the user and the log see when ffmpeg fails', () => {
    function commandFailed(): Error {
      return Object.assign(
        new Error('Command failed: C:\\fake\\ffmpeg.exe -y -i in.wav -metadata title=Secret Song Title out.part\nInvalid data found'),
        { code: 1 }
      )
    }

    it('shows the last lines ffmpeg printed, not the command line with the song title in it', async () => {
      nextRun(commandFailed(), 'ffmpeg version x\nsome noise\nC:\\Temp\\art.jpg: Invalid data found when processing input\n')
      const error = await encodeRecording(request()).catch((e: Error) => e)
      expect((error as Error).message).toBe('ffmpeg failed: some noise C:\\Temp\\art.jpg: Invalid data found when processing input')
      expect((error as Error).message).not.toMatch(/Secret Song Title|-metadata/)
    })

    it('says the exit code when ffmpeg printed nothing', async () => {
      nextRun(commandFailed(), '')
      const error = await encodeRecording(request()).catch((e: Error) => e)
      expect((error as Error).message).toBe('ffmpeg exited with code 1')
    })

    it('says it was stopped after a timeout', async () => {
      nextRun(Object.assign(commandFailed(), { killed: true }), 'frame=1')
      const error = await encodeRecording(request()).catch((e: Error) => e)
      expect((error as Error).message).toMatch(/took longer than 120 seconds/)
      expect(error).toMatchObject({ killed: true })
    })

    it('keeps the message when ffmpeg could not be started at all', async () => {
      nextRun(Object.assign(new Error('spawn C:\\fake\\ffmpeg.exe ENOENT'), { code: 'ENOENT' }), '')
      const error = await encodeRecording(request()).catch((e: Error) => e)
      expect((error as Error).message).toBe('spawn C:\\fake\\ffmpeg.exe ENOENT')
      expect(error).toMatchObject({ code: 'ENOENT' })
    })

    it('never longer than a short line, however much ffmpeg printed', async () => {
      nextRun(commandFailed(), 'x'.repeat(5000))
      const error = await encodeRecording(request()).catch((e: Error) => e)
      expect((error as Error).message.length).toBeLessThanOrEqual(500)
    })
  })

  it('does not trust an exit code of 0 when the file is empty', async () => {
    nextRun()
    vi.mocked(statSync).mockReturnValue({ size: 0 } as ReturnType<typeof statSync>)

    await expect(encodeRecording(request())).rejects.toThrow(/empty/)
    expect(renameSync).not.toHaveBeenCalled()
    expect(unlinkSync).toHaveBeenCalledWith('C:\\Music\\song.mp3.part')
  })

  it('does not trust an exit code of 0 when the file is missing', async () => {
    nextRun()
    vi.mocked(statSync).mockImplementation(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) })

    await expect(encodeRecording(request())).rejects.toThrow('ENOENT')
    expect(renameSync).not.toHaveBeenCalled()
  })

  it('reports an error, and clears the temp file, when the move into place fails', async () => {
    nextRun()
    vi.mocked(renameSync).mockImplementation(() => { throw new Error('EPERM: file is open in another program') })

    await expect(encodeRecording(request())).rejects.toThrow(/EPERM/)
    expect(unlinkSync).toHaveBeenLastCalledWith('C:\\Music\\song.mp3.part')
  })

  describe('when Windows refuses to move the finished song (a virus scanner has it open)', () => {
    const refused = (code = 'EBUSY'): Error => Object.assign(new Error(`${code}: resource busy or locked, rename`), { code })
    const withCover = (): EncodeRequest => request({ tags: { title: 'T', coverPath: 'C:\\Temp\\art.jpg' } })
    beforeEach(() => {
      vi.useFakeTimers()
      vi.mocked(statSync).mockReturnValue({ size: 1000, mode: 0o666 } as ReturnType<typeof statSync>) // not write-protected
    })
    afterEach(() => {
      vi.useRealTimers()
      vi.mocked(chmodSync).mockReset()
    })

    it.each(['EBUSY', 'EPERM', 'EACCES'])('tries the move again after %s and keeps the cover: one encode, not two', async (code) => {
      nextRun()
      vi.mocked(renameSync).mockImplementationOnce(() => { throw refused(code) })
      const saved = encodeRecording(withCover())
      await vi.advanceTimersByTimeAsync(5_000)
      await saved
      expect(execFileMock).toHaveBeenCalledTimes(1)
      expect(argsOf(0)).toContain('C:\\Temp\\art.jpg')
      expect(renameSync).toHaveBeenCalledTimes(2)
    })

    it('gives up after about two seconds with the reason, without encoding again', async () => {
      nextRun()
      vi.mocked(renameSync).mockImplementation(() => { throw refused() })
      const failed = expect(encodeRecording(withCover())).rejects.toMatchObject({ message: expect.stringContaining('EBUSY'), code: 'EBUSY' })
      await vi.advanceTimersByTimeAsync(2_000)
      await failed
      expect(execFileMock).toHaveBeenCalledTimes(1)
      expect(renameSync).toHaveBeenCalledTimes(5)
      expect(unlinkSync).toHaveBeenLastCalledWith('C:\\Music\\song.mp3.part')
    })

    it('logs it when the write protection of the old song cannot be put back, and still reports the move', async () => {
      nextRun()
      vi.mocked(statSync).mockReturnValue({ size: 1000, mode: 0o444 } as ReturnType<typeof statSync>)
      vi.mocked(renameSync).mockImplementation(() => { throw refused('EPERM') })
      vi.mocked(chmodSync).mockImplementation((_path, mode) => { if (mode === 0o444) throw refused('EACCES') })
      const failed = expect(encodeRecording(request())).rejects.toMatchObject({ code: 'EPERM' })
      await vi.advanceTimersByTimeAsync(2_000)
      await failed
      expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('write protection'), expect.objectContaining({ code: 'EACCES' }))
    })

    it.each(['ENOENT', 'ENOSPC', 'EXDEV'])('does not wait for something that will not pass (%s)', async (code) => {
      nextRun()
      vi.mocked(renameSync).mockImplementation(() => { throw refused(code) })
      await expect(encodeRecording(withCover())).rejects.toMatchObject({ code })
      expect(renameSync).toHaveBeenCalledTimes(1)
      expect(execFileMock).toHaveBeenCalledTimes(1)
    })

    it('a trim does not compress the song a second time from the MP3 itself', async () => {
      nextProbe(PROBE_192)
      nextRun()
      vi.mocked(renameSync).mockImplementation(() => { throw refused() })
      const failed = expect(retrimFile('C:\\rec\\song.mp3', 1, 5, { path: 'C:\\Temp\\autotape_source.wav', startSec: 0 })).rejects.toMatchObject({ code: 'EBUSY' })
      await vi.advanceTimersByTimeAsync(2_000)
      await failed
      expect(execFileMock).toHaveBeenCalledTimes(2) // the bitrate probe and one encode
    })
  })

  it('clears a temp file left by an earlier crash before it starts', async () => {
    nextRun()
    await encodeRecording(request())
    expect(vi.mocked(unlinkSync).mock.invocationCallOrder[0]).toBeLessThan(execFileMock.mock.invocationCallOrder[0])
    expect(unlinkSync).toHaveBeenCalledWith('C:\\Music\\song.mp3.part')
  })

  describe('a cover ffmpeg cannot use', () => {
    const withCover = (): EncodeRequest => request({ tags: { title: 'T', coverPath: 'C:\\Temp\\bad.jpg' } })

    it('tries once more without the cover, so the song is saved with its text tags', async () => {
      nextRun(new Error('Invalid data found when processing input'))
      nextRun()

      await encodeRecording(withCover())

      expect(execFileMock).toHaveBeenCalledTimes(2)
      expect(argsOf(0)).toContain('C:\\Temp\\bad.jpg')
      expect(argsOf(1)).not.toContain('C:\\Temp\\bad.jpg')
      expect(argsOf(1)).toContain('title=T')
      expect(renameSync).toHaveBeenCalledTimes(1)
      expect(renameSync).toHaveBeenCalledWith('C:\\Music\\song.mp3.part', 'C:\\Music\\song.mp3')
    })

    it('reports the second error, and saves nothing, when the retry fails too', async () => {
      nextRun(new Error('first'))
      nextRun(new Error('second'))

      await expect(encodeRecording(withCover())).rejects.toThrow('second')
      expect(execFileMock).toHaveBeenCalledTimes(2)
      expect(renameSync).not.toHaveBeenCalled()
    })

    it('does not retry after a timeout: that would double the wait', async () => {
      nextRun(Object.assign(new Error('timed out'), { killed: true }))
      await expect(encodeRecording(withCover())).rejects.toThrow(/took longer than 120 seconds/)
      expect(execFileMock).toHaveBeenCalledTimes(1)
    })

    it('does not retry when ffmpeg itself cannot be started', async () => {
      nextRun(Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' }))
      await expect(encodeRecording(withCover())).rejects.toThrow('ENOENT')
      expect(execFileMock).toHaveBeenCalledTimes(1)
    })

    it('does not retry when there was no cover to drop', async () => {
      nextRun(new Error('disk full'))
      await expect(encodeRecording(request())).rejects.toThrow('disk full')
      expect(execFileMock).toHaveBeenCalledTimes(1)
    })
  })

  it('ignores the bitrate setting for FLAC, which has none, so a stray value cannot stop a save', async () => {
    nextRun()
    await encodeRecording(request({ format: 'flac', output: 'C:\\Music\\song.flac', bitrateKbps: 0 }))
    expect(execFileMock).toHaveBeenCalledTimes(1)
  })

  it('still refuses a nonsense bitrate for a format that uses one', async () => {
    await expect(encodeRecording(request({ format: 'opus', bitrateKbps: 0 }))).rejects.toThrow('Invalid bitrate')
    expect(execFileMock).not.toHaveBeenCalled()
  })

  describe('a format that cannot hold a cover', () => {
    it('is encoded once, without the cover, and an ffmpeg failure is not retried', async () => {
      nextRun(new Error('disk full'))
      await expect(
        encodeRecording(request({ format: 'opus', output: 'C:\\Music\\song.opus', tags: { title: 'T', coverPath: 'C:\\Temp\\art.jpg' } }))
      ).rejects.toThrow('disk full')
      expect(execFileMock).toHaveBeenCalledTimes(1)
      expect(argsOf(0)).not.toContain('C:\\Temp\\art.jpg')
    })

    it('moves the finished file into place', async () => {
      nextRun()
      await encodeRecording(request({ format: 'opus', output: 'C:\\Music\\song.opus', tags: { title: 'T', coverPath: 'C:\\Temp\\art.jpg' } }))
      expect(renameSync).toHaveBeenCalledWith('C:\\Music\\song.opus.part', 'C:\\Music\\song.opus')
    })
  })

  describe('numbers and formats that make no sense are refused before ffmpeg runs', () => {
    it.each([
      ['a NaN bitrate', { bitrateKbps: NaN }],
      ['a zero bitrate', { bitrateKbps: 0 }],
      ['a negative start', { startSec: -1 }],
      ['an infinite start', { startSec: Infinity }],
      ['a zero length', { durationSec: 0 }],
      ['a NaN length', { durationSec: NaN }],
      ['WAV', { format: 'wav' as const }]
    ])('%s', async (_label, overrides) => {
      await expect(encodeRecording(request(overrides))).rejects.toThrow()
      expect(execFileMock).not.toHaveBeenCalled()
    })
  })

  it('cleans a title with a NUL in it instead of failing the save', async () => {
    nextRun()
    await encodeRecording(request({ tags: { title: 'Bad\u0000Title' } }))
    expect(argsOf(0)).toContain('title=BadTitle')
  })
})

describe('retrimFile', () => {
  it('re-encodes at the probed bitrate in ABR mode', async () => {
    nextProbe('Duration: 00:03:00.00, start: 0.000000, bitrate: 256 kb/s\n  Stream #0:0: Audio: mp3, 44100 Hz, stereo, fltp, 256 kb/s')
    nextRun()

    await retrimFile('C:\\rec\\song.mp3', 1.5, 10)

    expect(execFileMock).toHaveBeenCalledTimes(2)
    const args = argsOf(1)
    expect(valueAfter(args, '-abr')).toBe('1')
    expect(valueAfter(args, '-b:a')).toBe('256k')
    expect(renameSync).toHaveBeenCalledWith('C:\\rec\\song.mp3.retrim.mp3', 'C:\\rec\\song.mp3')
  })

  it('falls back to 192kbps when the bitrate probe finds nothing usable', async () => {
    nextProbe('ffmpeg version 6.0\nno stream info here')
    nextRun()

    await retrimFile('C:\\rec\\song.mp3', 0, 5)

    expect(valueAfter(argsOf(1), '-b:a')).toBe('192k')
  })

  it('skips bitrate probing for WAV files (stream-copy trim, no re-encode)', async () => {
    nextRun()

    await retrimFile('C:\\rec\\song.wav', 0, 5)

    expect(execFileMock).toHaveBeenCalledTimes(1)
    expect(argsOf(0)).toContain('-c')
    expect(argsOf(0)).not.toContain('-abr')
    expect(renameSync).toHaveBeenCalledWith('C:\\rec\\song.wav.retrim.wav', 'C:\\rec\\song.wav')
  })

  describe('from the lossless source', () => {
    it('makes a single-generation encode and copies the old tags and cover in the same run', async () => {
      nextProbe(PROBE_192)
      nextRun()

      const result = await retrimFile('C:\\rec\\song.mp3', 1, 5, { path: 'C:\\Temp\\autotape_source.wav', startSec: 0 })

      expect(result).toEqual({ usedLosslessSource: true })
      // The probe and the one encode: no tag reading before it and no tag writing after it.
      expect(execFileMock).toHaveBeenCalledTimes(2)
      const args = argsOf(1)
      const inputs = args.flatMap((a, i) => (args[i - 1] === '-i' ? [a] : []))
      expect(inputs).toEqual(['C:\\Temp\\autotape_source.wav', 'C:\\rec\\song.mp3'])
      expect(args.indexOf('-ss')).toBeLessThan(args.indexOf('-i'))
      expect(valueAfter(args, '-map_metadata')).toBe('1')
      expect(args).toContain('1:v?')
      expect(valueAfter(args, '-b:a')).toBe('192k')
      expect(renameSync).toHaveBeenCalledWith('C:\\rec\\song.mp3.retrim.mp3', 'C:\\rec\\song.mp3')
    })

    it('trims only the audio input, not the old file used for its tags', async () => {
      nextProbe(PROBE_192)
      nextRun()
      await retrimFile('C:\\rec\\song.mp3', 2, 7, { path: 'C:\\Temp\\autotape_source.wav', startSec: 0 })
      const args = argsOf(1)
      expect(valueAfter(args, '-ss')).toBe('2.000')
      expect(valueAfter(args, '-t')).toBe('5.000')
      expect(args.filter((a) => a === '-ss')).toHaveLength(1)
    })

    it.each([
      ['counts from where the song starts in the recording', 2, 7, '25.300', '5.000'],
      ['stops where the song ends, not in the next one', 170, 185, '193.300', '10.000']
    ])('%s (#73)', async (_name, from, to, ss, t) => {
      nextProbe(PROBE_192)
      nextRun()
      await retrimFile('C:\\rec\\song.mp3', from, to, { path: 'C:\\Temp\\autotape_source.wav', startSec: 23.3, endSec: 203.3 })
      expect(valueAfter(argsOf(1), '-ss')).toBe(ss)
      expect(valueAfter(argsOf(1), '-t')).toBe(t)
    })

    it('falls back to the lossy re-encode when the source run fails (e.g. evicted mid-race)', async () => {
      nextProbe('Duration: 00:03:00.00, bitrate: 256 kb/s\n  Stream #0:0: Audio: mp3, 44100 Hz, stereo, fltp, 256 kb/s')
      nextRun(new Error('ENOENT: no such file or directory'))
      nextRun()

      const result = await retrimFile('C:\\rec\\song.mp3', 1, 5, { path: 'C:\\Temp\\autotape_gone.wav', startSec: 0 })

      expect(result).toEqual({ usedLosslessSource: false })
      expect(execFileMock).toHaveBeenCalledTimes(3)
      const fallback = argsOf(2)
      expect(valueAfter(fallback, '-i')).toBe('C:\\rec\\song.mp3')
      expect(valueAfter(fallback, '-b:a')).toBe('256k')
      expect(valueAfter(fallback, '-map_metadata')).toBe('0')
      expect(fallback).toContain('0:v?')
      expect(renameSync).toHaveBeenCalledTimes(1)
    })
  })

  describe('other formats', () => {
    it('trims a FLAC by decoding and encoding it again: lossless, so no source and no bitrate probe', async () => {
      nextRun()

      const result = await retrimFile('C:\\rec\\song.flac', 1, 3, { path: 'C:\\Temp\\autotape_source.wav', startSec: 0 })

      expect(result).toEqual({ usedLosslessSource: false })
      expect(execFileMock).toHaveBeenCalledTimes(1)
      const args = argsOf(0)
      expect(valueAfter(args, '-i')).toBe('C:\\rec\\song.flac')
      expect(args).not.toContain('C:\\Temp\\autotape_source.wav')
      expect(valueAfter(args, '-codec:a')).toBe('flac')
      expect(args).not.toContain('-b:a')
      expect(valueAfter(args, '-map_metadata')).toBe('0')
      expect(args).toContain('0:v?')
      expect(renameSync).toHaveBeenCalledWith('C:\\rec\\song.flac.retrim.flac', 'C:\\rec\\song.flac')
    })

    it('trims an Opus from the lossless source at the original bitrate, without a cover mapping', async () => {
      nextProbe('Duration: 00:03:00.00, start: 0.000000, bitrate: 128 kb/s\n  Stream #0:0: Audio: opus, 48000 Hz, stereo, fltp')
      nextRun()

      const result = await retrimFile('C:\\rec\\song.opus', 1, 5, { path: 'C:\\Temp\\autotape_source.wav', startSec: 0 })

      expect(result).toEqual({ usedLosslessSource: true })
      const args = argsOf(1)
      expect(valueAfter(args, '-codec:a')).toBe('libopus')
      expect(valueAfter(args, '-b:a')).toBe('128k')
      expect(valueAfter(args, '-ar')).toBe('48000')
      expect(args).not.toContain('1:v?')
      expect(valueAfter(args, '-map_metadata')).toBe('1')
      expect(renameSync).toHaveBeenCalledWith('C:\\rec\\song.opus.retrim.opus', 'C:\\rec\\song.opus')
    })

    it.each([
      ['from the lossless source', true, '1'],
      ['from the file itself', false, '0']
    ])('copies the audio stream tags too when retrimming an Opus %s (Opus keeps them there)', async (_name, withSource, input) => {
      nextProbe(PROBE_192)
      nextRun()

      await retrimFile('C:\\rec\\song.opus', 1, 5, withSource ? { path: 'C:\\Temp\\autotape_source.wav', startSec: 0 } : undefined)

      const args = argsOf(1)
      expect(valueAfter(args, '-map_metadata')).toBe(input)
      expect(valueAfter(args, '-map_metadata:s:a:0')).toBe(`${input}:s:a:0`)
    })

    it('trims an M4A from the lossless source, keeping the old cover', async () => {
      nextProbe('Duration: 00:03:00.00, start: 0.000000, bitrate: 256 kb/s\n  Stream #0:0: Audio: aac (LC), 44100 Hz, stereo, fltp, 256 kb/s')
      nextRun()

      const result = await retrimFile('C:\\rec\\song.m4a', 1, 5, { path: 'C:\\Temp\\autotape_source.wav', startSec: 0 })

      expect(result).toEqual({ usedLosslessSource: true })
      const args = argsOf(1)
      expect(valueAfter(args, '-codec:a')).toBe('aac')
      expect(valueAfter(args, '-b:a')).toBe('256k')
      expect(valueAfter(args, '-f')).toBe('ipod')
      expect(args).toContain('1:v?')
      expect(renameSync).toHaveBeenCalledWith('C:\\rec\\song.m4a.retrim.m4a', 'C:\\rec\\song.m4a')
    })

    it('falls back to the file itself for an M4A when the source is gone', async () => {
      nextProbe(PROBE_192)
      nextRun(new Error('source gone'))
      nextRun()

      const result = await retrimFile('C:\\rec\\song.m4a', 1, 5, { path: 'C:\\Temp\\gone.wav', startSec: 0 })

      expect(result).toEqual({ usedLosslessSource: false })
      expect(valueAfter(argsOf(2), '-i')).toBe('C:\\rec\\song.m4a')
      expect(argsOf(2)).toContain('0:v?')
    })
  })

  it.each([
    ['times out', Object.assign(new Error('timed out'), { killed: true })],
    ['cannot be started', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })]
  ])('does not start a second attempt when ffmpeg %s', async (_label, error) => {
    nextProbe(PROBE_192)
    nextRun(error)

    await expect(retrimFile('C:\\rec\\song.mp3', 1, 5, { path: 'C:\\Temp\\autotape_source.wav', startSec: 0 })).rejects.toBeDefined()

    expect(execFileMock).toHaveBeenCalledTimes(2)
    expect(renameSync).not.toHaveBeenCalled()
  })

  it('leaves the original file alone, and removes the temp file, when the re-encode fails', async () => {
    nextProbe(PROBE_192)
    nextRun(new Error('ffmpeg exploded'))

    await expect(retrimFile('C:\\rec\\song.mp3', 1, 5)).rejects.toThrow('ffmpeg exploded')

    expect(renameSync).not.toHaveBeenCalled()
    expect(unlinkSync).toHaveBeenCalledWith('C:\\rec\\song.mp3.retrim.mp3')
    expect(unlinkSync).not.toHaveBeenCalledWith('C:\\rec\\song.mp3')
  })

  it('does not replace the original with an empty result', async () => {
    nextProbe(PROBE_192)
    nextRun()
    vi.mocked(statSync).mockReturnValue({ size: 0 } as ReturnType<typeof statSync>)

    await expect(retrimFile('C:\\rec\\song.mp3', 1, 5)).rejects.toThrow(/empty/)
    expect(renameSync).not.toHaveBeenCalled()
  })

  it.each([['C:\\rec\\song.txt'], ['C:\\rec\\song'], ['C:\\rec\\song.mp3.part']])('refuses %s before ffmpeg runs', async (path) => {
    await expect(retrimFile(path, 0, 5)).rejects.toThrow(/Unsupported/)
    expect(execFileMock).not.toHaveBeenCalled()
  })
})

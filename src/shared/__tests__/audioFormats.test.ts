import { describe, expect, it } from 'vitest'
import { AUDIO_FORMATS, MEDIA_FORMAT_IDS, audioFormatOfPath, getAudioFormat, nearestBitrate, usesBitrate } from '../audioFormats'

describe('audio format table', () => {
  it('uses the id as the file extension, so a saved file name can be built from the setting', () => {
    for (const f of AUDIO_FORMATS) expect(f.extension).toBe(`.${f.id}`)
  })

  it('lists every id once', () => {
    expect(new Set(MEDIA_FORMAT_IDS).size).toBe(MEDIA_FORMAT_IDS.length)
  })

  it('only gives a bitrate setting to formats that are encoded', () => {
    for (const f of AUDIO_FORMATS) if (usesBitrate(f)) expect(f.encoded).toBe(true)
  })

  it('only calls a format lossy when it is encoded', () => {
    for (const f of AUDIO_FORMATS) if (f.lossy) expect(f.encoded).toBe(true)
  })

  it('gives every lossy format a bitrate list, and no lossless format one', () => {
    for (const f of AUDIO_FORMATS) expect(usesBitrate(f)).toBe(f.lossy)
  })

  it('keeps every bitrate list sorted and inside the range the settings accept (64 to 320)', () => {
    for (const f of AUDIO_FORMATS) {
      const list: readonly number[] = f.bitrates
      expect([...list].sort((x, y) => x - y)).toEqual(list)
      for (const k of list) expect(k).toBeGreaterThanOrEqual(64)
      for (const k of list) expect(k).toBeLessThanOrEqual(320)
    }
  })

  it('has the formats the app saves, with their extensions', () => {
    expect(MEDIA_FORMAT_IDS).toEqual(['mp3', 'flac', 'opus', 'm4a', 'wav'])
  })

  it('says which formats can hold the cover: not Opus, and not WAV', () => {
    expect(AUDIO_FORMATS.filter((f) => f.embedsCover).map((f) => f.id)).toEqual(['mp3', 'flac', 'm4a'])
  })

  it('finds a format by id', () => {
    expect(getAudioFormat('mp3')).toMatchObject({ lossy: true, encoded: true })
    expect(getAudioFormat('flac')).toMatchObject({ lossy: false, encoded: true })
    expect(getAudioFormat('opus')).toMatchObject({ lossy: true, encoded: true, embedsCover: false })
    expect(getAudioFormat('m4a')).toMatchObject({ lossy: true, encoded: true, label: 'AAC (M4A)' })
    expect(getAudioFormat('wav')).toMatchObject({ lossy: false, encoded: false })
  })

  it('throws on an id that is not in the table instead of answering with a guess', () => {
    expect(() => getAudioFormat('ogg' as never)).toThrow(/Unknown audio format/)
  })
})

describe('audioFormatOfPath', () => {
  it.each([
    ['C:\\Music\\song.mp3', 'mp3'],
    ['C:\\Music\\SONG.MP3', 'mp3'],
    ['C:\\Music\\a.b.c.wav', 'wav'],
    ['/music/song.wav', 'wav'],
    ['C:\\Music\\song.FLAC', 'flac'],
    ['C:\\Music\\song.opus', 'opus'],
    ['C:\\Music\\song.M4a', 'm4a']
  ])('reads the format of %s', (path, id) => {
    expect(audioFormatOfPath(path)?.id).toBe(id)
  })

  it.each([
    ['C:\\Music\\song.txt'],
    ['C:\\Music\\song'],
    ['C:\\Music.mp3\\song'],
    ['C:\\Music\\song.mp3.part'],
    ['C:\\Music\\song.ogg'],
    ['C:\\Music\\song.aac'],
    ['C:\\Music\\.mp3x'],
    ['']
  ])('answers nothing for %s', (path) => {
    expect(audioFormatOfPath(path)).toBeUndefined()
  })
})

describe('nearestBitrate', () => {
  it('keeps a value the format offers', () => {
    expect(nearestBitrate(getAudioFormat('mp3'), 192)).toBe(192)
    expect(nearestBitrate(getAudioFormat('opus'), 96)).toBe(96)
  })

  it('moves a value to the closest one the format offers', () => {
    expect(nearestBitrate(getAudioFormat('opus'), 320)).toBe(192)
    expect(nearestBitrate(getAudioFormat('opus'), 256)).toBe(192)
    expect(nearestBitrate(getAudioFormat('mp3'), 64)).toBe(128)
    expect(nearestBitrate(getAudioFormat('m4a'), 100)).toBe(128)
  })

  it('takes the lower one when two are equally close', () => {
    expect(nearestBitrate(getAudioFormat('mp3'), 144)).toBe(128)
  })

  it('leaves a format with no bitrate setting alone', () => {
    expect(nearestBitrate(getAudioFormat('flac'), 320)).toBe(320)
    expect(nearestBitrate(getAudioFormat('wav'), 7)).toBe(7)
  })

  it('does not turn a value that is not a number into a bitrate', () => {
    expect(nearestBitrate(getAudioFormat('mp3'), NaN)).toBeNaN()
  })
})

import { describe, expect, it } from 'vitest'
import { AUDIO_FORMATS, MEDIA_FORMAT_IDS, audioFormatOfPath, getAudioFormat } from '../audioFormats'

describe('audio format table', () => {
  it('uses the id as the file extension, so a saved file name can be built from the setting', () => {
    for (const f of AUDIO_FORMATS) expect(f.extension).toBe(`.${f.id}`)
  })

  it('lists every id once', () => {
    expect(new Set(MEDIA_FORMAT_IDS).size).toBe(MEDIA_FORMAT_IDS.length)
  })

  it('only gives a bitrate setting to formats that are encoded', () => {
    for (const f of AUDIO_FORMATS) if (f.usesBitrate) expect(f.encoded).toBe(true)
  })

  it('only calls a format lossy when it is encoded', () => {
    for (const f of AUDIO_FORMATS) if (f.lossy) expect(f.encoded).toBe(true)
  })

  it('finds a format by id', () => {
    expect(getAudioFormat('mp3')).toMatchObject({ lossy: true, encoded: true, usesBitrate: true })
    expect(getAudioFormat('wav')).toMatchObject({ lossy: false, encoded: false, usesBitrate: false })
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
    ['/music/song.wav', 'wav']
  ])('reads the format of %s', (path, id) => {
    expect(audioFormatOfPath(path)?.id).toBe(id)
  })

  it.each([
    ['C:\\Music\\song.txt'],
    ['C:\\Music\\song'],
    ['C:\\Music.mp3\\song'],
    ['C:\\Music\\song.mp3.part'],
    ['C:\\Music\\.mp3x'],
    ['']
  ])('answers nothing for %s', (path) => {
    expect(audioFormatOfPath(path)).toBeUndefined()
  })
})

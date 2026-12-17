import { describe, expect, it } from 'vitest'
import { describeFile } from './entryDetails'

describe('describeFile', () => {
  it('splits a Windows path into name, folder and format', () => {
    expect(describeFile('D:\\Music\\Daft Punk\\Discovery\\One More Time.mp3')).toEqual({
      fileName: 'One More Time.mp3',
      folder: 'D:\\Music\\Daft Punk\\Discovery',
      format: 'MP3'
    })
  })

  it('handles forward slashes', () => {
    expect(describeFile('/music/a.wav')).toEqual({ fileName: 'a.wav', folder: '/music', format: 'WAV' })
  })

  it('returns null when there is no file', () => {
    expect(describeFile('')).toBeNull()
    expect(describeFile('   ')).toBeNull()
    expect(describeFile('C:\\Music\\')).toBeNull()
  })

  it('has an empty folder for a bare file name', () => {
    expect(describeFile('a.mp3')).toEqual({ fileName: 'a.mp3', folder: '', format: 'MP3' })
  })

  it('leaves the format empty when the name has no extension', () => {
    expect(describeFile('C:\\Music\\README')?.format).toBe('')
    expect(describeFile('C:\\Music\\.hidden')?.format).toBe('')
  })

  it('does not take the tail of a dotted title for a format', () => {
    expect(describeFile('C:\\Music\\Mr. Brightside - The Killers')?.format).toBe('')
    expect(describeFile('C:\\Music\\Song.with.long tail here')?.format).toBe('')
  })
})

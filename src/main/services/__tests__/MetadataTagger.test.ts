import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GsmtcTrack } from '../GsmtcService'

const existsSyncMock = vi.fn()
vi.mock('fs', () => {
  const existsSync = (path: string) => existsSyncMock(path)
  return { existsSync, default: { existsSync } }
})

import { buildEncodeTags } from '../MetadataTagger'

function track(overrides: Partial<GsmtcTrack> = {}): GsmtcTrack {
  return {
    artist: 'Artist',
    title: 'Title',
    album: 'Album',
    albumArtFile: '',
    isPlaying: true,
    ...overrides
  }
}

describe('buildEncodeTags', () => {
  beforeEach(() => {
    existsSyncMock.mockReset()
    existsSyncMock.mockReturnValue(true)
  })

  it('carries the title, artist and album', () => {
    expect(buildEncodeTags(track())).toMatchObject({ title: 'Title', artist: 'Artist', album: 'Album' })
  })

  it('leaves out an empty title, artist or album instead of passing an empty value', () => {
    const tags = buildEncodeTags(track({ title: '', artist: '', album: '' }))
    expect(tags.title).toBeUndefined()
    expect(tags.artist).toBeUndefined()
    expect(tags.album).toBeUndefined()
  })

  it('passes the cover path on when the file exists', () => {
    const tags = buildEncodeTags(track({ albumArtFile: 'C:\\tmp\\art.jpg' }))
    expect(existsSyncMock).toHaveBeenCalledWith('C:\\tmp\\art.jpg')
    expect(tags.coverPath).toBe('C:\\tmp\\art.jpg')
  })

  it('continues without a cover (rather than throwing) when the cover file is not there', () => {
    existsSyncMock.mockReturnValue(false)
    const tags = buildEncodeTags(track({ albumArtFile: 'C:\\tmp\\missing.jpg' }))
    expect(tags.coverPath).toBeUndefined()
    expect(tags.title).toBe('Title')
  })

  it('writes no note about missing parts of the song: the file carries only its title, artist, album and cover', () => {
    expect(Object.keys(buildEncodeTags(track({ albumArtFile: 'C:\\tmp\\art.jpg' }))).sort()).toEqual(['album', 'artist', 'coverPath', 'title'])
  })

  it('does not look for a cover when the track has none', () => {
    expect(buildEncodeTags(track()).coverPath).toBeUndefined()
    expect(existsSyncMock).not.toHaveBeenCalled()
  })
})

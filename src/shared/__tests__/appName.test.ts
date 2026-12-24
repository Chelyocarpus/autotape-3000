import { describe, expect, it } from 'vitest'
import { appName } from '../appName'

describe('appName', () => {
  it.each([
    ['Spotify.exe', 'Spotify'],
    ['SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify', 'Spotify'],
    ['Microsoft.ZuneMusic_8wekyb3d8bbwe!App', 'ZuneMusic'],
    ['Chromium.SQMKDU6YP47IOPXUYE7XS6SN3I', 'Chromium (Spotify or similar)'],
    ['Chromium', 'Chromium (Spotify or similar)'],
    ['308046B0AF4A39CB', 'Firefox'],
    ['MSEdge', 'Microsoft Edge'],
    ['Chrome', 'Google Chrome'],
    ['foobar2000.exe', 'foobar2000'],
    ['com.example.player', 'com.example.player'],
    ['.exe', '.exe'],
    ['constructor', 'constructor']
  ])('%s is shown as %s', (id, name) => {
    expect(appName(id)).toBe(name)
  })
})

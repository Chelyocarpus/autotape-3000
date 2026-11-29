import { describe, expect, it, vi } from 'vitest'

vi.mock('../FfmpegResolver', () => ({
  resolveFfmpegPath: async () => 'C:\\fake\\ffmpeg.exe'
}))
vi.mock('child_process', () => {
  const execFile = vi.fn()
  return { execFile, default: { execFile } }
})

import { buildDeviceList } from '../AudioDevices'

describe('buildDeviceList', () => {
  it('puts an "Automatic" entry first that keeps the stored id "default"', () => {
    const list = buildDeviceList(['Microphone (Realtek)'])
    expect(list[0].id).toBe('default')
    expect(list.slice(1)).toEqual([{ id: 'dshow:audio=Microphone (Realtek)', name: 'Microphone (Realtek)' }])
  })

  it('names the loopback device Automatic resolves to', () => {
    const list = buildDeviceList(['Microphone (Realtek)', 'CABLE Output (VB-Audio Virtual Cable)'])
    expect(list[0].name).toBe('Automatic: CABLE Output (VB-Audio Virtual Cable)')
  })

  it('says so when Automatic can only fall back to a non-loopback device', () => {
    const list = buildDeviceList(['Microphone (Realtek)'])
    expect(list[0].name).toBe('Automatic: Microphone (Realtek) (no virtual cable found)')
  })

  it('no longer claims to be the default audio output', () => {
    for (const names of [[], ['Microphone (Realtek)'], ['Stereo Mix (Realtek)']]) {
      expect(buildDeviceList(names)[0].name).not.toMatch(/default audio output/i)
    }
  })

  it('says so when no capture device exists', () => {
    expect(buildDeviceList([])).toEqual([{ id: 'default', name: 'Automatic (no capture device found)' }])
  })
})

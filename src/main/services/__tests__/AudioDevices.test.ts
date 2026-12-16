import { describe, expect, it, vi } from 'vitest'

vi.mock('../FfmpegResolver', () => ({
  resolveFfmpegPath: async () => 'C:\\fake\\ffmpeg.exe'
}))
vi.mock('child_process', () => {
  const execFile = vi.fn()
  return { execFile, default: { execFile } }
})

import { execFile } from 'child_process'
import { buildDeviceList, listAudioDevices } from '../AudioDevices'

type ExecFileCallback = (err: Error | null, stdout?: string, stderr?: string) => void
const execFileMock = vi.mocked(execFile) as unknown as ReturnType<typeof vi.fn>

describe('listAudioDevices', () => {
  it('lists devices from the output even though ffmpeg exits non-zero (it always does here)', async () => {
    const out = ['[dshow @ 0000] DirectShow audio devices', '[dshow @ 0000]  "CABLE Output (VB-Audio Virtual Cable)"'].join('\n')
    execFileMock.mockImplementation((_b: string, _a: string[], _o: unknown, cb: ExecFileCallback) => {
      cb(new Error('Immediate exit requested'), '', out)
    })
    const list = await listAudioDevices()
    expect(list.map((d) => d.name)).toEqual([
      'Automatic: CABLE Output (VB-Audio Virtual Cable)',
      'CABLE Output (VB-Audio Virtual Cable)'
    ])
  })

  it('names ffmpeg as the problem when it cannot run at all (no output)', async () => {
    execFileMock.mockImplementation((_b: string, _a: string[], _o: unknown, cb: ExecFileCallback) => {
      cb(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }), '', '')
    })
    const list = await listAudioDevices()
    expect(list).toHaveLength(1)
    expect(list[0].id).toBe('default')
    expect(list[0].name).toMatch(/ffmpeg/i)
    expect(list[0].name).not.toMatch(/no capture device found/i)
  })

  it('still says "no capture device found" when ffmpeg ran but listed nothing', async () => {
    execFileMock.mockImplementation((_b: string, _a: string[], _o: unknown, cb: ExecFileCallback) => {
      cb(new Error('Immediate exit requested'), '', '[dshow @ 0000] DirectShow audio devices\n')
    })
    expect((await listAudioDevices())[0].name).toBe('Automatic (no capture device found)')
  })
})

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

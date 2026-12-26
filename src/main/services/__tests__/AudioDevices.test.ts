import { describe, expect, it, vi } from 'vitest'

vi.mock('../FfmpegResolver', () => ({
  resolveFfmpegPath: async () => 'C:\\fake\\ffmpeg.exe'
}))
vi.mock('child_process', () => {
  const execFile = vi.fn()
  return { execFile, default: { execFile } }
})

const canCapturePlayer = vi.hoisted(() => vi.fn(() => false))
vi.mock('../PlayerHelper', () => ({ canCapturePlayer }))

import { execFile } from 'child_process'
import { buildDeviceList, listAudioDevices } from '../AudioDevices'

type ExecFileCallback = (err: Error | null, stdout?: string, stderr?: string) => void
const execFileMock = vi.mocked(execFile) as unknown as ReturnType<typeof vi.fn>

describe('listAudioDevices', () => {
  it('offers the player itself first where Windows can record it, even when ffmpeg cannot run', async () => {
    canCapturePlayer.mockReturnValueOnce(true)
    execFileMock.mockImplementation((_b: string, _a: string[], _o: unknown, cb: ExecFileCallback) => {
      cb(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }), '', '')
    })
    expect((await listAudioDevices()).map((d) => d.id)).toEqual(['player', 'default'])
  })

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

describe('a cut-off device list is not shown as the whole list (#60)', () => {
  const timedOut = (): Error => Object.assign(new Error('Command failed: timed out'), { killed: true, signal: 'SIGTERM' })
  const MIC = '[dshow @ 0000]  "Microphone (Realtek)" (audio)'
  const CABLE = '[dshow @ 0000]  "CABLE Output (VB-Audio Virtual Cable)" (audio)'

  it('says the list may be incomplete when the run was killed after printing a microphone', async () => {
    execFileMock.mockImplementation((_b: string, _a: string[], _o: unknown, cb: ExecFileCallback) => {
      cb(timedOut(), '', MIC)
    })
    const list = await listAudioDevices()
    expect(list[0].name).toBe('Automatic: Microphone (Realtek) (no virtual cable found, list may be incomplete)')
    expect(list[0].name).not.toBe('Automatic: Microphone (Realtek) (no virtual cable found)')
  })

  it('also marks a cut-off list that already holds a cable', async () => {
    execFileMock.mockImplementation((_b: string, _a: string[], _o: unknown, cb: ExecFileCallback) => {
      cb(timedOut(), '', CABLE)
    })
    expect((await listAudioDevices())[0].name).toBe('Automatic: CABLE Output (VB-Audio Virtual Cable) (list may be incomplete)')
  })

  it('says the search timed out when it was killed before printing any device', async () => {
    execFileMock.mockImplementation((_b: string, _a: string[], _o: unknown, cb: ExecFileCallback) => {
      cb(timedOut(), '', '')
    })
    const list = await listAudioDevices()
    expect(list).toHaveLength(1)
    expect(list[0].name).toMatch(/timed out/i)
    expect(list[0].name).not.toMatch(/no capture device found/i)
    expect(list[0].name).not.toMatch(/ffmpeg couldn/i)
  })

  it('still treats the normal non-zero exit of a finished listing as complete', async () => {
    execFileMock.mockImplementation((_b: string, _a: string[], _o: unknown, cb: ExecFileCallback) => {
      cb(Object.assign(new Error('Immediate exit requested'), { code: 1 }), '', `${MIC}\nError opening input: Immediate exit requested`)
    })
    expect((await listAudioDevices())[0].name).toBe('Automatic: Microphone (Realtek) (no virtual cable found)')
  })

  it('treats an ffmpeg that crashed after printing a microphone as incomplete', async () => {
    execFileMock.mockImplementation((_b: string, _a: string[], _o: unknown, cb: ExecFileCallback) => {
      cb(Object.assign(new Error('crashed'), { code: 3221225477 }), '', MIC)
    })
    expect((await listAudioDevices())[0].name).toBe('Automatic: Microphone (Realtek) (no virtual cable found, list may be incomplete)')
  })
})

describe('buildDeviceList', () => {
  it('passes on that the list was cut short or could not be read, and nothing when it is whole', () => {
    expect(buildDeviceList(['Microphone (Realtek)'], 'incomplete')[0].listing).toBe('incomplete')
    expect(buildDeviceList([], 'failed')[0].listing).toBe('failed')
    expect(buildDeviceList(['Microphone (Realtek)'])[0]).not.toHaveProperty('listing')
  })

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

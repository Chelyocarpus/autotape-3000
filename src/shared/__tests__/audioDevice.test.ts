import { describe, expect, it } from 'vitest'
import { AUTO_DEVICE_ID, captureSource, isLoopbackDevice, parseDshowAudioNames, pickAutoDevice } from '../audioDevice'

describe('captureSource', () => {
  it('names the player for the player device, whatever the case, and leaves other devices as they are', () => {
    expect(captureSource('player', ' Some.App ')).toBe('player:some.app')
    expect(captureSource('default', 'Some.App')).toBe('default')
    expect(captureSource('dshow:audio=Mic', undefined)).toBe('dshow:audio=Mic')
  })

  it('is null while the player is not known', () => {
    expect(captureSource('player', undefined)).toBeNull()
    expect(captureSource('player', ' ')).toBeNull()
  })
})

describe('isLoopbackDevice', () => {
  it('recognises virtual cables and Stereo Mix, not microphones', () => {
    expect(isLoopbackDevice('CABLE Output (VB-Audio Virtual Cable)')).toBe(true)
    expect(isLoopbackDevice('Stereo Mix (Realtek(R) Audio)')).toBe(true)
    expect(isLoopbackDevice('Microphone (Realtek(R) Audio)')).toBe(false)
  })
})

describe('pickAutoDevice', () => {
  const mic = { name: 'Microphone (Realtek)' }
  const cable = { name: 'CABLE Output (VB-Audio Virtual Cable)' }
  const mix = { name: 'Stereo Mix (Realtek)' }

  it('prefers a loopback device over an earlier-listed microphone', () => {
    expect(pickAutoDevice([mic, cable])).toBe(cable)
  })

  it('takes the first loopback device when there are several', () => {
    expect(pickAutoDevice([mic, mix, cable])).toBe(mix)
  })

  it('falls back to the first device when none is a loopback device', () => {
    expect(pickAutoDevice([mic, { name: 'Line In' }])).toBe(mic)
  })

  it('returns null when there are no devices', () => {
    expect(pickAutoDevice([])).toBeNull()
  })

  it('keeps the settings id stable for configs saved before the rename', () => {
    expect(AUTO_DEVICE_ID).toBe('default')
  })
})

describe('parseDshowAudioNames', () => {
  const output = [
    '[dshow @ 0000] DirectShow video devices (some may be both video and audio devices)',
    '[dshow @ 0000]  "Integrated Camera"',
    '[dshow @ 0000]     Alternative name "@device_pnp_\\\\?\\usb#vid_04f2"',
    '[dshow @ 0000] DirectShow audio devices',
    '[dshow @ 0000]  "Microphone (Realtek(R) Audio)"',
    '[dshow @ 0000]     Alternative name "@device_cm_{33D9A762}\\wave_{1}"',
    '[dshow @ 0000]  "CABLE Output (VB-Audio Virtual Cable)"',
    '[dshow @ 0000]  "CABLE Output (VB-Audio Virtual Cable)"',
    '[dshow @ 0000]  "dummy"',
    'dummy: Immediate exit requested'
  ].join('\n')

  it('lists audio devices only, once each, without alternative names or the placeholder', () => {
    expect(parseDshowAudioNames(output)).toEqual([
      'Microphone (Realtek(R) Audio)',
      'CABLE Output (VB-Audio Virtual Cable)'
    ])
  })

  // ffmpeg 5+ (the bundled 6.1.1) prints no headings; each device is tagged with its type instead.
  it('keeps only audio devices when ffmpeg tags each line instead of printing headings', () => {
    const tagged = [
      '[dshow @ 0000] "OBS Virtual Camera" (video)',
      '[dshow @ 0000]   Alternative name "@device_sw_{860BB310}\\{A3FCE0F5}"',
      '[dshow @ 0000] "Mikrofon (Superlux E205U)" (audio)',
      '[dshow @ 0000]   Alternative name "@device_cm_{33D9A762}\\wave_{DC7193C0}"',
      '[dshow @ 0000] "Capture Card" (audio, video)',
      '[dshow @ 0000] "Mystery" (none)',
      '[dshow @ 0000] "CABLE Output (VB-Audio Virtual Cable)" (audio)',
      '[dshow @ 0000] "CABLE Output (VB-Audio Virtual Cable)" (audio)',
      'dummy: Immediate exit requested'
    ].join('\n')
    expect(parseDshowAudioNames(tagged)).toEqual([
      'Mikrofon (Superlux E205U)',
      'Capture Card',
      'CABLE Output (VB-Audio Virtual Cable)'
    ])
  })

  it('lets a (video) tag win over the audio heading when both appear', () => {
    const both = [
      '[dshow @ 0000] DirectShow audio devices',
      '[dshow @ 0000]  "Mic" (audio)',
      '[dshow @ 0000]  "Cam" (video)',
      '[dshow @ 0000]  "Plain Mic"'
    ].join('\n')
    expect(parseDshowAudioNames(both)).toEqual(['Mic', 'Plain Mic'])
  })

  it('handles Windows line endings on the tagged layout', () => {
    const tagged = '[dshow @ 0] "Cam" (video)\r\n[dshow @ 0] "Mic" (audio)\r\n'
    expect(parseDshowAudioNames(tagged)).toEqual(['Mic'])
  })

  it('returns an empty list for output with no devices', () => {
    expect(parseDshowAudioNames('ffmpeg version x\nI/O error')).toEqual([])
  })
})

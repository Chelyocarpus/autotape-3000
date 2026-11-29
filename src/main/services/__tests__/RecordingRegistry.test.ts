import { beforeEach, describe, expect, it } from 'vitest'
import {
  MAX_TRACKED_RECORDINGS,
  clearRecordings,
  isKnownRecording,
  registerRecording
} from '../RecordingRegistry'

describe('RecordingRegistry', () => {
  beforeEach(() => clearRecordings())

  it('knows a registered path and nothing else', () => {
    registerRecording('C:\\Music\\A - B.mp3')
    expect(isKnownRecording('C:\\Music\\A - B.mp3')).toBe(true)
    expect(isKnownRecording('C:\\Music\\Other.mp3')).toBe(false)
  })

  it('matches regardless of case, slash style or ".." segments', () => {
    registerRecording('C:\\Music\\A - B.mp3')
    expect(isKnownRecording('c:/music/a - b.MP3')).toBe(true)
    expect(isKnownRecording('C:\\Music\\sub\\..\\A - B.mp3')).toBe(true)
  })

  it('refuses a path that escapes into another folder', () => {
    registerRecording('C:\\Music\\A - B.mp3')
    expect(isKnownRecording('C:\\Music\\..\\Windows\\System32\\config\\SAM')).toBe(false)
  })

  it('answers false (never throws) for non-string or empty input', () => {
    expect(isKnownRecording(undefined)).toBe(false)
    expect(isKnownRecording(42)).toBe(false)
    expect(isKnownRecording('')).toBe(false)
    expect(() => registerRecording(undefined as unknown as string)).not.toThrow()
  })

  it('forgets the oldest paths once the cap is exceeded, keeping the newest', () => {
    for (let i = 0; i < MAX_TRACKED_RECORDINGS + 3; i++) registerRecording(`C:\\Music\\t${i}.mp3`)
    expect(isKnownRecording('C:\\Music\\t0.mp3')).toBe(false)
    expect(isKnownRecording('C:\\Music\\t2.mp3')).toBe(false)
    expect(isKnownRecording('C:\\Music\\t3.mp3')).toBe(true)
    expect(isKnownRecording(`C:\\Music\\t${MAX_TRACKED_RECORDINGS + 2}.mp3`)).toBe(true)
  })

  it('re-registering a path refreshes it instead of evicting it first', () => {
    registerRecording('C:\\Music\\keep.mp3')
    for (let i = 0; i < MAX_TRACKED_RECORDINGS - 1; i++) registerRecording(`C:\\Music\\t${i}.mp3`)
    registerRecording('C:\\Music\\keep.mp3')
    registerRecording('C:\\Music\\one-more.mp3')
    expect(isKnownRecording('C:\\Music\\keep.mp3')).toBe(true)
    expect(isKnownRecording('C:\\Music\\t0.mp3')).toBe(false)
  })
})

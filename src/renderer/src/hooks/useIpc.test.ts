import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prefetchSettings, resetSettingsCache, useRecording, useSettings } from './useIpc'
import type { RecordingEntry, SavingTrack, UserSettings } from '../types'

const baseSettings: UserSettings = {
  outputDir: 'C:\\Music',
  format: 'mp3',
  bitrate: 320,
  deviceId: 'default',
  duplicateAction: 'increment',
  sessionFilter: 'auto',
  minSaveSeconds: 0,
  folderTemplate: '',
  ffmpegPath: '',
  midSongStart: 'ask', partialSongs: 'keep', cutAfterRanOutSec: 1.2,
  cutAfterByHandSec: 0.25,
  autoCheckUpdates: true
}

describe('useSettings', () => {
  beforeEach(() => resetSettingsCache())

  it('loads settings on mount', async () => {
    const { result } = renderHook(() => useSettings())
    expect(result.current.settings).toBeNull()
    await waitFor(() => expect(result.current.settings).not.toBeNull())
  })

  it('save() persists immediately and updates local state', async () => {
    // NOTE: this hook currently saves on every call with no debouncing, so a
    // rapid burst of onChange events (e.g. dragging a slider) round-trips to
    // disk on every single one. If/when debouncing is added here, this test's
    // "called once per save() call" assertion is exactly what should change.
    const saveSettings = vi.fn(() => Promise.resolve())
    window.electronAPI.saveSettings = saveSettings

    const { result } = renderHook(() => useSettings())
    await waitFor(() => expect(result.current.settings).not.toBeNull())

    await act(async () => {
      await result.current.save({ ...baseSettings, bitrate: 128 })
    })

    expect(result.current.settings?.bitrate).toBe(128)
    expect(saveSettings).toHaveBeenCalledTimes(1)
    expect(saveSettings).toHaveBeenCalledWith(expect.objectContaining({ bitrate: 128 }))
  })
})

describe('useSettings cache', () => {
  beforeEach(() => resetSettingsCache())

  it('a later mount has settings on its very first render (no loading state)', async () => {
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve(baseSettings))
    const first = renderHook(() => useSettings())
    await waitFor(() => expect(first.result.current.settings).not.toBeNull())
    first.unmount()

    // e.g. switching back to the Settings tab: must not be null, and must not refetch.
    const second = renderHook(() => useSettings())
    expect(second.result.current.settings).toEqual(baseSettings)
    expect(window.electronAPI.getSettings).toHaveBeenCalledTimes(1)
  })

  it('prefetchSettings shares one in-flight fetch between callers', async () => {
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve(baseSettings))
    await Promise.all([prefetchSettings(), prefetchSettings(), prefetchSettings()])
    expect(window.electronAPI.getSettings).toHaveBeenCalledTimes(1)
  })

  it('a save stays visible to every consumer, and a slow fetch cannot overwrite it', async () => {
    let resolveFetch: (s: UserSettings) => void = () => {}
    window.electronAPI.getSettings = vi.fn(() => new Promise<UserSettings>((r) => { resolveFetch = r }))
    window.electronAPI.saveSettings = vi.fn(() => Promise.resolve())

    const a = renderHook(() => useSettings())
    const b = renderHook(() => useSettings())
    await act(async () => {
      await a.result.current.save({ ...baseSettings, bitrate: 192 })
    })
    expect(b.result.current.settings?.bitrate).toBe(192) // the other consumer sees it

    // The (older) fetch now completes with stale data: it must not clobber the saved value.
    await act(async () => resolveFetch({ ...baseSettings, bitrate: 320 }))
    expect(a.result.current.settings?.bitrate).toBe(192)
    expect(b.result.current.settings?.bitrate).toBe(192)
  })

  it('reports a failed load and recovers on retry', async () => {
    window.electronAPI.getSettings = vi
      .fn()
      .mockRejectedValueOnce(new Error('ipc down'))
      .mockResolvedValueOnce(baseSettings)

    const { result } = renderHook(() => useSettings())
    await waitFor(() => expect(result.current.loadError).toBe(true))
    expect(result.current.settings).toBeNull()

    act(() => result.current.retry())
    await waitFor(() => expect(result.current.settings).toEqual(baseSettings))
    expect(result.current.loadError).toBe(false)
  })
})

describe('useRecording', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('ticks elapsed time once per second while recording, and resets on stop', async () => {
    const { result } = renderHook(() => useRecording(vi.fn()))

    await act(async () => {
      await result.current.start()
    })
    expect(result.current.isRecording).toBe(true)
    expect(result.current.elapsed).toBe(0)

    act(() => {
      vi.advanceTimersByTime(3_000)
    })
    expect(result.current.elapsed).toBe(3)

    await act(async () => {
      await result.current.stop()
    })
    expect(result.current.isRecording).toBe(false)
    expect(result.current.elapsed).toBe(0)
  })

  it('surfaces a silence warning and clears it when audio resumes', async () => {
    let silenceCb = () => {}
    let audioCb = () => {}
    window.electronAPI.onSilenceWarning = (cb) => { silenceCb = cb; return () => {} }
    window.electronAPI.onAudioDetected = (cb) => { audioCb = cb; return () => {} }

    const { result } = renderHook(() => useRecording(vi.fn()))
    act(() => silenceCb())
    expect(result.current.silenceWarning).toBe(true)

    act(() => audioCb())
    expect(result.current.silenceWarning).toBe(false)
  })
})

describe('useSettings save failure', () => {
  beforeEach(() => resetSettingsCache())

  it('puts the old value back for every consumer and rethrows when the main process rejects', async () => {
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve(baseSettings))
    window.electronAPI.saveSettings = vi.fn(() => Promise.reject(new Error('disk full')))

    const a = renderHook(() => useSettings())
    const b = renderHook(() => useSettings())
    await waitFor(() => expect(a.result.current.settings).toEqual(baseSettings))
    await waitFor(() => expect(b.result.current.settings).toEqual(baseSettings))

    let thrown: unknown
    await act(async () => {
      thrown = await a.result.current.save({ ...baseSettings, bitrate: 128 }).catch((e: unknown) => e)
    })

    expect(thrown).toEqual(new Error('disk full'))
    expect(a.result.current.settings?.bitrate).toBe(320)
    expect(b.result.current.settings?.bitrate).toBe(320)
    // A later mount must not see the value that was never stored either.
    const later = renderHook(() => useSettings())
    expect(later.result.current.settings?.bitrate).toBe(320)
  })

  it('does not undo a newer successful save when an older one fails late', async () => {
    window.electronAPI.getSettings = vi.fn(() => Promise.resolve(baseSettings))
    let failOlder: (e: Error) => void = () => {}
    window.electronAPI.saveSettings = vi
      .fn()
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { failOlder = reject }))
      .mockResolvedValueOnce(undefined)

    const { result } = renderHook(() => useSettings())
    await waitFor(() => expect(result.current.settings).toEqual(baseSettings))

    let older: Promise<void> = Promise.resolve()
    await act(async () => {
      older = result.current.save({ ...baseSettings, bitrate: 128 })
      older.catch(() => {})
      await result.current.save({ ...baseSettings, bitrate: 192 })
    })
    await act(async () => {
      failOlder(new Error('late failure'))
      await older.catch(() => {})
    })

    expect(result.current.settings?.bitrate).toBe(192)
  })
})

describe('useRecording start and stop', () => {
  it('sends one start request for a double click, and ignores clicks while it is pending', async () => {
    let finishStart: () => void = () => {}
    window.electronAPI.startRecording = vi.fn(() => new Promise<void>((r) => { finishStart = r }))

    const { result } = renderHook(() => useRecording(vi.fn()))
    let first: Promise<void> = Promise.resolve()
    await act(async () => {
      first = result.current.start()
      await result.current.start()
    })
    expect(window.electronAPI.startRecording).toHaveBeenCalledTimes(1)
    expect(result.current.isRecording).toBe(false)

    await act(async () => {
      finishStart()
      await first
    })
    expect(result.current.isRecording).toBe(true)
  })

  it('shows a failed start as an error entry, stays idle, and can be retried', async () => {
    window.electronAPI.startRecording = vi
      .fn()
      .mockRejectedValueOnce(new Error('ffmpeg is missing'))
      .mockResolvedValueOnce(undefined)
    const onEntry = vi.fn()

    const { result } = renderHook(() => useRecording(onEntry))
    await act(async () => {
      await result.current.start()
    })

    expect(result.current.isRecording).toBe(false)
    expect(onEntry).toHaveBeenCalledTimes(1)
    expect(onEntry).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error', title: 'Couldn’t start recording', error: 'ffmpeg is missing' })
    )

    await act(async () => {
      await result.current.start() // the busy flag was released, so a retry goes through
    })
    expect(result.current.isRecording).toBe(true)
    expect(onEntry).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['an Error with no message', new Error('')],
    ['undefined', undefined]
  ])('gives a failed start a reason when the request fails with %s', async (_label, reason) => {
    window.electronAPI.startRecording = vi.fn().mockRejectedValueOnce(reason)
    const onEntry = vi.fn()

    const { result } = renderHook(() => useRecording(onEntry))
    await act(async () => {
      await result.current.start()
    })

    expect(onEntry).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error', title: 'Couldn’t start recording', error: 'Unknown error' })
    )
  })

  it('shows a failed stop as an error entry and stays in the recording state', async () => {
    const onEntry = vi.fn()
    const { result } = renderHook(() => useRecording(onEntry))
    await act(async () => {
      await result.current.start()
    })
    window.electronAPI.stopRecording = vi.fn(() => Promise.reject(new Error('encoder crashed')))

    await act(async () => {
      await result.current.stop()
    })

    expect(result.current.isRecording).toBe(true)
    expect(onEntry).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error', title: 'Couldn’t stop recording', error: 'encoder crashed' })
    )
  })

  it('first click waits for the song to end, a second click stops right away', async () => {
    window.electronAPI.stopRecording = vi.fn().mockResolvedValueOnce('pending').mockResolvedValueOnce('stopped')
    const { result } = renderHook(() => useRecording(vi.fn()))
    await act(async () => {
      await result.current.start()
    })

    await act(async () => {
      await result.current.stop()
    })
    expect(window.electronAPI.stopRecording).toHaveBeenLastCalledWith({ afterTrack: true })
    expect(result.current.isRecording).toBe(true)
    expect(result.current.stopPending).toBe(true)

    await act(async () => {
      await result.current.stop()
    })
    // The second request carries no "after the song" option: it is the plain, immediate stop.
    expect(window.electronAPI.stopRecording).toHaveBeenLastCalledWith()
    expect(result.current.isRecording).toBe(false)
    expect(result.current.stopPending).toBe(false)
  })

  it('a second click made before React re-renders still stops right away', async () => {
    window.electronAPI.stopRecording = vi.fn().mockResolvedValueOnce('pending').mockResolvedValueOnce('stopped')
    const { result } = renderHook(() => useRecording(vi.fn()))
    await act(async () => {
      await result.current.start()
    })

    // Both clicks use the handler from the same render, as a fast double click would.
    const stop = result.current.stop
    await act(async () => {
      await stop()
      await stop()
    })
    expect(window.electronAPI.stopRecording).toHaveBeenNthCalledWith(1, { afterTrack: true })
    expect(window.electronAPI.stopRecording).toHaveBeenNthCalledWith(2)
    expect(result.current.isRecording).toBe(false)
  })

  it('goes straight to idle when the first stop has nothing to wait for', async () => {
    window.electronAPI.stopRecording = vi.fn().mockResolvedValue('stopped')
    const { result } = renderHook(() => useRecording(vi.fn()))
    await act(async () => {
      await result.current.start()
      await result.current.stop()
    })
    expect(result.current.isRecording).toBe(false)
    expect(result.current.stopPending).toBe(false)
  })

  it('returns to idle by itself when the main process says the song is over', async () => {
    let ended: () => void = () => {}
    window.electronAPI.onRecordingEnded = vi.fn((cb: () => void) => {
      ended = cb
      return () => {}
    })
    window.electronAPI.stopRecording = vi.fn().mockResolvedValue('pending')
    const { result } = renderHook(() => useRecording(vi.fn()))
    await act(async () => {
      await result.current.start()
      await result.current.stop()
    })
    expect(result.current.stopPending).toBe(true)

    act(() => ended())
    expect(result.current.isRecording).toBe(false)
    expect(result.current.stopPending).toBe(false)
  })

  it('a failed stop-now keeps waiting so the click can be tried again, and a new recording starts clean', async () => {
    window.electronAPI.stopRecording = vi
      .fn()
      .mockResolvedValueOnce('pending')
      .mockRejectedValueOnce(new Error('busy'))
      .mockResolvedValueOnce('stopped')
    const onEntry = vi.fn()
    const { result } = renderHook(() => useRecording(onEntry))
    await act(async () => {
      await result.current.start()
    })
    await act(async () => {
      await result.current.stop()
    })
    expect(result.current.stopPending).toBe(true)
    await act(async () => {
      await result.current.stop() // the stop-now request, rejected
    })
    // Calls: wait-for-song, stop-now (no options), then the retry below also stop-now.
    expect(window.electronAPI.stopRecording).toHaveBeenNthCalledWith(1, { afterTrack: true })
    expect(window.electronAPI.stopRecording).toHaveBeenNthCalledWith(2)
    expect(onEntry).toHaveBeenCalledWith(expect.objectContaining({ status: 'error', error: 'busy' }))
    expect(result.current.isRecording).toBe(true)
    expect(result.current.stopPending).toBe(true)

    await act(async () => {
      await result.current.stop()
    })
    expect(window.electronAPI.stopRecording).toHaveBeenNthCalledWith(3)
    expect(result.current.isRecording).toBe(false)

    await act(async () => {
      await result.current.start()
    })
    expect(result.current.isRecording).toBe(true)
    expect(result.current.stopPending).toBe(false)
  })
})


describe('useRecording: recording started mid-song', () => {
  const prompt = { title: 'Long Song', artist: 'Band', positionMs: 90_000, canRestart: true }

  function capturePhase(): { push: (p: import('../types').RecorderPhase) => void } {
    let cb: (p: import('../types').RecorderPhase) => void = () => {}
    window.electronAPI.onRecorderPhase = (c) => { cb = c; return () => {} }
    return { push: (p) => cb(p) }
  }

  it('follows the phase the main process pushes, and shows it only while recording', async () => {
    const events = capturePhase()
    const { result } = renderHook(() => useRecording(vi.fn()))
    act(() => events.push({ phase: 'choosing', prompt }))
    // Not recording from this window's point of view yet: nothing to show.
    expect(result.current.phase.phase).toBe('normal')

    await act(async () => { await result.current.start() })
    expect(result.current.phase).toEqual({ phase: 'choosing', prompt })
  })

  it('drops a silence warning when the recorder it was about is gone, and keeps one that is current', async () => {
    const events = capturePhase()
    let silence = () => {}
    window.electronAPI.onSilenceWarning = (cb) => { silence = cb; return () => {} }
    const { result } = renderHook(() => useRecording(vi.fn()))
    await act(async () => { await result.current.start() })

    act(() => silence())
    expect(result.current.silenceWarning).toBe(true)
    // Phases that carry on recording do not touch it...
    act(() => events.push({ phase: 'normal' }))
    expect(result.current.silenceWarning).toBe(true)
    // ...but one that says nothing is being recorded does: the dialog would say "Recording".
    act(() => events.push({ phase: 'waiting', note: 'The recorder stopped on its own.' }))
    expect(result.current.silenceWarning).toBe(false)
  })

  it('goes back to normal when recording is stopped', async () => {
    const events = capturePhase()
    const { result } = renderHook(() => useRecording(vi.fn()))
    await act(async () => { await result.current.start() })
    act(() => events.push({ phase: 'waiting' }))
    expect(result.current.phase.phase).toBe('waiting')
    await act(async () => { await result.current.stop() })
    expect(result.current.phase.phase).toBe('normal')
    // A new recording does not inherit the old phase.
    await act(async () => { await result.current.start() })
    expect(result.current.phase.phase).toBe('normal')
  })

  it('goes back to normal when the main process ends the session by itself', async () => {
    const events = capturePhase()
    let ended = () => {}
    window.electronAPI.onRecordingEnded = (cb) => { ended = cb; return () => {} }
    const { result } = renderHook(() => useRecording(vi.fn()))
    await act(async () => { await result.current.start() })
    act(() => events.push({ phase: 'choosing', prompt }))
    act(() => ended())
    expect(result.current.isRecording).toBe(false)
    expect(result.current.phase.phase).toBe('normal')
  })

  it('sends one answer for a double click, and a rejected answer is reported and can be repeated', async () => {
    let finish: (v: 'ok') => void = () => {}
    window.electronAPI.resolveMidSong = vi.fn(() => new Promise<'ok' | 'stale'>((r) => { finish = r as (v: 'ok') => void }))
    const onEntry = vi.fn()
    const { result } = renderHook(() => useRecording(onEntry))
    let first: Promise<void> = Promise.resolve()
    await act(async () => {
      first = result.current.chooseMidSong('restart')
      await result.current.chooseMidSong('restart')
    })
    expect(window.electronAPI.resolveMidSong).toHaveBeenCalledTimes(1)
    expect(window.electronAPI.resolveMidSong).toHaveBeenCalledWith('restart')
    await act(async () => { finish('ok'); await first })

    window.electronAPI.resolveMidSong = vi.fn().mockRejectedValueOnce(new Error('ipc down')).mockResolvedValueOnce('ok')
    await act(async () => { await result.current.chooseMidSong('here') })
    expect(onEntry).toHaveBeenCalledWith(expect.objectContaining({ status: 'error', error: expect.stringContaining('ipc down') }))
    await act(async () => { await result.current.chooseMidSong('here') })
    expect(window.electronAPI.resolveMidSong).toHaveBeenCalledTimes(2)
  })
})

describe('useRecording: songs being saved at the same time', () => {
  const track = { artist: 'A', album: '', albumArtFile: '', isPlaying: true }
  const saved = (id: string, status: RecordingEntry['status'] = 'ok'): RecordingEntry =>
    ({ id, artist: 'A', title: 'Song', filePath: '', durationSec: 1, status, startedAt: 1 })

  it.each([
    ['the first', '1', '2'],
    ['the second', '2', '1']
  ])('keeps the other one when %s is finished, also for the same song twice', (_which, done, left) => {
    let saving: (t: SavingTrack) => void = () => {}
    let finished: (e: RecordingEntry) => void = () => {}
    window.electronAPI.onRecordingFinalizing = (cb) => { saving = cb; return () => {} }
    window.electronAPI.onRecordingFinished = (cb) => { finished = cb; return () => {} }
    const onEntry = vi.fn()
    const { result } = renderHook(() => useRecording(onEntry))
    const ids = () => result.current.finalizingTracks.map((t) => t.entryId)

    act(() => saving({ ...track, title: 'Song', entryId: '1' }))
    act(() => saving({ ...track, title: 'Song', entryId: '2' }))
    expect(ids()).toEqual(['1', '2'])
    // A song that was skipped without being saved leaves both alone.
    act(() => finished(saved('9', 'skipped')))
    expect(ids()).toEqual(['1', '2'])
    act(() => finished(saved(done)))
    expect(ids()).toEqual([left])
    act(() => finished(saved(left, 'error')))
    expect(ids()).toEqual([])
    expect(onEntry).toHaveBeenCalledTimes(3)
  })
})

import { StrictMode } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SongTrimModal } from './SongTrimModal'
import type { RecordingEntry } from '../types'

// jsdom implements neither the Web Audio API nor <canvas> 2D contexts. This
// component's only non-UI work is "read the file over IPC, decode it, draw a
// waveform" — stub just enough of that pipeline for it to resolve without
// asserting on pixel output (the canvas.getContext('2d') call intentionally
// returns null in jsdom, and drawWaveform() already no-ops on that).
class FakeAudioBufferSourceNode {
  buffer: unknown = null
  private listeners: Record<string, () => void> = {}
  connect(): void {}
  /** How many times a source was told to stop, so a test can tell that a preview was stopped. */
  static stops = 0
  start(): void {}
  stop(): void {
    FakeAudioBufferSourceNode.stops++
  }
  addEventListener(event: string, cb: () => void): void {
    this.listeners[event] = cb
  }
}

type FakeDecoded = { duration: number; getChannelData: (ch: number) => Float32Array }

class FakeAudioContext {
  /** Every context created since the test began, so a test can say which are still open. */
  static instances: FakeAudioContext[] = []
  /** Replaces the decode for one test: a slow one (a deferred) or a failing one. */
  static decodeImpl: (() => Promise<FakeDecoded>) | null = null
  closed = false
  currentTime = 0
  destination = {}
  constructor() {
    FakeAudioContext.instances.push(this)
  }
  decodeAudioData(): Promise<FakeDecoded> {
    if (FakeAudioContext.decodeImpl) return FakeAudioContext.decodeImpl()
    return Promise.resolve({
      duration: 120,
      getChannelData: () => new Float32Array(1000)
    })
  }
  createBufferSource(): FakeAudioBufferSourceNode {
    return new FakeAudioBufferSourceNode()
  }
  /** When true, close() rejects, as a real context does when it is already closed. */
  static closeFails = false
  close(): Promise<void> {
    this.closed = true
    return FakeAudioContext.closeFails ? Promise.reject(new Error('Cannot close a closed AudioContext')) : Promise.resolve()
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const openContexts = (): FakeAudioContext[] => FakeAudioContext.instances.filter((c) => !c.closed)

const entry: RecordingEntry = {
  id: '1',
  artist: 'Daft Punk',
  title: 'One More Time',
  filePath: 'C:\\Music\\Autotape 3000\\Daft Punk - One More Time.mp3',
  durationSec: 120,
  status: 'ok',
  startedAt: Date.now()
}

describe('SongTrimModal', () => {
  beforeEach(() => {
    FakeAudioContext.instances = []
    FakeAudioContext.decodeImpl = null
    FakeAudioContext.closeFails = false
    FakeAudioBufferSourceNode.stops = 0
    vi.stubGlobal('AudioContext', FakeAudioContext)
    window.electronAPI.readAudioFile = vi.fn(() => Promise.resolve(new Uint8Array(8)))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('loads the audio and renders trim controls without crashing', async () => {
    render(<SongTrimModal entry={entry} onClose={vi.fn()} onSaved={vi.fn()} />)

    expect(screen.getByText(/decoding audio/i)).toBeInTheDocument()

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /save trimmed file/i })).toBeEnabled()
    })
    expect(screen.getByText('Daft Punk')).toBeInTheDocument()
    expect(screen.getByText('One More Time')).toBeInTheDocument()
  })

  // ── #40: the audio context is closed on every path ────────────────────

  it('creates no audio context when the dialog is closed before the file has been read', async () => {
    const read = deferred<Uint8Array>()
    window.electronAPI.readAudioFile = vi.fn(() => read.promise)
    const { unmount } = render(<SongTrimModal entry={entry} onClose={vi.fn()} onSaved={vi.fn()} />)

    unmount() // closed at once, long before the read comes back
    await act(async () => {
      read.resolve(new Uint8Array(8))
      await read.promise
    })

    expect(FakeAudioContext.instances).toHaveLength(0)
  })

  it('closes the context when the dialog is closed while the audio is still being decoded', async () => {
    const decode = deferred<FakeDecoded>()
    FakeAudioContext.decodeImpl = () => decode.promise
    const { unmount } = render(<SongTrimModal entry={entry} onClose={vi.fn()} onSaved={vi.fn()} />)
    await waitFor(() => expect(FakeAudioContext.instances).toHaveLength(1))

    unmount()

    expect(openContexts()).toHaveLength(0)
    // The decode finishing afterwards changes nothing and throws nothing.
    await act(async () => {
      decode.resolve({ duration: 120, getChannelData: () => new Float32Array(10) })
      await decode.promise
    })
    expect(FakeAudioContext.instances).toHaveLength(1)
  })

  it('closes the context when the dialog is closed after the audio has loaded', async () => {
    const { unmount } = render(<SongTrimModal entry={entry} onClose={vi.fn()} onSaved={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole('button', { name: /save trimmed file/i })).toBeEnabled())
    expect(openContexts()).toHaveLength(1)

    unmount()

    expect(openContexts()).toHaveLength(0)
  })

  it('closes the first context when the file changes while the dialog stays open', async () => {
    const { rerender, unmount } = render(<SongTrimModal entry={entry} onClose={vi.fn()} onSaved={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole('button', { name: /save trimmed file/i })).toBeEnabled())
    const first = FakeAudioContext.instances[0]

    rerender(<SongTrimModal entry={{ ...entry, filePath: 'C:\\Music\\Other - Song.mp3' }} onClose={vi.fn()} onSaved={vi.fn()} />)
    await waitFor(() => expect(FakeAudioContext.instances).toHaveLength(2))

    expect(first.closed).toBe(true)
    expect(openContexts()).toEqual([FakeAudioContext.instances[1]])
    unmount()
    expect(openContexts()).toHaveLength(0)
  })

  it('stops the preview when the file changes, instead of showing "playing" on a closed context', async () => {
    const { rerender } = render(<SongTrimModal entry={entry} onClose={vi.fn()} onSaved={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole('button', { name: /preview trim/i })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: /preview trim/i }))
    expect(screen.getByRole('button', { name: /stop/i })).toBeInTheDocument()

    rerender(<SongTrimModal entry={{ ...entry, filePath: 'C:\\Music\\Other - Song.mp3' }} onClose={vi.fn()} onSaved={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole('button', { name: /preview trim/i })).toBeEnabled())

    expect(screen.queryByRole('button', { name: /^stop$/i })).not.toBeInTheDocument()
  })

  it('stops a playing preview when the dialog is closed', async () => {
    const { unmount } = render(<SongTrimModal entry={entry} onClose={vi.fn()} onSaved={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole('button', { name: /preview trim/i })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: /preview trim/i }))
    expect(screen.getByRole('button', { name: /stop/i })).toBeInTheDocument()
    FakeAudioBufferSourceNode.stops = 0

    unmount()

    expect(FakeAudioBufferSourceNode.stops).toBeGreaterThan(0)
  })

  it('does not fail when the context refuses to close (already closed)', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): number => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      FakeAudioContext.closeFails = true
      const { unmount } = render(<SongTrimModal entry={entry} onClose={vi.fn()} onSaved={vi.fn()} />)
      await waitFor(() => expect(screen.getByRole('button', { name: /save trimmed file/i })).toBeEnabled())

      expect(() => unmount()).not.toThrow()
      await new Promise((resolve) => setTimeout(resolve, 30)) // Node reports an unhandled rejection a tick later

      expect(FakeAudioContext.instances[0].closed).toBe(true) // it was asked to close, exactly once
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('closes the context of a decode that is still pending when the file changes, and loads the new file', async () => {
    const firstDecode = deferred<FakeDecoded>()
    let decodes = 0
    FakeAudioContext.decodeImpl = () =>
      decodes++ === 0
        ? firstDecode.promise
        : Promise.resolve({ duration: 90, getChannelData: () => new Float32Array(10) })
    const { rerender, unmount } = render(<SongTrimModal entry={entry} onClose={vi.fn()} onSaved={vi.fn()} />)
    await waitFor(() => expect(FakeAudioContext.instances).toHaveLength(1))

    rerender(<SongTrimModal entry={{ ...entry, filePath: 'C:\\Music\\Other - Song.mp3' }} onClose={vi.fn()} onSaved={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole('button', { name: /save trimmed file/i })).toBeEnabled())
    expect(FakeAudioContext.instances).toHaveLength(2)
    expect(FakeAudioContext.instances[0].closed).toBe(true)
    expect(screen.getByText(/total: 1:30/)).toBeInTheDocument() // the new file's length

    // The first decode finishing late changes nothing: no state set, no third context.
    await act(async () => {
      firstDecode.resolve({ duration: 5, getChannelData: () => new Float32Array(10) })
      await firstDecode.promise
    })
    expect(screen.getByText(/total: 1:30/)).toBeInTheDocument() // still the new file's length, not the late decode's 0:05
    expect(FakeAudioContext.instances).toHaveLength(2)
    expect(openContexts()).toEqual([FakeAudioContext.instances[1]])
    unmount()
    expect(openContexts()).toHaveLength(0)
  })

  it('shows a load error when the decode gives nothing back, instead of staying on "decoding"', async () => {
    FakeAudioContext.decodeImpl = () => Promise.resolve(undefined as unknown as FakeDecoded)
    render(<SongTrimModal entry={entry} onClose={vi.fn()} onSaved={vi.fn()} />)

    expect(await screen.findByText(/failed to load audio/i)).toBeInTheDocument()
    expect(openContexts()).toHaveLength(0)
  })

  it('closes the context when decoding fails, instead of leaving it open until the dialog closes', async () => {
    FakeAudioContext.decodeImpl = () => Promise.reject(new Error('EncodingError: unsupported data'))
    render(<SongTrimModal entry={entry} onClose={vi.fn()} onSaved={vi.fn()} />)

    expect(await screen.findByText(/unsupported data/i)).toBeInTheDocument()

    expect(FakeAudioContext.instances).toHaveLength(1)
    expect(openContexts()).toHaveLength(0)
  })

  it('leaves exactly one context open when React mounts, unmounts and remounts the dialog (StrictMode)', async () => {
    render(
      <StrictMode>
        <SongTrimModal entry={entry} onClose={vi.fn()} onSaved={vi.fn()} />
      </StrictMode>
    )
    await waitFor(() => expect(screen.getByRole('button', { name: /save trimmed file/i })).toBeEnabled())

    expect(openContexts()).toHaveLength(1)
  })

  it('shows a load error instead of crashing when the file has no path', async () => {
    render(<SongTrimModal entry={{ ...entry, filePath: '' }} onClose={vi.fn()} onSaved={vi.fn()} />)
    expect(await screen.findByText(/no file path available/i)).toBeInTheDocument()
  })

  it('shows a load error instead of crashing when decoding fails', async () => {
    window.electronAPI.readAudioFile = vi.fn(() => Promise.reject(new Error('ENOENT: file not found')))
    render(<SongTrimModal entry={entry} onClose={vi.fn()} onSaved={vi.fn()} />)
    expect(await screen.findByText(/file not found/i)).toBeInTheDocument()
  })

  it('moves initial focus into the dialog instead of leaving it on <body>', () => {
    render(<SongTrimModal entry={entry} onClose={vi.fn()} onSaved={vi.fn()} />)
    // The Close button is the first focusable element in the dialog
    // regardless of load state, since the header renders before content
    // that's gated on isLoading/loadError.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /^close$/i }))
  })

  it('calls onClose on Escape', () => {
    const onClose = vi.fn()
    render(<SongTrimModal entry={entry} onClose={onClose} onSaved={vi.fn()} />)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('traps Tab focus between the Close button and the Save button once loaded', async () => {
    render(<SongTrimModal entry={entry} onClose={vi.fn()} onSaved={vi.fn()} />)
    const closeButton = screen.getByRole('button', { name: /^close$/i })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /save trimmed file/i })).toBeEnabled()
    })
    const saveButton = screen.getByRole('button', { name: /save trimmed file/i })

    // Save is the last focusable element once loaded (it's disabled, and so
    // excluded from the trap, while loading/erroring).
    saveButton.focus()
    fireEvent.keyDown(saveButton, { key: 'Tab' })
    expect(document.activeElement).toBe(closeButton)

    fireEvent.keyDown(closeButton, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(saveButton)
  })

  it('does not recompute waveform peaks on every playhead tick, but does on zoom', async () => {
    // Counts reads of individual sample indices — the expensive part of peak
    // computation — so we can tell whether playback (which only moves the
    // playhead) triggers it, versus zooming (which changes the view window
    // and legitimately needs a recompute).
    const rawChannelData = new Float32Array(2000)
    let indexReads = 0
    const channelData = new Proxy(rawChannelData, {
      // No `receiver` argument: TypedArray's built-in accessors (e.g. the
      // `length` getter) reject being invoked with a `this` that isn't a
      // real TypedArray, which the Proxy itself isn't.
      get(target, prop) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) indexReads++
        return Reflect.get(target, prop)
      }
    })

    let ctxInstance: { currentTime: number } | undefined
    class TickingAudioContext {
      currentTime = 0
      destination = {}
      decodeAudioData(): Promise<{ duration: number; getChannelData: () => Float32Array }> {
        return Promise.resolve({ duration: 120, getChannelData: () => channelData })
      }
      createBufferSource(): FakeAudioBufferSourceNode {
        return new FakeAudioBufferSourceNode()
      }
      close(): Promise<void> {
        return Promise.resolve()
      }
      constructor() {
        ctxInstance = this
      }
    }
    vi.stubGlobal('AudioContext', TickingAudioContext)

    const rafQueue: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    const runFrame = (): void => {
      const cb = rafQueue.shift()
      cb?.(performance.now())
    }

    render(<SongTrimModal entry={entry} onClose={vi.fn()} onSaved={vi.fn()} />)
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /preview trim/i })).toBeEnabled()
      // The button is enabled a moment before the peaks are computed (an effect), so wait for both (#102).
      expect(indexReads).toBeGreaterThan(0)
    })

    const readsAfterLoad = indexReads

    fireEvent.click(screen.getByRole('button', { name: /preview trim/i }))
    for (let i = 0; i < 5; i++) {
      if (ctxInstance) ctxInstance.currentTime += 0.05
      act(() => runFrame())
    }
    expect(indexReads).toBe(readsAfterLoad)

    fireEvent.click(screen.getByRole('button', { name: /zoom in/i }))
    expect(indexReads).toBeGreaterThan(readsAfterLoad)
  })

  it('composites the moving playhead with a single blit instead of redrawing the static waveform layer', async () => {
    // Swaps jsdom's null-returning getContext (see test/setup.ts) for a
    // stand-in that records calls, so this can distinguish drawStaticLayer's
    // per-pixel fillRect loop from compositeFrame's one-call-per-tick blit.
    const originalGetContext = HTMLCanvasElement.prototype.getContext
    const fillRectSpy = vi.fn()
    const drawImageSpy = vi.fn()
    const fakeCtx = {
      fillRect: fillRectSpy,
      clearRect: vi.fn(),
      drawImage: drawImageSpy,
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      fill: vi.fn(),
      setLineDash: vi.fn(),
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 0
    }
    HTMLCanvasElement.prototype.getContext =
      (() => fakeCtx) as unknown as typeof HTMLCanvasElement.prototype.getContext

    try {
      let ctxInstance: { currentTime: number } | undefined
      class TickingAudioContext {
        currentTime = 0
        destination = {}
        decodeAudioData(): Promise<{ duration: number; getChannelData: () => Float32Array }> {
          return Promise.resolve({ duration: 120, getChannelData: () => new Float32Array(2000) })
        }
        createBufferSource(): FakeAudioBufferSourceNode {
          return new FakeAudioBufferSourceNode()
        }
        close(): Promise<void> {
          return Promise.resolve()
        }
        constructor() {
          ctxInstance = this
        }
      }
      vi.stubGlobal('AudioContext', TickingAudioContext)

      const rafQueue: FrameRequestCallback[] = []
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
        rafQueue.push(cb)
        return rafQueue.length
      })
      const runFrame = (): void => {
        const cb = rafQueue.shift()
        cb?.(performance.now())
      }

      render(<SongTrimModal entry={entry} onClose={vi.fn()} onSaved={vi.fn()} />)
      await waitFor(() => {
        expect(screen.getByRole('button', { name: /preview trim/i })).toBeEnabled()
        // The static layer draws its peak bars a moment after the button is enabled (#102).
        expect(fillRectSpy).toHaveBeenCalled()
      })

      const fillRectAfterLoad = fillRectSpy.mock.calls.length

      fireEvent.click(screen.getByRole('button', { name: /preview trim/i }))
      const drawImageBeforeTicks = drawImageSpy.mock.calls.length
      for (let i = 0; i < 5; i++) {
        if (ctxInstance) ctxInstance.currentTime += 0.05
        act(() => runFrame())
      }

      // Five playback ticks: the blit fires each time, but not one further
      // fillRect — the expensive peak-bar redraw never reruns for a moving
      // playhead.
      expect(fillRectSpy.mock.calls.length).toBe(fillRectAfterLoad)
      expect(drawImageSpy.mock.calls.length).toBeGreaterThan(drawImageBeforeTicks)
    } finally {
      HTMLCanvasElement.prototype.getContext = originalGetContext
    }
  })

  it('shows a persistent warning banner when the MP3 lossless source is unavailable', async () => {
    window.electronAPI.trimHasLosslessSource = vi.fn(() => Promise.resolve(false))
    render(<SongTrimModal entry={entry} onClose={vi.fn()} onSaved={vi.fn()} />)
    expect(await screen.findByText(/original recording no longer available/i)).toBeInTheDocument()
  })

  it('does not check or show the warning banner for a WAV entry (already lossless)', async () => {
    const checkMock = vi.fn(() => Promise.resolve(false))
    window.electronAPI.trimHasLosslessSource = checkMock
    const wavEntry = { ...entry, filePath: entry.filePath.replace(/\.mp3$/, '.wav') }
    render(<SongTrimModal entry={wavEntry} onClose={vi.fn()} onSaved={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole('button', { name: /save trimmed file/i })).toBeEnabled())
    expect(checkMock).not.toHaveBeenCalled()
    expect(screen.queryByText(/original recording no longer available/i)).not.toBeInTheDocument()
  })

  it('shows a visible error and re-enables Save when saving fails, instead of failing silently', async () => {
    window.electronAPI.trimApply = vi.fn(() => Promise.reject(new Error('disk full')))
    render(<SongTrimModal entry={entry} onClose={vi.fn()} onSaved={vi.fn()} />)

    const saveButton = await screen.findByRole('button', { name: /save trimmed file/i })
    await waitFor(() => expect(saveButton).toBeEnabled())
    fireEvent.click(saveButton)

    expect(await screen.findByText('disk full')).toBeInTheDocument()
    await waitFor(() => expect(saveButton).toBeEnabled())
  })
  it('no longer calls a recording uncut once the user has trimmed it', async () => {
    window.electronAPI.trimApply = vi.fn(() => Promise.resolve({ durationSec: 100 }))
    const onSaved = vi.fn()
    render(<SongTrimModal entry={{ ...entry, savedUncut: true, oldFileKept: true }} onClose={vi.fn()} onSaved={onSaved} />)
    const saveButton = await screen.findByRole('button', { name: /save trimmed file/i })
    await waitFor(() => expect(saveButton).toBeEnabled())
    fireEvent.click(saveButton)
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    const saved = onSaved.mock.calls[0][0]
    expect(saved).toMatchObject({ durationSec: 100, oldFileKept: true })
    expect(saved.savedUncut).toBeUndefined()
  })
  it('shows the message of the main process without the words Electron puts before it', async () => {
    window.electronAPI.trimApply = vi.fn(() => Promise.reject(new Error("Error invoking remote method 'trim:apply': Error: This song was recorded again")))
    render(<SongTrimModal entry={entry} onClose={vi.fn()} onSaved={vi.fn()} />)
    const saveButton = await screen.findByRole('button', { name: /save trimmed file/i })
    await waitFor(() => expect(saveButton).toBeEnabled())
    fireEvent.click(saveButton)
    expect(await screen.findByText('This song was recorded again')).toBeInTheDocument()
  })
  it('keeps the header Close button off while a save runs, so the result is never hidden', async () => {
    let finishSave: (r: { durationSec: number }) => void = () => {}
    window.electronAPI.trimApply = vi.fn(() => new Promise<{ durationSec: number }>((r) => { finishSave = r }))
    const onClose = vi.fn()
    render(<SongTrimModal entry={entry} onClose={onClose} onSaved={vi.fn()} />)

    const saveButton = await screen.findByRole('button', { name: /save trimmed file/i })
    await waitFor(() => expect(saveButton).toBeEnabled())
    fireEvent.click(saveButton)

    const closeButton = await screen.findByRole('button', { name: 'Close' })
    await waitFor(() => expect(closeButton).toBeDisabled())
    fireEvent.click(closeButton)
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => finishSave({ durationSec: 100 }))
  })
})

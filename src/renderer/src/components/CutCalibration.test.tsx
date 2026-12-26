import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CutClip } from '../../../shared/cutCalibration'
import { resetSettingsCache } from '../hooks/useIpc'
import { CutCalibration } from './CutCalibration'

const RATE = 8_000
let nextId = 1

/** A 4 s clip that is silent only between the two times (seconds after the change). */
function clip(ranOut: boolean, silentFrom: number, silentTo: number): CutClip {
  const samples = new Int16Array(4 * RATE).fill(12_000)
  samples.fill(0, Math.round((silentFrom + 1) * RATE), Math.round((silentTo + 1) * RATE))
  const id = nextId++
  return { id, ranOut, at: id, fromTitle: `Old ${id}`, toTitle: `New ${id}`, sampleRate: RATE, channels: 1, pcm: new Uint8Array(samples.buffer) }
}
const three = (): CutClip[] => [clip(true, 0.8, 1.6), clip(true, 0.9, 1.5), clip(true, 0.7, 1.7)]

const starts: { offset: number; duration?: number }[] = []
class FakeAudioContext {
  destination = {}
  createBuffer = (channels: number, frames: number) => {
    const data = Array.from({ length: channels }, () => new Float32Array(frames))
    return { getChannelData: (c: number) => data[c] }
  }
  createBufferSource = () => ({
    buffer: null,
    connect: () => {},
    stop: () => {},
    addEventListener: () => {},
    start: (_when: number, offset: number, duration?: number) => starts.push({ offset, duration })
  })
  close = () => Promise.resolve()
}

async function open(clips: CutClip[], isRecording = false) {
  window.electronAPI.getCutClips = vi.fn().mockResolvedValue(clips)
  const onClose = vi.fn()
  const view = render(<CutCalibration isRecording={isRecording} onClose={onClose} />)
  await act(async () => {})
  return { onClose, ...view }
}
const line = (): HTMLElement => screen.getByRole('slider', { name: 'Cut' })
const button = (name: string | RegExp): HTMLElement => screen.getByRole('button', { name })

describe('CutCalibration', () => {
  beforeEach(() => {
    resetSettingsCache()
    starts.length = 0
    vi.stubGlobal('AudioContext', FakeAudioContext)
  })

  it('shows the silence the songs share and moves the line to its middle', async () => {
    const save = vi.fn().mockResolvedValue(undefined)
    window.electronAPI.saveSettings = save
    window.electronAPI.getSettings = vi.fn().mockResolvedValue({ outputDir: 'D:\\Keep', cutAfterRanOutSec: 0.5, cutAfterByHandSec: 0.4 })
    const { onClose } = await open(three())
    expect(screen.getByRole('status')).toHaveTextContent('The line cuts into sound in 3 of 3.')
    expect(screen.getByTestId('shared-gap')).toHaveStyle({ left: '47.5%', width: '15%' }) // 0.9 to 1.5 s
    fireEvent.click(button('Use suggested'))
    expect(line()).toHaveAttribute('aria-valuenow', '1.2')
    expect(screen.getByRole('status')).toHaveTextContent('The line is in silence in all 3.')

    fireEvent.click(button('Save'))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    // Only the value that was moved changes; the rest of the settings stay as they were.
    expect(save).toHaveBeenCalledWith({ outputDir: 'D:\\Keep', cutAfterRanOutSec: 1.2, cutAfterByHandSec: 0.4 })
  })

  it('suggests nothing with too few songs, or when they have no silence in common', async () => {
    const first = await open(three().slice(0, 2))
    expect(button('Use suggested')).toBeDisabled()
    expect(screen.getByText('A suggestion needs 3 song changes.')).toBeInTheDocument()
    first.unmount()
    await open([clip(true, 0.2, 0.5), clip(true, 0.6, 1), clip(true, 1.2, 1.5)])
    expect(button('Use suggested')).toBeDisabled()
    expect(screen.queryByTestId('shared-gap')).toBeNull()
    expect(screen.getByText(/no silence in common/)).toBeInTheDocument()
  })

  it('leaves recordings without any sound out of the suggestion', async () => {
    const mute = (): CutClip => clip(true, -1, 3)
    const first = await open([mute(), mute(), mute()])
    expect(button('Use suggested')).toBeDisabled()
    expect(screen.getByText('A suggestion needs 3 song changes with sound in them.')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('There is no sound in these recordings.')
    first.unmount()
    await open([...three(), mute()])
    fireEvent.click(button('Use suggested'))
    expect(line()).toHaveAttribute('aria-valuenow', '1.2')
    expect(screen.getByRole('status')).toHaveTextContent('The line is in silence in all 3.')
  })

  it('moves with the keyboard and stops at the limits', async () => {
    await open(three())
    fireEvent.keyDown(line(), { key: 'ArrowRight' })
    expect(line()).toHaveAttribute('aria-valuenow', '1.21')
    fireEvent.keyDown(line(), { key: 'ArrowLeft', shiftKey: true })
    expect(line()).toHaveAttribute('aria-valuenow', '1.11')
    fireEvent.keyDown(line(), { key: 'End' })
    fireEvent.keyDown(line(), { key: 'ArrowRight' })
    expect(line()).toHaveAttribute('aria-valuenow', '2.5')
    fireEvent.keyDown(line(), { key: 'Home' })
    expect(line()).toHaveAttribute('aria-valuenow', '0')
    fireEvent.click(button('Reset'))
    expect(line()).toHaveAttribute('aria-valuenow', '1.3')
  })

  it('follows the pointer across the waveforms, and only while it is held down', async () => {
    await open(three())
    const track = screen.getByTestId('cut-track')
    track.getBoundingClientRect = () => ({ left: 100, width: 400 }) as DOMRect
    let held = false
    track.setPointerCapture = () => { held = true }
    track.hasPointerCapture = () => held
    fireEvent.pointerMove(track, { clientX: 300 })
    expect(line()).toHaveAttribute('aria-valuenow', '1.2')
    fireEvent.pointerDown(track, { clientX: 300, button: 0 })
    expect(line()).toHaveAttribute('aria-valuenow', '1')
    fireEvent.pointerMove(track, { clientX: 340 })
    expect(line()).toHaveAttribute('aria-valuenow', '1.4')
    fireEvent.pointerMove(track, { clientX: 5_000 })
    expect(line()).toHaveAttribute('aria-valuenow', '2.5')
  })

  it('keeps the two kinds of change apart, and saves both when both were moved', async () => {
    const save = vi.fn().mockResolvedValue(undefined)
    window.electronAPI.saveSettings = save
    await open([...three(), clip(false, 0.1, 0.4)])
    fireEvent.keyDown(line(), { key: 'ArrowRight' })
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Changed by hand' }), { button: 0 })
    expect(line()).toHaveAttribute('aria-valuenow', '0.25')
    expect(screen.getByRole('status')).toHaveTextContent('The line is in silence.')
    fireEvent.keyDown(line(), { key: 'ArrowRight' })
    fireEvent.click(button('Save'))
    await waitFor(() => expect(save).toHaveBeenCalled())
    expect(save.mock.calls[0][0]).toMatchObject({ cutAfterRanOutSec: 1.21, cutAfterByHandSec: 0.26 })
  })

  it('plays the old song up to the line and the new one from it', async () => {
    const clips = three()
    await open(clips)
    fireEvent.click(button(`Play the end of ${clips[0].fromTitle}`))
    expect(starts).toEqual([{ offset: 0, duration: 2.2 }])
    fireEvent.click(button(`Play the start of ${clips[0].toTitle}`))
    expect(starts[1]).toEqual({ offset: 2.2, duration: undefined })
  })

  it('does not play while recording, so a preview cannot end up in a song', async () => {
    await open(three(), true)
    for (const b of screen.getAllByRole('button', { name: /^Play the/ })) expect(b).toBeDisabled()
    expect(screen.getByText(/Stop recording to listen/)).toBeInTheDocument()
  })

  it('says what to do when there is nothing to show, and fills in when a change is recorded', async () => {
    let changed = (): void => {}
    window.electronAPI.onCutClipsChanged = (cb) => {
      changed = cb
      return () => {}
    }
    await open([])
    expect(screen.getByText(/let them play to the end/)).toBeInTheDocument()
    window.electronAPI.getCutClips = vi.fn().mockResolvedValue([clip(true, 0.9, 1.5)])
    await act(async () => changed())
    expect(line()).toBeInTheDocument()
  })

  it('stays open and says so when saving fails', async () => {
    window.electronAPI.saveSettings = vi.fn().mockRejectedValue(new Error('disk full'))
    const { onClose } = await open(three())
    expect(button('Save')).toBeDisabled()
    fireEvent.keyDown(line(), { key: 'ArrowRight' })
    fireEvent.click(button('Save'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t save the cut')
    expect(onClose).not.toHaveBeenCalled()
    expect(line()).toHaveAttribute('aria-valuenow', '1.21')
  })
})

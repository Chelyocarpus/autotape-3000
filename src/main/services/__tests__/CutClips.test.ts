import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CLIPS_PER_KIND } from '../../../shared/cutCalibration'
import { CutClips, parseWavHeader, type SongSwitch } from '../CutClips'

const RATE = 8_000

/** A header as ffmpeg writes it while recording: with a LIST chunk and an unfinished data size. */
function header(o: { tag?: number; channels?: number; bits?: number; rate?: number } = {}): Buffer {
  const { tag = 1, channels = 1, bits = 16, rate = RATE } = o
  const fmt = Buffer.alloc(24)
  fmt.write('fmt ', 0, 'latin1')
  fmt.writeUInt32LE(16, 4)
  fmt.writeUInt16LE(tag, 8)
  fmt.writeUInt16LE(channels, 10)
  fmt.writeUInt32LE(rate, 12)
  fmt.writeUInt16LE(bits, 22)
  const list = Buffer.concat([Buffer.from('LIST\x04\0\0\0INFO', 'latin1')])
  return Buffer.concat([Buffer.from('RIFF\xff\xff\xff\xffWAVE', 'latin1'), fmt, list, Buffer.from('data\xff\xff\xff\xff', 'latin1')])
}

/** Samples whose value is the time in 10 ms steps, so a clip shows where it was taken from. */
function samples(sec: number): Buffer {
  const pcm = Buffer.alloc(sec * RATE * 2)
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.floor(i / (RATE / 100)), i * 2)
  return pcm
}

describe('parseWavHeader', () => {
  it('finds the samples behind other chunks', () => {
    expect(parseWavHeader(header())).toEqual({ sampleRate: RATE, channels: 1, dataAt: 56 })
  })

  it.each([
    ['an empty file', Buffer.alloc(0)],
    ['something else', Buffer.from('not a wav file at all, but long enough')],
    ['a header cut short', header().subarray(0, 40)],
    ['24-bit sound', header({ bits: 24 })],
    ['compressed sound', header({ tag: 85 })],
    ['no channels', header({ channels: 0 })],
    ['an absurd rate', header({ rate: 4_000_000 })]
  ])('refuses %s', (_name, bytes) => {
    expect(parseWavHeader(bytes)).toBeNull()
  })
})

describe('CutClips', () => {
  let dir: string
  let clips: CutClips
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cutclips-'))
    clips = new CutClips()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  })

  /** A recording of `sec` seconds with a song change `switchSec` into its sound. */
  function change(sec: number, switchSec: number, over: Partial<SongSwitch> = {}): SongSwitch {
    const wavPath = join(dir, `${Math.random()}.wav`)
    writeFileSync(wavPath, Buffer.concat([header(), samples(sec)]))
    // The sound begins 50 ms before the file is created (see cutTiming.ts), 340 ms after the launch.
    const launchedAt = statSync(wavPath).birthtimeMs - 390
    const switchedAt = launchedAt + 340 + switchSec * 1000
    vi.setSystemTime(switchedAt + 200)
    return { wavPath, launchedAt, switchedAt, ranOut: true, fromTitle: 'A', currentTitle: () => 'B', ...over }
  }
  /** Real file reads happen between the faked waits, so time moves on until the work is done. */
  async function settle(work: Promise<unknown>): Promise<void> {
    let done = false
    void work.finally(() => (done = true))
    const giveUpAt = performance.now() + 4_000 // real time: only the waits are faked
    while (!done && performance.now() < giveUpAt) {
      await vi.advanceTimersByTimeAsync(100)
      await new Promise((r) => setImmediate(r))
    }
    expect(done).toBe(true)
  }
  async function run(c: SongSwitch): Promise<void> {
    await settle(clips.capture(c))
  }

  it('keeps the sound from 1 s before to 3 s after the change', async () => {
    const changed = vi.fn()
    clips.on('changed', changed)
    await run(change(20, 10))
    expect(clips.list).toHaveLength(1)
    const { pcm, ...rest } = clips.list[0]
    expect(rest).toMatchObject({ ranOut: true, fromTitle: 'A', toTitle: 'B', sampleRate: RATE, channels: 1 })
    expect(pcm.byteLength).toBe(4 * RATE * 2)
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
    expect(Math.abs(view.getInt16(0, true) - 900)).toBeLessThanOrEqual(1) // 9.00 s into the sound
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('waits for the sound to be recorded before it reads', async () => {
    const c = change(20, 10)
    const done = clips.capture(c)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(clips.list).toHaveLength(0)
    await run(change(20, 10))
    await done
    expect(clips.list).toHaveLength(2)
  })

  it.each([
    ['the file never gets far enough', () => change(11, 10)],
    ['the recorder began too late to have the old song', () => change(20, 0.5)],
    ['the song was changed or stopped again', () => change(20, 10, { currentTitle: () => null })],
    ['the song was changed during the read', () => change(20, 10, { currentTitle: vi.fn().mockReturnValueOnce('B').mockReturnValue(null) })],
    ['the file is gone', () => ({ ...change(20, 10), wavPath: join(dir, 'missing.wav') })]
  ])('keeps nothing when %s, and does not throw', async (_name, make) => {
    await run(make())
    expect(clips.list).toHaveLength(0)
  })

  it('reads again when the sound was not all there the first time', async () => {
    const c = change(12, 10) // 1 s short
    let asked = 0
    const currentTitle = (): string => {
      if (++asked === 2) appendFileSync(c.wavPath, samples(2)) // after the first read
      return 'B'
    }
    await run({ ...c, currentTitle })
    expect(clips.list).toHaveLength(1)
    expect(clips.list[0].pcm.byteLength).toBe(4 * RATE * 2)
  })

  it('says so when a recording is no file it can read', async () => {
    const c = change(20, 10)
    writeFileSync(c.wavPath, Buffer.alloc(200_000))
    await run(c)
    expect(clips.list).toHaveLength(0)
    expect(console.warn).toHaveBeenCalledTimes(1)
  })

  it('takes a recorder that began too late as normal, not as a file it could not read', async () => {
    await run(change(20, 0.5))
    expect(console.warn).not.toHaveBeenCalled()
    await run({ ...change(20, 10), wavPath: join(dir, 'missing.wav') })
    expect(console.warn).toHaveBeenCalled()
  })

  it('keeps the newest few of each kind, and one kind never pushes out the other', async () => {
    await run(change(20, 10, { ranOut: false, fromTitle: 'hand' }))
    for (let i = 0; i < CLIPS_PER_KIND + 2; i++) await run(change(20, 10, { fromTitle: `out ${i}` }))
    expect(clips.list.filter((c) => c.ranOut).map((c) => c.fromTitle)).toEqual(['out 2', 'out 3', 'out 4', 'out 5', 'out 6'])
    expect(clips.list.filter((c) => !c.ranOut)).toHaveLength(1)
  })

  it('does not pile up waiting changes when somebody skips through a list', async () => {
    const all = Array.from({ length: 10 }, () => clips.capture(change(20, 10, { ranOut: Math.random() < 0.5 })))
    await settle(Promise.all(all))
    expect(clips.list).toHaveLength(4)
  })
})

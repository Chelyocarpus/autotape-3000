import { describe, expect, it, vi } from 'vitest'
import { SongFiles } from '../SongFiles'

const SONG = 'C:\\Music\\A - B.mp3'
const OTHER = 'C:\\Music\\C - D.mp3'

/** A write that runs until end() or fail() is called. */
function gate(): { write: () => Promise<void>; started: () => boolean; end: () => void; fail: () => void } {
  let end = (): void => {}
  let fail = (): void => {}
  const done = new Promise<void>((resolve, reject) => { end = resolve; fail = () => reject(new Error('disk full')) })
  const write = vi.fn(() => done)
  return { write, started: () => write.mock.calls.length > 0, end: () => end(), fail: () => fail() }
}
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('SongFiles', () => {
  it('runs saves of one song one after the other, in the order they came', async () => {
    const files = new SongFiles()
    const [a, b, c] = [gate(), gate(), gate()]
    const all = [files.save(SONG, a.write), files.save('c:/music/x/../a - b.MP3', b.write), files.save(SONG, c.write)]
    await settle()
    expect([a, b, c].map((g) => g.started())).toEqual([true, false, false])
    a.end()
    await settle()
    expect([a, b, c].map((g) => g.started())).toEqual([true, true, false])
    // The name stays taken as long as anything still wants to write to it.
    expect(files.has(SONG)).toBe(true)
    b.end()
    await settle()
    expect(c.started()).toBe(true)
    c.end()
    await Promise.all(all)
    expect(files.has(SONG)).toBe(false)
  })

  it('goes on after a save that failed, and tells only its own caller', async () => {
    const files = new SongFiles()
    const [a, b] = [gate(), gate()]
    const first = files.save(SONG, a.write)
    const second = files.save(SONG, b.write)
    a.fail()
    await expect(first).rejects.toThrow('disk full')
    await settle()
    expect(b.started()).toBe(true)
    b.end()
    await expect(second).resolves.toBeUndefined()
    expect(files.has(SONG)).toBe(false)
  })

  it('does not hold up another song', async () => {
    const files = new SongFiles()
    const [a, b] = [gate(), gate()]
    const first = files.save(SONG, a.write)
    b.end()
    await files.save(OTHER, b.write)
    expect(files.has(SONG)).toBe(true)
    a.end()
    await first
  })

  it('has taken the name before the write begins', async () => {
    const files = new SongFiles()
    await files.save(SONG, async () => { expect(files.has(SONG)).toBe(true) })
  })

  it('refuses a trim while the song is saved or trimmed, and allows it again afterwards', async () => {
    const files = new SongFiles()
    const [save, trim, late] = [gate(), gate(), vi.fn()]
    files.shown(SONG)
    const saving = files.save(SONG, save.write)
    await expect(files.trim(SONG, late)).rejects.toThrow('being saved again')
    save.end()
    await saving

    const trimming = files.trim(SONG, trim.write)
    expect(files.isTrimming).toBe(true)
    await expect(files.trim(SONG, late)).rejects.toThrow('already in progress')
    trim.fail()
    await expect(trimming).rejects.toThrow('disk full')
    expect(files.isTrimming).toBe(false)
    expect(late).not.toHaveBeenCalled()

    // A trim that failed left the file as it was, so it can be tried again as it is on screen.
    await files.trim(SONG, async () => {})
  })

  it('refuses a trim of a file that holds other audio than the window shows', async () => {
    const files = new SongFiles()
    const trim = vi.fn(async () => {})
    await expect(files.trim(SONG, trim)).rejects.toThrow('recorded again')
    files.shown(SONG)
    files.replaced(OTHER)
    files.replaced('c:\\MUSIC\\a - b.mp3')
    await expect(files.trim(SONG, trim)).rejects.toThrow('recorded again')
    expect(trim).not.toHaveBeenCalled()

    files.shown(SONG)
    await files.trim(SONG, trim)
    // The window has to read the trimmed file before the next one.
    await expect(files.trim(SONG, trim)).rejects.toThrow('recorded again')
    expect(trim).toHaveBeenCalledTimes(1)
  })
})

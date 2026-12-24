import { win32 } from 'path'

/**
 * Who may write which song file, so that two writes never touch the same one at once: a save waits for the
 * write before it, a trim is refused. One instance is shared by the splitter and the trim handlers.
 *
 * Robustness / pitfalls guarded against (#72):
 * - Two saves of one song at once ("Replace the old file"): they would share the temp file next to the song.
 *   The second starts when the first has ended, however that ended, so the last one played stays.
 * - An older recording put over a newer one by a trim: no save runs during a trim. One that ends meanwhile
 *   waits and replaces the trimmed file.
 * - A trim of another recording than the one on screen: the trim window reads the file once (shown()). When
 *   the file is replaced after that, the range picked there no longer fits and the trim is refused.
 * - A name given away while it is waited for: has() is true from the call of save() until the last write to
 *   that file has ended, so a numbered copy never picks it.
 * - Waiting for ever: every write is an ffmpeg run with a time limit, and a write that throws frees the file.
 * - One file under two spellings: paths are compared resolved and in lower case, as Windows does.
 */
export class SongFiles {
  /** By file: settles when the newest write asked for has ended. */
  private readonly _writes = new Map<string, Promise<void>>()
  private readonly _trims = new Set<string>()
  /** The file the trim window read last, and whether it still holds what was read. There is one window. */
  private _shown: { key: string; current: boolean } | null = null

  /** True while a write to this file runs or waits. */
  has(path: string): boolean {
    return this._writes.has(keyFor(path))
  }

  /** True while any trim runs. */
  get isTrimming(): boolean {
    return this._trims.size > 0
  }

  /** Runs `write` once every earlier write to `path` has ended. */
  async save<T>(path: string, write: () => Promise<T>): Promise<T> {
    const key = keyFor(path)
    const before = this._writes.get(key)
    let end = (): void => {}
    const mine = new Promise<void>((resolve) => { end = resolve })
    this._writes.set(key, mine)
    try {
      if (before) await before
      return await write()
    } finally {
      if (this._writes.get(key) === mine) this._writes.delete(key)
      end()
    }
  }

  /** Runs `trim`, which replaces `path`, or throws a message for the trim window when it must not run. */
  async trim<T>(path: string, trim: () => Promise<T>): Promise<T> {
    const key = keyFor(path)
    if (this._trims.has(key)) throw new Error('A trim of this file is already in progress')
    if (this._writes.has(key)) throw new Error('This song is being saved again right now. Try again in a moment.')
    if (this._shown?.key !== key || !this._shown.current) {
      throw new Error('This song was recorded again, so nothing was trimmed. Close this window and open it again to trim the new recording.')
    }
    this._trims.add(key)
    try {
      return await this.save(path, async () => {
        const result = await trim()
        this.replaced(path)
        return result
      })
    } finally {
      this._trims.delete(key)
    }
  }

  /** The trim window is about to read this file. Call it before reading: a change during the read then counts. */
  shown(path: string): void {
    this._shown = { key: keyFor(path), current: true }
  }

  /** `path` now holds other audio than before. */
  replaced(path: string): void {
    if (this._shown?.key === keyFor(path)) this._shown.current = false
  }
}

function keyFor(path: string): string {
  return win32.resolve(path).toLowerCase()
}

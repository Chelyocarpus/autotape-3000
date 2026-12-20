import { spawn } from 'child_process'
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import ffmpegStatic from 'ffmpeg-static'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { removeTempWav, type TempRemovalOptions } from '../TempFileRemoval'

const UUID = '3f2b8c1e-9a4d-4e57-8b21-0c6d5f7a1e90'
const ownName = (id = UUID): string => `autotape_${id}.wav`

function busy(code = 'EBUSY'): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code })
}

describe('removeTempWav', () => {
  describe('with the file system faked', () => {
    const instantWait = (_ms?: number): Promise<void> => Promise.resolve()
    // The fake folder every path below sits in, as if it were the temp folder.
    const remove = (path: string, options: TempRemovalOptions = {}) => removeTempWav(path, { tempDir: 'C:\\Temp', ...options })

    it('deletes our own temp file', async () => {
      const unlinkFile = vi.fn().mockResolvedValue(undefined)
      await expect(remove(`C:\\Temp\\${ownName()}`, { unlinkFile, wait: instantWait })).resolves.toBe('removed')
      expect(unlinkFile).toHaveBeenCalledWith(`C:\\Temp\\${ownName()}`)
    })

    it('treats a file that is already gone as done', async () => {
      const unlinkFile = vi.fn().mockRejectedValue(busy('ENOENT'))
      await expect(remove(`C:\\Temp\\${ownName()}`, { unlinkFile, wait: instantWait })).resolves.toBe('gone')
      expect(unlinkFile).toHaveBeenCalledTimes(1)
    })

    it.each(['EBUSY', 'EPERM', 'EACCES'])('tries again while Windows holds the file (%s), then deletes it', async (code) => {
      const unlinkFile = vi
        .fn()
        .mockRejectedValueOnce(busy(code))
        .mockRejectedValueOnce(busy(code))
        .mockResolvedValue(undefined)
      const wait = vi.fn(instantWait)
      await expect(remove(`C:\\Temp\\${ownName()}`, { unlinkFile, wait, delayMs: 50 })).resolves.toBe('removed')
      expect(unlinkFile).toHaveBeenCalledTimes(3)
      expect(wait).toHaveBeenCalledTimes(2)
      expect(wait).toHaveBeenCalledWith(50)
    })

    it('gives up after the attempts it was given and says the file was left', async () => {
      const unlinkFile = vi.fn().mockRejectedValue(busy())
      const wait = vi.fn(instantWait)
      await expect(remove(`C:\\Temp\\${ownName()}`, { unlinkFile, wait, attempts: 3 })).resolves.toBe('left')
      expect(unlinkFile).toHaveBeenCalledTimes(3)
      // No wait after the last try: nothing more is coming.
      expect(wait).toHaveBeenCalledTimes(2)
    })

    it('does not try again after an error that waiting will not fix', async () => {
      const unlinkFile = vi.fn().mockRejectedValue(busy('EIO'))
      const wait = vi.fn(instantWait)
      await expect(remove(`C:\\Temp\\${ownName()}`, { unlinkFile, wait })).resolves.toBe('left')
      expect(unlinkFile).toHaveBeenCalledTimes(1)
      expect(wait).not.toHaveBeenCalled()
    })

    it('does not throw for an error without a code', async () => {
      const unlinkFile = vi.fn().mockRejectedValue(new Error('weird'))
      await expect(remove(`C:\\Temp\\${ownName()}`, { unlinkFile, wait: instantWait })).resolves.toBe('left')
    })

    it('clamps absurd attempts and delays to its ceilings', async () => {
      const unlinkFile = vi.fn().mockRejectedValue(busy())
      const wait = vi.fn(instantWait)
      await remove(`C:\\Temp\\${ownName()}`, { unlinkFile, wait, attempts: 1_000_000, delayMs: 10 ** 9 })
      expect(unlinkFile).toHaveBeenCalledTimes(10)
      expect(wait.mock.calls.every(([ms]) => ms === 1_000)).toBe(true)

      unlinkFile.mockClear()
      await remove(`C:\\Temp\\${ownName()}`, { unlinkFile, wait, attempts: -5 })
      expect(unlinkFile).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['a user file in the temp folder', 'C:\\Temp\\Artist - Song.wav'],
      ['our file name in another folder', `C:\\Users\\Someone\\Documents\\${ownName()}`],
      ['our file name in a subfolder of the temp folder', `C:\\Temp\\sub\\${ownName()}`],
      ['a name that only ends like ours', 'C:\\Temp\\my_autotape_' + UUID + '.wav'],
      ['another extension', `C:\\Temp\\autotape_${UUID}.mp3`],
      ['an id that is not a uuid', 'C:\\Temp\\autotape_1.wav'],
      ['an empty path', '']
    ])('refuses %s without touching anything', async (_label, path) => {
      const unlinkFile = vi.fn().mockResolvedValue(undefined)
      await expect(remove(path, { unlinkFile, wait: instantWait })).resolves.toBe('refused')
      expect(unlinkFile).not.toHaveBeenCalled()
    })

    it('refuses a path that is not a string', async () => {
      const unlinkFile = vi.fn().mockResolvedValue(undefined)
      await expect(remove(undefined as unknown as string, { unlinkFile })).resolves.toBe('refused')
      expect(unlinkFile).not.toHaveBeenCalled()
    })
  })

  describe('with real files', () => {
    let dir: string
    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), 'autotape-removal-test-'))
    })
    afterAll(() => {
      rmSync(dir, { recursive: true, force: true })
    })

    it('deletes a real file, and calling it again says it is gone', async () => {
      const path = join(dir, ownName('11111111-2222-4333-8444-555555555555'))
      writeFileSync(path, 'x')
      await expect(removeTempWav(path, { tempDir: dir })).resolves.toBe('removed')
      expect(existsSync(path)).toBe(false)
      await expect(removeTempWav(path, { tempDir: dir })).resolves.toBe('gone')
    })

    it('deletes a file in the real temp folder with the default settings', async () => {
      const path = join(tmpdir(), ownName('99999999-8888-4777-8666-555555555555'))
      writeFileSync(path, 'x')
      try {
        await expect(removeTempWav(path)).resolves.toBe('removed')
        expect(existsSync(path)).toBe(false)
      } finally {
        rmSync(path, { force: true })
      }
    })

    it('leaves our file name alone when it is outside the temp folder', async () => {
      const path = join(dir, ownName('12345678-1234-4234-8234-123456789012'))
      writeFileSync(path, 'x')
      await expect(removeTempWav(path)).resolves.toBe('refused') // default folder: the system temp folder
      expect(existsSync(path)).toBe(true)
    })

    it('leaves a file that is not ours on disk', async () => {
      const path = join(dir, 'Artist - Song.wav')
      writeFileSync(path, 'x')
      await expect(removeTempWav(path, { tempDir: dir })).resolves.toBe('refused')
      expect(existsSync(path)).toBe(true)
    })

    // The case this exists for: a running ffmpeg holds its output open and Windows refuses to delete it
    // until the process is gone. Only meaningful on Windows, and needs the bundled ffmpeg.
    const ffmpeg = typeof ffmpegStatic === 'string' ? ffmpegStatic : null
    const canRun = process.platform === 'win32' && ffmpeg !== null && existsSync(ffmpeg)

    it.skipIf(!canRun)('waits out a real ffmpeg that still holds the file, then deletes it', async () => {
      const path = join(dir, ownName('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'))
      const child = spawn(
        ffmpeg as string,
        ['-y', '-re', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '30', path],
        { windowsHide: true }
      )
      child.stderr?.on('data', () => {})
      const closed = new Promise<void>((resolve) => child.on('close', () => resolve()))
      try {
        // Wait until ffmpeg has really started writing.
        const deadline = Date.now() + 10_000
        while (Date.now() < deadline && !(existsSync(path) && statSync(path).size > 0)) {
          await new Promise((r) => setTimeout(r, 20))
        }
        expect(existsSync(path)).toBe(true)

        // While ffmpeg runs the delete is refused (checked with a single try), ...
        await expect(removeTempWav(path, { attempts: 1, tempDir: dir })).resolves.toBe('left')
        expect(existsSync(path)).toBe(true)

        // ...and once the process is killed, the retrying delete gets through.
        // Up to 2 s to get through: the delete succeeds as soon as the killed process lets go of the
        // file (about 20 ms), but a loaded machine can take longer than a tight window allows.
        const result = removeTempWav(path, { attempts: 10, delayMs: 200, tempDir: dir })
        child.kill('SIGKILL')
        await expect(result).resolves.toBe('removed')
        await closed
        expect(existsSync(path)).toBe(false)
      } finally {
        child.kill('SIGKILL')
      }
    })
  })
})

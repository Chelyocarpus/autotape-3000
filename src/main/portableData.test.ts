import { describe, expect, it, vi } from 'vitest'
import { join } from 'path'
import { PORTABLE_DATA_DIR_NAME, resolvePortableDataDir, type PortableDataFs } from './portableData'

const EXE_DIR = 'E:\\Tools\\Autotape'
const DATA_DIR = join(EXE_DIR, PORTABLE_DATA_DIR_NAME)

function makeFs(overrides: Partial<PortableDataFs> = {}): PortableDataFs & {
  [K in keyof PortableDataFs]: ReturnType<typeof vi.fn>
} {
  return {
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn(),
    unlinkSync: vi.fn(),
    ...overrides
  } as never
}

describe('resolvePortableDataDir', () => {
  it('is not portable when the launcher variable is missing or blank', () => {
    const fs = makeFs()
    expect(resolvePortableDataDir({}, fs, 1)).toEqual({ kind: 'not-portable' })
    expect(resolvePortableDataDir({ PORTABLE_EXECUTABLE_DIR: '   ' }, fs, 1)).toEqual({ kind: 'not-portable' })
    expect(fs.mkdirSync).not.toHaveBeenCalled()
    expect(fs.writeFileSync).not.toHaveBeenCalled()
  })

  it('uses a data folder next to the exe when it is writable, and removes its probe file', () => {
    const fs = makeFs()
    const result = resolvePortableDataDir({ PORTABLE_EXECUTABLE_DIR: EXE_DIR }, fs, 4242)
    expect(result).toEqual({ kind: 'portable', dir: DATA_DIR })
    expect(fs.mkdirSync).toHaveBeenCalledWith(DATA_DIR, { recursive: true })
    const probe = join(DATA_DIR, '.write-test-4242')
    expect(fs.writeFileSync).toHaveBeenCalledWith(probe, 'ok')
    expect(fs.unlinkSync).toHaveBeenCalledWith(probe)
  })

  it('accepts a UNC share', () => {
    const result = resolvePortableDataDir({ PORTABLE_EXECUTABLE_DIR: '\\\\nas\\apps\\autotape' }, makeFs(), 1)
    expect(result).toEqual({ kind: 'portable', dir: join('\\\\nas\\apps\\autotape', PORTABLE_DATA_DIR_NAME) })
  })

  it.each([['relative\\folder'], ['C:'], ['.'], ['C:\\ok\u0000bad']])(
    'falls back, without touching the disk, for the unusable value %j',
    (value) => {
      const fs = makeFs()
      const result = resolvePortableDataDir({ PORTABLE_EXECUTABLE_DIR: value }, fs, 1)
      expect(result).toMatchObject({ kind: 'fallback', reason: expect.stringContaining('absolute') })
      expect(fs.mkdirSync).not.toHaveBeenCalled()
      expect(fs.writeFileSync).not.toHaveBeenCalled()
    }
  )

  it('falls back, naming the folder and the error, when the folder cannot be created', () => {
    const fs = makeFs({
      mkdirSync: vi.fn(() => {
        throw new Error('EROFS: read-only file system')
      })
    })
    const result = resolvePortableDataDir({ PORTABLE_EXECUTABLE_DIR: EXE_DIR }, fs, 1)
    expect(result).toEqual({
      kind: 'fallback',
      reason: `cannot write to ${DATA_DIR}: EROFS: read-only file system`
    })
    expect(fs.writeFileSync).not.toHaveBeenCalled()
  })

  it('falls back when the folder exists but a file cannot be written (permissions)', () => {
    const fs = makeFs({
      writeFileSync: vi.fn(() => {
        throw new Error('EPERM: operation not permitted')
      })
    })
    const result = resolvePortableDataDir({ PORTABLE_EXECUTABLE_DIR: EXE_DIR }, fs, 1)
    expect(result).toMatchObject({ kind: 'fallback', reason: expect.stringContaining('EPERM') })
  })

  it('still tries to remove the probe when the write fails halfway', () => {
    const fs = makeFs({
      writeFileSync: vi.fn(() => {
        throw new Error('ENOSPC: no space left on device')
      })
    })
    resolvePortableDataDir({ PORTABLE_EXECUTABLE_DIR: EXE_DIR }, fs, 7)
    expect(fs.unlinkSync).toHaveBeenCalledWith(join(DATA_DIR, '.write-test-7'))
  })

  it('stays portable when only removing the probe fails, because the write already worked', () => {
    const fs = makeFs({
      unlinkSync: vi.fn(() => {
        throw new Error('EBUSY: resource busy')
      })
    })
    expect(resolvePortableDataDir({ PORTABLE_EXECUTABLE_DIR: EXE_DIR }, fs, 1)).toEqual({
      kind: 'portable',
      dir: DATA_DIR
    })
  })

  it('reports a non-Error throw as text instead of crashing', () => {
    const fs = makeFs({
      mkdirSync: vi.fn(() => {
        throw 'boom' // eslint-disable-line no-throw-literal
      })
    })
    expect(resolvePortableDataDir({ PORTABLE_EXECUTABLE_DIR: EXE_DIR }, fs, 1)).toMatchObject({
      kind: 'fallback',
      reason: expect.stringContaining('boom')
    })
  })

  it('uses a different probe name per process, so two instances do not delete each other\'s', () => {
    const a = makeFs()
    const b = makeFs()
    resolvePortableDataDir({ PORTABLE_EXECUTABLE_DIR: EXE_DIR }, a, 100)
    resolvePortableDataDir({ PORTABLE_EXECUTABLE_DIR: EXE_DIR }, b, 200)
    expect(a.writeFileSync.mock.calls[0][0]).not.toBe(b.writeFileSync.mock.calls[0][0])
  })
})

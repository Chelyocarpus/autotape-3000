import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  describeError,
  flushLog,
  formatFileRecord,
  initLogFile,
  log,
  logDebug,
  logError,
  logFilePath,
  logWarn,
  sanitizeForLog,
  setLogLevel
} from '../log'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'autotape-log-test-'))
  setLogLevel('info')
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  flushLog()
  // Point the sink somewhere harmless so later tests don't write into a deleted folder.
  initLogFile(join(dir, 'closed'))
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

const readLog = (): string => readFileSync(join(dir, 'autotape.log'), 'utf8')

describe('sanitizeForLog', () => {
  it('turns line breaks and control characters into visible escapes', () => {
    expect(sanitizeForLog('a\nb\r\nc\u0007')).toBe('a\\nb\\r\\nc\\x07')
  })

  it('cuts long text and says how much was cut', () => {
    const out = sanitizeForLog('x'.repeat(50), 10)
    expect(out).toBe(`${'x'.repeat(10)}… (+40 chars)`)
  })
})

describe('describeError', () => {
  it('keeps type, code, message and stack frames', () => {
    const err = Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    const lines = describeError(err)
    expect(lines[0]).toBe('Error [ENOSPC]: disk full')
    expect(lines.slice(1).every((l) => l.trimStart().startsWith('at '))).toBe(true)
    expect(lines.length).toBeGreaterThan(1)
  })

  it('follows the cause chain', () => {
    const err = new Error('save failed', { cause: new TypeError('bad path') })
    const text = describeError(err).join('\n')
    expect(text).toContain('Error: save failed')
    expect(text).toContain('caused by: TypeError: bad path')
  })

  it('stops on a cause that points back at its parent', () => {
    const a = new Error('a')
    const b = new Error('b', { cause: a })
    ;(a as { cause?: unknown }).cause = b
    expect(describeError(a).filter((l) => l.startsWith('caused by')).length).toBe(1)
  })

  it('describes values that are not errors', () => {
    expect(describeError('plain text')).toEqual(['plain text'])
    expect(describeError({ code: 5 })).toEqual(['{"code":5}'])
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(describeError(circular)).toEqual(['[object Object]'])
  })
})

describe('formatFileRecord', () => {
  const when = new Date('2026-12-16T10:11:12.123Z')

  it('writes a UTC timestamp, a padded level and the message', () => {
    expect(formatFileRecord('warn', 'hello', undefined, when)).toBe('2026-12-16T10:11:12.123Z WARN  hello')
  })

  it('indents error details so only real records start with a timestamp', () => {
    const out = formatFileRecord('error', 'boom', new Error('bad'), when).split('\n')
    expect(out[0]).toBe('2026-12-16T10:11:12.123Z ERROR boom')
    expect(out.slice(1).every((l) => l.startsWith('    '))).toBe(true)
  })

  it('cannot be made to forge a record through the message', () => {
    const out = formatFileRecord('info', 'song\n2026-01-01T00:00:00.000Z ERROR fake', undefined, when)
    expect(out.split('\n')).toHaveLength(1)
  })
})

describe('log file', () => {
  it('writes records to <dir>/autotape.log and reports the path', () => {
    expect(initLogFile(dir)).toBe(join(dir, 'autotape.log'))
    expect(logFilePath()).toBe(join(dir, 'autotape.log'))
    log('first')
    logWarn('second')
    logError('third', new Error('why'))
    flushLog()
    const text = readLog()
    expect(text).toMatch(/INFO\s+first\n/)
    expect(text).toMatch(/WARN\s+second\n/)
    expect(text).toMatch(/ERROR third\n\s+Error: why\n\s+at /)
  })

  it('creates the log folder if it does not exist', () => {
    const nested = join(dir, 'a', 'b')
    expect(initLogFile(nested)).toBe(join(nested, 'autotape.log'))
  })

  it('leaves out debug lines unless the level allows them', () => {
    initLogFile(dir)
    logDebug('chatty')
    log('kept')
    flushLog()
    expect(readLog()).not.toContain('chatty')
    setLogLevel('debug')
    logDebug('now visible')
    flushLog()
    expect(readLog()).toContain('now visible')
  })

  it('sends warnings and errors to the matching console streams', () => {
    logWarn('w')
    logError('e', new Error('x'))
    expect(console.warn).toHaveBeenCalledTimes(1)
    expect(console.error).toHaveBeenCalledTimes(1)
    expect(console.log).not.toHaveBeenCalled()
  })

  it('keeps the folder within the size limit by rotating and dropping the oldest', () => {
    initLogFile(dir, { maxBytes: 2_000, backups: 2 })
    for (let i = 0; i < 200; i++) {
      log(`line ${i} ${'x'.repeat(40)}`)
      flushLog()
    }
    const files = readdirSync(dir).sort()
    expect(files).toEqual(['autotape.1.log', 'autotape.2.log', 'autotape.log'])
    for (const f of files) expect(readFileSync(join(dir, f)).length).toBeLessThanOrEqual(2_000)
    // Newest line is in the live file; the very first one has been rotated away.
    expect(readLog()).toContain('line 199')
    expect(files.map((f) => readFileSync(join(dir, f), 'utf8')).join('')).not.toContain('line 0 ')
  })

  it('starts a new file when the previous run left a large one', () => {
    writeFileSync(join(dir, 'autotape.log'), 'o'.repeat(900))
    initLogFile(dir, { maxBytes: 1_000 })
    log('new run')
    flushLog()
    expect(readLog()).not.toContain('ooo')
    expect(readFileSync(join(dir, 'autotape.1.log'), 'utf8')).toContain('ooo')
  })

  it('trims one batch that is bigger than the whole limit', () => {
    initLogFile(dir, { maxBytes: 2_000 })
    for (let i = 0; i < 100; i++) log(`bulk ${i} ${'y'.repeat(60)}`)
    flushLog()
    const text = readLog()
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2_000)
    expect(text).toContain('older log lines were cut')
    expect(text).toContain('bulk 99 ')
  })

  it('reports lines it had to drop when the log backs up', () => {
    initLogFile(dir)
    for (let i = 0; i < 2_500; i++) log(`n${i}`)
    flushLog()
    expect(readLog()).toMatch(/\d+ log line\(s\) were dropped/)
  })

  it('counts multi-byte characters by their bytes when applying the limit', () => {
    initLogFile(dir, { maxBytes: 2_000 })
    for (let i = 0; i < 40; i++) {
      log(`あ`.repeat(30))
      flushLog()
    }
    for (const f of readdirSync(dir)) expect(readFileSync(join(dir, f)).length).toBeLessThanOrEqual(2_000)
  })

  it('does not throw and falls back to the console when the folder is unusable', () => {
    // A file where the folder should be.
    const blocker = join(dir, 'blocker')
    writeFileSync(blocker, 'x')
    expect(initLogFile(join(blocker, 'logs'))).toBeNull()
    expect(logFilePath()).toBeNull()
    expect(() => {
      log('still works')
      logError('also works', new Error('e'))
      flushLog()
    }).not.toThrow()
    expect(console.log).toHaveBeenCalled()
  })

  it('turns file logging off for the session if a write fails, without throwing', () => {
    initLogFile(dir)
    rmSync(dir, { recursive: true, force: true })
    writeFileSync(dir, 'now a file, so appending under it fails')
    log('after the folder vanished')
    expect(() => flushLog()).not.toThrow()
    expect(logFilePath()).toBeNull()
    rmSync(dir, { force: true })
  })

  it('does not let a failing console break the caller', () => {
    vi.mocked(console.log).mockImplementation(() => {
      throw new Error('stdout closed')
    })
    expect(() => log('hello')).not.toThrow()
  })
})

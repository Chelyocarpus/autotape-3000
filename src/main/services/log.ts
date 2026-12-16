import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from 'fs'
import { join } from 'path'

/**
 * App logging: leveled lines to the console and, once `initLogFile` runs, to a size-capped log file
 * under the user's data folder. A packaged Windows build has no console, so without the file a
 * user's "it stopped recording" report would leave nothing to look at.
 *
 * This module imports no Electron code, so services and their tests can use it as-is.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

const LEVEL_RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 }

/** One line must never be able to fill the log; longer text is cut and says so. */
const MAX_MESSAGE_CHARS = 2_000
const MAX_STACK_CHARS = 4_000
/** How many `cause`s of an error are followed (a cause can point back at its parent). */
const MAX_CAUSE_DEPTH = 3

const FILE_NAME = 'autotape.log'
const DEFAULT_MAX_FILE_BYTES = 1_000_000
const DEFAULT_BACKUPS = 3
/** Lines are written in batches rather than one disk write per line. */
const FLUSH_DELAY_MS = 250
/** Lines allowed to wait for the next write. Past this, new lines are dropped and counted. */
const MAX_PENDING_LINES = 2_000

let minLevel: LogLevel = 'info'

/** Lines below this level are ignored by every sink. Default is `info`. */
export function setLogLevel(level: LogLevel): void {
  minLevel = level
}

// ─── Formatting ────────────────────────────────────────────────────────────

/**
 * Makes text safe to put on one log line: line breaks and other control characters become visible
 * escapes, so a track title or file name can't start a fake log line, and the text is length-capped.
 */
export function sanitizeForLog(text: string, maxChars = MAX_MESSAGE_CHARS): string {
  const escaped = text.replace(/[\u0000-\u001f\u007f]/g, (ch) => {
    if (ch === '\n') return '\\n'
    if (ch === '\r') return '\\r'
    if (ch === '\t') return ' '
    return `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`
  })
  return escaped.length > maxChars ? `${escaped.slice(0, maxChars)}… (+${escaped.length - maxChars} chars)` : escaped
}

/**
 * Name, message and stack of a thrown value, following `cause` a few levels deep. Anything that
 * isn't an Error (a string, an object, undefined) is still described rather than lost.
 * Returns one entry per line so the caller decides how to lay them out.
 */
export function describeError(err: unknown): string[] {
  const lines: string[] = []
  const seen = new Set<unknown>()
  let current: unknown = err
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH && current !== undefined && !seen.has(current); depth++) {
    seen.add(current)
    const prefix = depth === 0 ? '' : 'caused by: '
    if (current instanceof Error) {
      const code = (current as NodeJS.ErrnoException).code
      lines.push(sanitizeForLog(`${prefix}${current.name}${code ? ` [${code}]` : ''}: ${current.message}`))
      if (current.stack) {
        // The stack's first line repeats name + message; keep only the frames.
        const frames = current.stack.split('\n').filter((l) => /^\s+at\s/.test(l)).join('\n')
        for (const frame of sanitizeStack(frames)) lines.push(frame)
      }
      current = (current as { cause?: unknown }).cause
    } else {
      lines.push(sanitizeForLog(`${prefix}${typeof current === 'string' ? current : safeStringify(current)}`))
      break
    }
  }
  return lines
}

function sanitizeStack(frames: string): string[] {
  const capped = frames.length > MAX_STACK_CHARS ? `${frames.slice(0, MAX_STACK_CHARS)}\n    … (stack cut)` : frames
  return capped.split('\n').map((l) => sanitizeForLog(l.trimEnd()))
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/**
 * One record for the log file: `2026-12-16T10:11:12.123Z WARN  message`, then any error details
 * on following lines that always start with spaces. A line that starts with a timestamp is
 * therefore always a real record, however odd the message text was.
 */
export function formatFileRecord(level: LogLevel, message: string, err?: unknown, now: Date = new Date()): string {
  const head = `${now.toISOString()} ${level.toUpperCase().padEnd(5)} ${sanitizeForLog(message)}`
  if (err === undefined) return head
  return [head, ...describeError(err).map((l) => `    ${l}`)].join('\n')
}

function consoleStamp(now: Date): string {
  const hh = String(now.getHours()).padStart(2, '0')
  const mm = String(now.getMinutes()).padStart(2, '0')
  const ss = String(now.getSeconds()).padStart(2, '0')
  const ms = String(now.getMilliseconds()).padStart(3, '0')
  return `${hh}:${mm}:${ss}.${ms}`
}

// ─── File sink ─────────────────────────────────────────────────────────────

interface FileSinkState {
  path: string
  maxBytes: number
  backups: number
  size: number
  pending: string[]
  dropped: number
  timer: ReturnType<typeof setTimeout> | null
}

let sink: FileSinkState | null = null

/**
 * Rotates `autotape.log` → `autotape.1.log` → … so the log folder stays within roughly
 * (backups + 1) × maxBytes. Each step is best-effort: a locked or missing file must not stop logging.
 */
function rotate(s: FileSinkState): void {
  const numbered = (n: number): string => s.path.replace(/\.log$/, `.${n}.log`)
  try { rmSync(numbered(s.backups), { force: true }) } catch { /* best effort */ }
  for (let n = s.backups - 1; n >= 1; n--) {
    try { renameSync(numbered(n), numbered(n + 1)) } catch { /* missing is fine */ }
  }
  try {
    renameSync(s.path, numbered(1))
  } catch {
    // Can't move it aside (locked by another process): drop it so the cap still holds.
    try { rmSync(s.path, { force: true }) } catch { /* nothing more to try */ }
  }
  s.size = 0
}

/**
 * Writes everything waiting in the sink. Synchronous on purpose, so it can run on the way out of
 * a crash or an app quit. Never throws: if the disk write fails, file logging is switched off for
 * the rest of the session and the console keeps working.
 *
 * Robustness / pitfalls guarded against (writes and renames files):
 * - Unbounded disk use: the file is rotated before a write would pass `maxBytes`, and only
 *   `backups` old files are kept; a single batch larger than the cap is trimmed to fit.
 * - A broken log folder (read-only, full disk, locked file) taking the app down: every fs call is
 *   inside try/catch and a failed append disables the sink instead of throwing into the caller.
 * - Memory growth while the disk is slow: at most MAX_PENDING_LINES wait; further lines are dropped
 *   and the count is written out afterwards, so a gap in the log is visible rather than silent.
 * - Lost lines on a crash: `flushLog` is called from the crash and quit handlers.
 * - Wrong byte counts for non-ASCII text (artist names): sizes are measured with Buffer.byteLength.
 */
export function flushLog(): void {
  const s = sink
  if (!s) return
  if (s.timer) {
    clearTimeout(s.timer)
    s.timer = null
  }
  if (s.pending.length === 0 && s.dropped === 0) return

  const lines = s.pending
  s.pending = []
  if (s.dropped > 0) {
    lines.push(formatFileRecord('warn', `${s.dropped} log line(s) were dropped because the log was backed up`))
    s.dropped = 0
  }

  let chunk = `${lines.join('\n')}\n`
  let bytes = Buffer.byteLength(chunk)
  if (bytes > s.maxBytes) {
    // Keep the newest whole lines that fit (a character is at most 4 bytes); the cut is announced
    // at the top of what remains.
    const tail = chunk.slice(-Math.floor(s.maxBytes / 4))
    const firstBreak = tail.indexOf('\n')
    chunk = `${formatFileRecord('warn', 'older log lines were cut: one batch exceeded the size limit')}\n${firstBreak >= 0 ? tail.slice(firstBreak + 1) : tail}`
    bytes = Buffer.byteLength(chunk)
  }
  try {
    if (s.size > 0 && s.size + bytes > s.maxBytes) rotate(s)
    appendFileSync(s.path, chunk, 'utf8')
    s.size += bytes
  } catch (err) {
    sink = null
    console.error(`${consoleStamp(new Date())} [Log] writing ${s.path} failed, file logging is off for this session: ${(err as Error).message}`)
  }
}

/**
 * Starts writing the log to `<dir>/autotape.log`. Returns the file's path, or null if the folder
 * can't be used (the app carries on with console-only logging). Safe to call more than once; the
 * later call replaces the earlier destination.
 */
export function initLogFile(
  dir: string,
  options: { maxBytes?: number; backups?: number } = {}
): string | null {
  flushLog()
  sink = null
  const maxBytes = Math.min(Math.max(options.maxBytes ?? DEFAULT_MAX_FILE_BYTES, 1_000), 50_000_000)
  const backups = Math.min(Math.max(Math.floor(options.backups ?? DEFAULT_BACKUPS), 1), 10)
  const path = join(dir, FILE_NAME)
  try {
    mkdirSync(dir, { recursive: true })
    let size = 0
    try { size = statSync(path).size } catch { /* new file */ }
    sink = { path, maxBytes, backups, size, pending: [], dropped: 0, timer: null }
    // Start each app run in a fresh file when the previous one is already large, so a session's
    // header and its lines aren't split across a rotation.
    if (size > maxBytes / 2) rotate(sink)
    return path
  } catch (err) {
    console.error(`${consoleStamp(new Date())} [Log] could not open the log folder ${dir}: ${(err as Error).message}`)
    sink = null
    return null
  }
}

/** Where the log file is being written, or null when file logging is off. */
export function logFilePath(): string | null {
  return sink?.path ?? null
}

function enqueue(record: string): void {
  const s = sink
  if (!s) return
  if (s.pending.length >= MAX_PENDING_LINES) {
    s.dropped++
    return
  }
  s.pending.push(record)
  if (!s.timer) {
    s.timer = setTimeout(flushLog, FLUSH_DELAY_MS)
    // Never be the reason the process stays alive.
    s.timer.unref?.()
  }
}

// ─── Public API ────────────────────────────────────────────────────────────

function emit(level: LogLevel, message: string, err?: unknown): void {
  if (LEVEL_RANK[level] < LEVEL_RANK[minLevel]) return
  try {
    const now = new Date()
    const text = sanitizeForLog(message)
    const detail = err === undefined ? '' : `\n${describeError(err).map((l) => `    ${l}`).join('\n')}`
    const line = `${consoleStamp(now)} ${text}${detail}`
    if (level === 'error') console.error(line)
    else if (level === 'warn') console.warn(line)
    else console.log(line)
    enqueue(formatFileRecord(level, message, err, now))
  } catch {
    // Logging must never break the work it describes.
  }
}

/** Detail for developers that is too chatty for a normal run (shown with level `debug`). */
export function logDebug(message: string): void {
  emit('debug', message)
}

/** Something that happened: starts, stops, choices made. */
export function log(message: string): void {
  emit('info', message)
}

/** Something unexpected that the app handled itself (a fallback, a skipped file). */
export function logWarn(message: string, err?: unknown): void {
  emit('warn', message, err)
}

/** An operation failed. Pass the caught error as the second argument so its type and stack are kept. */
export function logError(message: string, err?: unknown): void {
  emit('error', message, err)
}

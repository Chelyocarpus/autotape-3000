/** Longest part of one stderr line kept while waiting for its end. silencedetect lines are far shorter. */
export const STDERR_LINE_CAP = 4096

/**
 * Turn a stream of stderr chunks into complete lines.
 *
 * ffmpeg ends its periodic progress line (`size=… time=…`) with a bare `\r`, not `\n`, so a parser
 * that splits only on `\n` keeps all of them in its buffer until the next real log line, and during
 * music those come rarely.
 *
 * Robustness / pitfalls guarded against:
 * - Unbounded memory for one capture: `\r` and `\n` both end a line, and only the unfinished last line
 *   is kept between chunks, so the buffer holds at most one partial line however long a recording runs.
 * - A runaway line with no terminator: the kept part is cut to `maxLine` characters, so a line that
 *   never ends can't grow the buffer without limit. The cut line is still passed on when it ends (its
 *   start survives), but `silence_start` and `silence_end` lines are short, so nothing real is lost.
 * - Quadratic rescans: each chunk is joined to the kept partial line (at most `maxLine` long) and split
 *   once, so the work per chunk depends on the chunk, not on how much came before it.
 * - A line cut across two chunks: the unfinished part is held back and joined to the next chunk, so a
 *   marker split in the middle is still seen whole.
 * - `\r\n` pairs and blank lines: empty pieces are skipped, so `onLine` is never called with "".
 */
export type LineSplitter = ((chunk: string) => void) & {
  /** How many characters of an unfinished line are held back right now (never more than `maxLine`). */
  readonly retained: number
}

export function createLineSplitter(onLine: (line: string) => void, maxLine: number = STDERR_LINE_CAP): LineSplitter {
  let partial = ''
  const feed = (chunk: string): void => {
    const pieces = (partial + chunk).split(/[\r\n]+/)
    // The last piece has no terminator yet: keep it (bounded) for the next chunk.
    partial = pieces.pop()!.slice(0, maxLine)
    for (const piece of pieces) {
      if (piece.length > 0) onLine(piece.length > maxLine ? piece.slice(0, maxLine) : piece)
    }
  }
  return Object.defineProperty(feed, 'retained', { get: () => partial.length }) as LineSplitter
}

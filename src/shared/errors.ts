/**
 * Text for an error row, whatever was thrown. Never empty: a string, an `Error` with no message,
 * `undefined` and the like all come out as something the list can show as the reason.
 * Shared so the main process and the renderer give the same wording for the same failure.
 */
export function describeError(err: unknown): string {
  const text = err instanceof Error ? err.message : err == null ? '' : String(err)
  return text.trim() || 'Unknown error'
}

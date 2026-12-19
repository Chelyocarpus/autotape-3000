/**
 * Turns the release notes (the changelog's markdown for one version) into a small tree the window
 * can draw as plain React elements. Nothing is ever turned into HTML: the text comes from a release
 * feed, so every piece stays text, and links keep their words but lose their address.
 *
 * Only what the changelog uses is understood: `###` headings, `-` or `*` list items, **bold**, `code`
 * and [links](x). Anything else is shown as a plain line.
 */
export type NoteSpan = { text: string; bold?: boolean; code?: boolean }
export type NoteBlock =
  | { kind: 'heading'; text: string }
  | { kind: 'item'; spans: NoteSpan[] }
  | { kind: 'line'; spans: NoteSpan[] }

const INLINE = /(\*\*[^*\n]+\*\*|`[^`\n]+`)/

/**
 * Robustness / pitfalls guarded against:
 * - Markup that is never closed (`**bold`, a lone backtick): left as the text it is, not an error.
 * - Links: `[words](address)` keeps "words" and drops the address, so the window never shows or
 *   follows a link from a feed.
 * - Bold wrapped around code: the code part stays code (and bold), so no characters are lost.
 * - Many stray "[": the link pattern is length-bounded, so the work stays linear for any line.
 */
export function parseInline(line: string): NoteSpan[] {
  // Bounded (words up to 200 characters, address up to 500) so a line of stray "[" cannot make this slow.
  const unlinked = line.replace(/\[([^\]\n]{1,200})\]\([^)\n]{0,500}\)/g, '$1')
  const spans: NoteSpan[] = []
  for (const part of unlinked.split(INLINE)) {
    if (part === '') continue
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      // The inside may hold code; keep it as code, and bold either way.
      for (const inner of parseInline(part.slice(2, -2))) spans.push({ ...inner, bold: true })
    } else if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      spans.push({ text: part.slice(1, -1), code: true })
    } else {
      spans.push({ text: part })
    }
  }
  return spans
}

/** At most this many blocks are drawn (then a notice says the rest is on GitHub); the service caps the text too. */
export const MAX_NOTE_BLOCKS = 200
export const NOTES_TRUNCATED_NOTICE = '(The rest of the notes is in the changelog on GitHub.)'

export function parseReleaseNotes(notes: string): NoteBlock[] {
  const blocks: NoteBlock[] = []
  for (const raw of notes.replace(/\r\n/g, '\n').split('\n')) {
    if (blocks.length >= MAX_NOTE_BLOCKS) {
      blocks.push({ kind: 'line', spans: [{ text: NOTES_TRUNCATED_NOTICE }] })
      break
    }
    const line = raw.trim()
    if (line === '') continue
    const heading = /^#{1,6}(?:\s+(.*))?$/.exec(line)
    if (heading) {
      const text = (heading[1] ?? '').trim()
      if (text !== '') blocks.push({ kind: 'heading', text })
      continue
    }
    const item = /^[-*](?:\s+(.*))?$/.exec(line)
    if (item) {
      const spans = parseInline(item[1] ?? '')
      if (spans.length > 0) blocks.push({ kind: 'item', spans })
      continue
    }
    blocks.push({ kind: 'line', spans: parseInline(line) })
  }
  return blocks
}

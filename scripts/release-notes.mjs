/**
 * Pulls one version's section out of changelog.md, to be packed with that release as its notes.
 * The update prompt shows these notes, so the changelog entry is what people read before updating.
 *
 * Robustness / pitfalls guarded against:
 * - A version that is not a version: anything that is not plain semver gives `null`, so a value from
 *   outside can't change what is matched (the heading is found by comparing text, not by a pattern).
 * - Notes from the wrong release: only the lines between this version's `## [x.y.z]` heading and the
 *   next `## ` heading are returned. "2.7.1" never matches the heading "2.7.10", and a mention of the
 *   version in a bullet is not a heading.
 * - A missing or empty entry: `null`, never an empty string, so the caller can say plainly that the
 *   release has no notes instead of packing an empty file.
 * - Windows line endings and a byte-order mark at the start: both removed first, so the text is the
 *   same wherever the file was saved.
 * - A `## ` line inside a code block (``` fence): not a heading, so it neither ends the section early
 *   nor starts a different one.
 */
const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/

export function extractReleaseNotes(changelog, version) {
  if (typeof changelog !== 'string' || typeof version !== 'string' || !SEMVER.test(version)) return null
  const lines = changelog.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n')
  const heading = `## [${version}]`
  let fenced = false
  let start = -1
  let end = lines.length
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
    if (fenced || !line.startsWith('## ')) continue
    if (start === -1) {
      if (line === heading || line.startsWith(`${heading} `)) start = i
    } else {
      end = i
      break
    }
  }
  if (start === -1) return null
  const notes = lines.slice(start + 1, end).join('\n').trim()
  return notes === '' ? null : notes
}

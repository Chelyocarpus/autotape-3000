/**
 * Keeps the picture blocks in README.md in step with the manifest.
 *
 * A block is the text between `<!-- media:NAME -->` and `<!-- /media:NAME -->`. Everything outside
 * the markers is left exactly as written; everything inside is generated and overwritten.
 */

const OPEN = (name) => `<!-- media:${name} -->`
const CLOSE = (name) => `<!-- /media:${name} -->`

/** The image link for one shot. Alt text comes from the manifest, never from the README. */
function image(shot, mediaDir) {
  // Alt text sits inside [...]: a `]` or a newline would end it early. In a table, a `|` would end the cell,
  // and a backslash before it would undo its escape, so both are escaped in one pass.
  const alt = shot.alt.replace(/[\r\n]+/g, ' ').replace(/[[\]]/g, '').replace(/[\\|]/g, '\\$&')
  return `![${alt}](${mediaDir}/${shot.file})`
}

/** The markdown a placement turns into. */
export function renderPlacement(placement, shotsById, mediaDir) {
  const shots = placement.shots.map((id) => {
    const shot = shotsById.get(id)
    if (!shot) throw new Error(`Placement "${placement.marker}" uses the unknown shot "${id}"`)
    return shot
  })
  if (shots.length === 0) throw new Error(`Placement "${placement.marker}" has no shots`)

  if (placement.layout === 'single') return image(shots[0], mediaDir)

  if (placement.layout === 'table') {
    const headers = placement.headers ?? []
    if (headers.length !== shots.length) {
      throw new Error(`Placement "${placement.marker}" needs one header per shot`)
    }
    return [
      `| ${headers.join(' | ')} |`,
      `|${headers.map((h) => '-'.repeat(h.length + 2)).join('|')}|`,
      `| ${shots.map((s) => image(s, mediaDir)).join(' | ')} |`
    ].join('\n')
  }

  throw new Error(`Placement "${placement.marker}" has the unknown layout "${placement.layout}"`)
}

/** Names of the `media:` blocks the README opens, in order. Used to catch a block with no placement. */
export function findMarkers(readme) {
  return [...readme.matchAll(/<!-- media:([a-z0-9-]+) -->/g)].map((m) => m[1])
}

/**
 * Returns the README with every placement's block filled in.
 *
 * Robustness / pitfalls guarded against:
 * - A missing marker pair: throws, so a renamed or deleted block is noticed instead of the picture
 *   silently never reaching the README.
 * - A duplicated or unclosed marker: throws rather than guessing which copy to fill, which could
 *   delete the prose between two blocks.
 * - A README block no placement owns: throws, so a stale block can't keep showing an old picture.
 * - Line endings: a README saved with CRLF keeps CRLF, so the diff holds only the changed pictures.
 * - Repeat runs: the output of this function is its own fixed point, so a second run changes nothing.
 */
export function applyMedia(readme, placements, shotsById, mediaDir) {
  const eol = readme.includes('\r\n') ? '\r\n' : '\n'
  let text = readme.replace(/\r\n/g, '\n')

  const owned = new Set(placements.map((p) => p.marker))
  for (const name of findMarkers(text)) {
    if (!owned.has(name)) throw new Error(`README.md has a media block "${name}" that no placement in the manifest fills`)
  }

  for (const placement of placements) {
    const open = OPEN(placement.marker)
    const close = CLOSE(placement.marker)
    const first = text.indexOf(open)
    if (first === -1) throw new Error(`README.md has no ${open} marker`)
    if (text.indexOf(open, first + open.length) !== -1) throw new Error(`README.md has more than one ${open} marker`)
    const end = text.indexOf(close, first + open.length)
    if (end === -1) throw new Error(`README.md has ${open} but no ${close}`)
    if (text.indexOf(close, end + close.length) !== -1) throw new Error(`README.md has more than one ${close} marker`)
    // The close marker must not come before the next open marker of the same name (checked above) and
    // the block must not swallow another block.
    const inner = text.slice(first + open.length, end)
    if (inner.includes('<!-- media:') || inner.includes('<!-- /media:')) {
      throw new Error(`The ${open} block contains another media marker`)
    }

    const body = renderPlacement(placement, shotsById, mediaDir)
    text = `${text.slice(0, first + open.length)}\n${body}\n${text.slice(end)}`
  }

  return eol === '\r\n' ? text.replace(/\n/g, '\r\n') : text
}

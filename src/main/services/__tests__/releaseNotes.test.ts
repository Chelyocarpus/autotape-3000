import { describe, expect, it } from 'vitest'
import { extractReleaseNotes } from '../../../../scripts/release-notes.mjs'

const changelog = [
  '# Changelog',
  '',
  '## [2.7.10] - 2026-12-20',
  '',
  '### Fixed',
  '',
  '- **Ten** Only in 2.7.10.',
  '',
  '## [2.7.1] - 2026-12-19',
  '',
  '### Added',
  '',
  '- **One** Mentions 2.7.10 in passing.',
  '',
  '## [2.7.0] - 2026-12-01',
  '',
  '- **Zero** Older.',
  ''
].join('\n')

describe('extractReleaseNotes', () => {
  it('returns only the section of the asked version', () => {
    expect(extractReleaseNotes(changelog, '2.7.1')).toBe('### Added\n\n- **One** Mentions 2.7.10 in passing.')
    expect(extractReleaseNotes(changelog, '2.7.0')).toBe('- **Zero** Older.')
  })

  it('does not match 2.7.1 to the heading of 2.7.10, nor the other way round', () => {
    expect(extractReleaseNotes(changelog, '2.7.10')).toBe('### Fixed\n\n- **Ten** Only in 2.7.10.')
    expect(extractReleaseNotes(changelog, '2.7')).toBeNull()
    expect(extractReleaseNotes(changelog, '2.7.100')).toBeNull()
  })

  it('reads the last section to the end of the file', () => {
    expect(extractReleaseNotes('## [1.0.0] - 2026-01-01\n\n- **Only** one.\n', '1.0.0')).toBe('- **Only** one.')
  })

  it('gives the same text for Windows line endings', () => {
    expect(extractReleaseNotes(changelog.replace(/\n/g, '\r\n'), '2.7.1')).toBe(extractReleaseNotes(changelog, '2.7.1'))
  })

  it('gives null for a missing version, an empty section, a mention that is not a heading, and bad input', () => {
    expect(extractReleaseNotes(changelog, '9.9.9')).toBeNull()
    expect(extractReleaseNotes('## [1.0.0] - 2026-01-01\n\n## [0.9.0] - 2025-01-01\n- **x** y', '1.0.0')).toBeNull()
    expect(extractReleaseNotes('Release 1.0.0 is out\n- [1.0.0] notes', '1.0.0')).toBeNull()
    expect(extractReleaseNotes(changelog, '2.7.*')).toBeNull()
    expect(extractReleaseNotes(changelog, '')).toBeNull()
    expect(extractReleaseNotes(undefined as unknown as string, '2.7.1')).toBeNull()
    expect(extractReleaseNotes(changelog, undefined as unknown as string)).toBeNull()
  })

  it('ignores a `## ` line inside a code fence, and reads a changelog saved with a byte-order mark', () => {
    const fenced = ['## [1.0.0] - 2026-01-01', '', 'Run:', '```', '## [0.9.0] not a heading', '## Usage', '```', '', '- **After** the fence.', '', '## [0.9.0] - 2025-01-01', '- **Old** one.'].join('\n')
    expect(extractReleaseNotes(fenced, '1.0.0')).toContain('- **After** the fence.')
    expect(extractReleaseNotes(fenced, '1.0.0')).not.toContain('Old')
    expect(extractReleaseNotes(fenced, '0.9.0')).toBe('- **Old** one.')
    expect(extractReleaseNotes('\uFEFF## [1.0.0] - 2026-01-01\n- **Bom** ok.', '1.0.0')).toBe('- **Bom** ok.')
  })

  it("finds this project's real entry for the version in package.json (write the changelog entry before bumping the version)", async () => {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const root = join(__dirname, '..', '..', '..', '..')
    const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version as string
    const notes = extractReleaseNotes(readFileSync(join(root, 'changelog.md'), 'utf8'), version)
    expect(notes).not.toBeNull()
    expect(notes).toContain('### ')
  })
})

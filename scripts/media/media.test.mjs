import { createRequire } from 'node:module'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { MEDIA_DIR, NO_PICTURE, PLACEMENTS, SHOTS } from './manifest.mjs'
import { applyMedia, findMarkers, renderPlacement } from './readme.mjs'
import { changelogVersions, CLIP_AFTER_SEC, CLIP_BEFORE_SEC, makeCutClips, makeWaveform, TRACKS } from './fixtures.mjs'
import * as calibration from '../../src/shared/cutCalibration'

const require = createRequire(import.meta.url)
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const shotsById = new Map(SHOTS.map((s) => [s.id, s]))

const shots = [
  { id: 'a', kind: 'png', file: 'a.png', alt: 'First picture' },
  { id: 'b', kind: 'png', file: 'b.png', alt: 'Second picture' },
  { id: 'c', kind: 'gif', file: 'c.gif', alt: 'An animation' }
]
const byId = new Map(shots.map((s) => [s.id, s]))
const placements = [
  { marker: 'one', layout: 'single', shots: ['c'] },
  { marker: 'pair', layout: 'table', headers: ['Left', 'Right'], shots: ['a', 'b'] }
]
const block = (name, inner = '') => `<!-- media:${name} -->${inner}<!-- /media:${name} -->`
const readme = ['# Title', '', block('one', '\nstale\n'), '', 'Prose stays.', '', block('pair'), '', 'End.', ''].join('\n')

describe('renderPlacement', () => {
  it('renders a single shot as an image with its manifest alt text', () => {
    expect(renderPlacement(placements[0], byId, 'docs/media')).toBe('![An animation](docs/media/c.gif)')
  })

  it('renders a table with one header and one image per shot', () => {
    expect(renderPlacement(placements[1], byId, 'docs/media')).toBe(
      ['| Left | Right |', '|------|-------|', '| ![First picture](docs/media/a.png) | ![Second picture](docs/media/b.png) |'].join('\n')
    )
  })

  it('keeps a bracket or a line break in alt text from breaking the image link', () => {
    const odd = new Map([['x', { id: 'x', kind: 'png', file: 'x.png', alt: 'A [odd]\nname' }]])
    expect(renderPlacement({ marker: 'm', layout: 'single', shots: ['x'] }, odd, 'd')).toBe('![A odd name](d/x.png)')
  })

  it('keeps a pipe in alt text from splitting a table cell', () => {
    const odd = new Map([['x', { id: 'x', kind: 'png', file: 'x.png', alt: 'Left | right' }]])
    expect(renderPlacement({ marker: 'm', layout: 'table', headers: ['One'], shots: ['x'] }, odd, 'd')).toContain('| ![Left \\| right](d/x.png) |')
  })

  it('keeps a backslash in front of a pipe from undoing its escape', () => {
    const odd = new Map([['x', { id: 'x', kind: 'png', file: 'x.png', alt: 'Left \\| right' }]])
    expect(renderPlacement({ marker: 'm', layout: 'table', headers: ['One'], shots: ['x'] }, odd, 'd')).toContain('| ![Left \\\\\\| right](d/x.png) |')
  })

  it('rejects an unknown shot, a header count that does not match, and an unknown layout', () => {
    expect(() => renderPlacement({ marker: 'm', layout: 'single', shots: ['nope'] }, byId, 'd')).toThrow(/unknown shot/)
    expect(() => renderPlacement({ marker: 'm', layout: 'table', headers: ['One'], shots: ['a', 'b'] }, byId, 'd')).toThrow(/one header per shot/)
    expect(() => renderPlacement({ marker: 'm', layout: 'grid', shots: ['a'] }, byId, 'd')).toThrow(/unknown layout/)
  })
})

describe('applyMedia', () => {
  it('fills each block, replaces stale content and leaves the prose outside alone', () => {
    const out = applyMedia(readme, placements, byId, 'docs/media')
    expect(out).toContain('<!-- media:one -->\n![An animation](docs/media/c.gif)\n<!-- /media:one -->')
    expect(out).not.toContain('stale')
    expect(out).toContain('Prose stays.')
    expect(out.startsWith('# Title\n')).toBe(true)
    expect(out.endsWith('End.\n')).toBe(true)
  })

  it('is idempotent: a second run changes nothing', () => {
    const once = applyMedia(readme, placements, byId, 'docs/media')
    expect(applyMedia(once, placements, byId, 'docs/media')).toBe(once)
  })

  it('keeps CRLF line endings', () => {
    const out = applyMedia(readme.replace(/\n/g, '\r\n'), placements, byId, 'docs/media')
    expect(out).toContain('\r\n')
    expect(out.replace(/\r\n/g, '')).not.toContain('\n')
  })

  it('throws when a marker pair is missing, doubled or unclosed', () => {
    expect(() => applyMedia('# no blocks', placements, byId, 'd')).toThrow(/no <!-- media:one --> marker/)
    expect(() => applyMedia(`${readme}\n${block('one')}`, placements, byId, 'd')).toThrow(/more than one <!-- media:one -->/)
    expect(() => applyMedia(readme.replace('<!-- /media:pair -->', ''), placements, byId, 'd')).toThrow(/no <!-- \/media:pair -->/)
    expect(() => applyMedia(`${readme}\n<!-- /media:one -->`, placements, byId, 'd')).toThrow(/more than one <!-- \/media:one -->/)
  })

  it('throws when a block would swallow another one', () => {
    const nested = ['<!-- media:one -->', '<!-- media:pair -->', '<!-- /media:pair -->', '<!-- /media:one -->'].join('\n')
    expect(() => applyMedia(nested, placements, byId, 'd')).toThrow(/another media marker/)
  })

  it('throws when the README has a block that no placement fills', () => {
    expect(() => applyMedia(`${readme}\n${block('orphan')}`, placements, byId, 'd')).toThrow(/"orphan"/)
  })

  it('finds the names of the blocks a README opens', () => {
    expect(findMarkers(readme)).toEqual(['one', 'pair'])
  })
})

describe('the committed README and pictures', () => {
  const readmeText = readFileSync(join(ROOT, 'README.md'), 'utf-8')

  it('has every block filled as the manifest says (run `pnpm media:readme` if this fails)', () => {
    expect(applyMedia(readmeText, PLACEMENTS, shotsById, MEDIA_DIR)).toBe(readmeText)
  })

  it('has a picture file for every shot, of the right kind and not empty', () => {
    for (const shot of SHOTS) {
      const file = join(ROOT, MEDIA_DIR, shot.file)
      expect(existsSync(file), `${shot.file} is missing: run \`pnpm media\``).toBe(true)
      expect(statSync(file).size, `${shot.file} is empty`).toBeGreaterThan(1000)
      const head = readFileSync(file).subarray(0, 8)
      if (shot.kind === 'png') expect([...head]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      else expect(head.subarray(0, 6).toString('latin1')).toMatch(/^GIF8[79]a$/)
    }
  })

  it('has unique shot ids and file names, and every shot is placed in the README', () => {
    expect(new Set(SHOTS.map((s) => s.id)).size).toBe(SHOTS.length)
    expect(new Set(SHOTS.map((s) => s.file)).size).toBe(SHOTS.length)
    const placed = new Set(PLACEMENTS.flatMap((p) => p.shots))
    for (const shot of SHOTS) expect(placed.has(shot.id), `${shot.id} is in no placement`).toBe(true)
  })
})

/** The components in a source file that draw a window over the app, by the function the markup is in. */
function windowsIn(source) {
  const starts = [...source.matchAll(/^(?:export )?(?:default )?(?:async )?(?:function|const) ([A-Z]\w*)/gm)]
  const marks = source.matchAll(/\brole=\{?["'`](?:alert)?dialog["'`]|\baria-modal\b|<dialog\b/g)
  return [...new Set([...marks].map((m) => starts.filter((s) => s.index < m.index).pop()?.[1] ?? 'unknown'))]
}

/** What is wrong between the windows the app has, the shots and the list of windows without a picture. */
function windowProblems(windows, shots, noPicture) {
  const shown = shots.map((s) => s.window).filter(Boolean)
  const listed = Object.keys(noPicture)
  return [
    ...windows.filter((w) => !shown.includes(w) && !listed.includes(w)).map((w) => `${w} has no README picture: add a shot with window: '${w}', or list it in NO_PICTURE with the reason`),
    ...[...shown, ...listed].filter((w) => !windows.includes(w)).map((w) => `${w} is in the manifest, but the app has no such window`),
    ...listed.filter((w) => shown.includes(w)).map((w) => `${w} has a picture and is in NO_PICTURE`),
    ...listed.filter((w) => !noPicture[w].trim()).map((w) => `${w} is in NO_PICTURE without a reason`)
  ]
}

describe('windows without a picture', () => {
  it('are none, except those listed with a reason', () => {
    const dir = join(ROOT, 'src', 'renderer', 'src')
    const files = readdirSync(dir, { recursive: true }).filter((f) => f.endsWith('.tsx') && !f.endsWith('.test.tsx'))
    const windows = files.flatMap((f) => windowsIn(readFileSync(join(dir, f), 'utf-8')))
    // Finding none at all would mean the search is broken, not that all is well.
    expect(windows).toContain('CutCalibration')
    expect(windowProblems(windows, SHOTS, NO_PICTURE)).toEqual([])
  })

  it('are found by the component that draws them, however the window is marked', () => {
    const source = [
      'export function Page() {', '  return <main role="main" />', '}',
      'function First() {', '  return <div role="dialog" aria-modal="true" />', '}',
      'export const Second = () => (', "  <div role={'alertdialog'} />", ')',
      'export default function Third() {', '  return <dialog open />', '}',
      'function Fourth() {', '  return <div aria-modal="true" />', '}'
    ].join('\n')
    expect(windowsIn(source)).toEqual(['First', 'Second', 'Third', 'Fourth'])
    expect(windowsIn('<div role="dialog" />')).toEqual(['unknown'])
  })

  it('are reported, as are names that no longer fit', () => {
    const shot = { id: 's', window: 'Shown' }
    expect(windowProblems(['Shown', 'Quiet'], [shot, { id: 'page' }], { Quiet: 'why' })).toEqual([])
    expect(windowProblems(['Shown', 'New'], [shot], {})).toEqual([expect.stringMatching(/^New has no README picture/)])
    expect(windowProblems(['Shown'], [shot], { Gone: 'why' })).toEqual([expect.stringMatching(/^Gone .* no such window/)])
    expect(windowProblems([], [shot], {})).toEqual([expect.stringMatching(/^Shown .* no such window/)])
    expect(windowProblems(['Shown'], [shot], { Shown: 'why' })).toEqual([expect.stringMatching(/^Shown has a picture and/)])
    expect(windowProblems(['Quiet'], [], { Quiet: ' ' })).toEqual([expect.stringMatching(/without a reason/)])
  })
})

describe('the stand-in API', () => {
  // The window calls these by name; one missing here would throw inside the capture.
  const realSource = readFileSync(join(ROOT, 'src', 'preload', 'index.ts'), 'utf-8')
  const apiBody = realSource.slice(realSource.indexOf('const api = {'), realSource.indexOf('export type ElectronAPI'))
  const realNames = [...apiBody.matchAll(/^ {2}([A-Za-z]\w*):/gm)].map((m) => m[1]).sort()

  const { createDemoApi } = require('./host/demoApi.cjs')
  const fixtures = {
    now: 0,
    outputDir: 'C:\\Music',
    nowPlaying: { artist: 'A', title: 'T', album: 'L', albumArtFile: '', isPlaying: true },
    update: { installedVersion: '1.0.0' },
    cutClips: makeCutClips()
  }
  const { api, emit } = createDemoApi({ fixtures, readAudio: () => Promise.resolve(Buffer.alloc(2)) })

  it('has every method the real preload exposes, and no others', () => {
    expect(realNames.length).toBeGreaterThan(20)
    expect(Object.keys(api).sort()).toEqual(realNames)
  })

  it('delivers an emitted event to its listener until that listener is removed', () => {
    const seen = []
    const off = api.onRecordingFinished((entry) => seen.push(entry.id))
    emit('recorder:finished', { id: 'one' })
    off()
    emit('recorder:finished', { id: 'two' })
    expect(seen).toEqual(['one'])
  })

  it('serves song changes the calibration window can read: all with sound, all silent at the default cut, and a suggestion', async () => {
    const clips = await api.getCutClips()
    const levels = clips.map(calibration.clipLevels)
    expect(clips).toHaveLength(calibration.CLIPS_PER_KIND)
    for (const clip of clips) expect(clip.pcm).toHaveLength((calibration.CLIP_BEFORE_SEC + calibration.CLIP_AFTER_SEC) * clip.sampleRate * 2)
    for (const l of levels) {
      expect(calibration.hasSound(l)).toBe(true)
      expect(calibration.isSilentAt(l, calibration.DEFAULT_CUT_AFTER_RAN_OUT_SEC)).toBe(true)
    }
    expect(calibration.suggestCut(calibration.sharedGap(levels), levels.length)).not.toBeNull()
  })

  it('remembers the track an event announced, so a window opened later sees it', async () => {
    emit('gsmtc:track-changed', { ...fixtures.nowPlaying, title: 'Next' })
    expect((await api.getCurrentTrack()).title).toBe('Next')
  })
})

describe('scene helpers that build page code', () => {
  const { jsString, tab, button, trimButtonOf } = require('./host/scenes.cjs')
  const awkward = ['plain', 'a</script>b', 'line\u2028break\u2029here', `it's "quoted" \\ back`, '`${x}`', '']

  it.each(awkward)('writes %j as a literal that reads back as the same text', (value) => {
    expect(runInNewContext(jsString(value))).toBe(value)
  })

  it.each(awkward)('leaves no character in %j that can end a script or a line', (value) => {
    expect(jsString(value)).not.toMatch(/[<>/\u2028\u2029]/)
  })

  it('puts the name of a tab and the title of a song into the code only as such literals', () => {
    const hostile = 'x"</script>\u2028'
    for (const code of [tab(hostile), button(hostile), trimButtonOf(hostile)]) {
      expect(code).toContain(jsString(hostile))
      expect(code).not.toContain('</script>')
      expect(code).not.toMatch(/[\u2028\u2029]/)
    }
  })
})

describe('fixtures', () => {
  it('makes a valid mono 8-bit WAV of the requested length, the same every time', () => {
    const wav = makeWaveform(2, 8000)
    expect(wav.subarray(0, 4).toString()).toBe('RIFF')
    expect(wav.subarray(8, 12).toString()).toBe('WAVE')
    expect(wav.readUInt32LE(24)).toBe(8000)
    expect(wav.readUInt32LE(40)).toBe(16000)
    expect(wav.length).toBe(44 + 16000)
    expect(makeWaveform(2, 8000).equals(wav)).toBe(true)
  })

  it('makes the same song changes every time, of the length the app uses', () => {
    expect(makeCutClips()).toEqual(makeCutClips())
    expect([CLIP_BEFORE_SEC, CLIP_AFTER_SEC]).toEqual([calibration.CLIP_BEFORE_SEC, calibration.CLIP_AFTER_SEC])
  })

  it('has songs with distinct keys and lengths the trim picture can show', () => {
    expect(new Set(TRACKS.map((t) => t.key)).size).toBe(TRACKS.length)
    expect(TRACKS.find((t) => t.key === 'neon-harbour').durationSec).toBe(222)
  })

  it('lists changelog versions newest first and ignores mentions in text', () => {
    const text = '# Changelog\n\n## [2.7.10] - 2026-12-20\n\n- mentions ## [9.9.9] inline\n\n## [2.7.1] - 2026-12-19\n'
    expect(changelogVersions(text)).toEqual(['2.7.10', '2.7.1'])
  })
})

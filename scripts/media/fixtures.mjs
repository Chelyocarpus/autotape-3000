/**
 * The made-up library the README pictures show: songs, covers, saved recordings and a waveform.
 * Everything is invented and generated here, so the pictures contain no one's music, covers or
 * names. The same code and the same changelog always make the same bytes.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Resvg } from '@resvg/resvg-js'
import { extractReleaseNotes } from '../release-notes.mjs'

/** The moment the pictures pretend it is. A fixed time keeps dates and "recorded at" text the same every run. */
export const NOW = Date.UTC(2026, 11, 19, 15, 30, 0)

const MUSIC_DIR = 'C:\\Users\\Alex\\Music\\Autotape 3000'

export const TRACKS = [
  { key: 'neon-harbour', title: 'Neon Harbour', artist: 'Mira Valdez', album: 'Late Trains', durationSec: 222, hue: 12 },
  { key: 'glass-weather', title: 'Glass Weather', artist: 'Oskar Lind', album: 'Glass Weather', durationSec: 198, hue: 200 },
  { key: 'slow-dissolve', title: 'Slow Dissolve', artist: 'Hanne & the Tides', album: 'Salt Lines', durationSec: 312, hue: 165 },
  { key: 'lantern-years', title: 'Lantern Years', artist: 'Juno Park', album: 'Lantern Years', durationSec: 249, hue: 42 },
  { key: 'paper-satellites', title: 'Paper Satellites', artist: 'The Quiet Orchard', album: 'Small Hours', durationSec: 245, hue: 285 },
  { key: 'third-floor-radio', title: 'Third Floor Radio', artist: 'Kestrel Avenue', album: 'Static Bloom', durationSec: 176, hue: 335 }
]

const ART_SIZE = 300

/** A square cover: a gradient with a few shapes whose positions come from the song's key. */
function coverSvg(track) {
  // Small string hash -> three numbers in 0..1, so each cover differs but never changes between runs.
  let h = 2166136261
  for (const ch of track.key) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0
  const next = () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0
    return (h % 1000) / 1000
  }
  const a = `hsl(${track.hue} 70% 58%)`
  const b = `hsl(${(track.hue + 40) % 360} 75% 28%)`
  const ring = `hsl(${(track.hue + 180) % 360} 80% 82%)`
  const cx = 90 + next() * 120
  const cy = 90 + next() * 120
  const r = 50 + next() * 50
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${ART_SIZE}" height="${ART_SIZE}" viewBox="0 0 ${ART_SIZE} ${ART_SIZE}">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs>
  <rect width="${ART_SIZE}" height="${ART_SIZE}" fill="url(#g)"/>
  <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" fill="none" stroke="${ring}" stroke-width="10" opacity="0.85"/>
  <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.35).toFixed(1)}" fill="${ring}" opacity="0.9"/>
  <rect x="${(next() * 160).toFixed(1)}" y="${(200 + next() * 60).toFixed(1)}" width="120" height="14" rx="7" fill="${ring}" opacity="0.5"/>
</svg>`
}

/** Mono 8-bit PCM WAV of a pretend song: quiet intro, verses, louder choruses, a dip and a fade-out. */
export function makeWaveform(durationSec, sampleRate = 8000) {
  const total = Math.round(durationSec * sampleRate)
  const data = Buffer.alloc(total)
  let seed = 20261219
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 0x100000000
  }
  // [start, end, level] as shares of the song's length.
  const sections = [
    [0, 0.06, 0.25],
    [0.06, 0.28, 0.5],
    [0.28, 0.46, 0.85],
    [0.46, 0.62, 0.5],
    [0.62, 0.68, 0.2],
    [0.68, 0.9, 0.9],
    [0.9, 1, 0.45]
  ]
  let level = 0.25
  for (let i = 0; i < total; i++) {
    const t = i / total
    const section = sections.find(([s, e]) => t >= s && t < e) ?? sections[sections.length - 1]
    // Ease towards the section's level so the shape has slopes, not steps.
    level += (section[2] - level) * 0.00004
    const fade = t > 0.96 ? (1 - t) / 0.04 : 1
    // A beat every half second, plus tone and hiss, all scaled by the level.
    const beat = Math.pow(Math.max(0, Math.sin(Math.PI * 2 * 2 * t * durationSec)), 6)
    const tone = Math.sin(i * 0.05) * 0.4 + Math.sin(i * 0.013) * 0.3
    const x = (tone * 0.5 + (rand() - 0.5) * 0.7 + beat * 0.8) * level * fade
    data[i] = 128 + Math.round(127 * Math.max(-1, Math.min(1, x)))
  }
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + total, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(1, 22) // mono
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate, 28) // bytes per second: 1 byte per sample
  header.writeUInt16LE(1, 32)
  header.writeUInt16LE(8, 34)
  header.write('data', 36)
  header.writeUInt32LE(total, 40)
  return Buffer.concat([header, data])
}

const CLIP_RATE = 8000
/** What a clip covers around the reported change, as in src/shared/cutCalibration.ts (a test compares them). */
export const CLIP_BEFORE_SEC = 1
export const CLIP_AFTER_SEC = 3

/**
 * The sound around one pretend song change, 16-bit mono: the old song fades out until `endsAt`, then
 * silence, then the new song from `beginsAt`. Both are seconds after the player reported the change.
 */
export function makeCutClip({ endsAt, beginsAt, seed }) {
  const total = (CLIP_BEFORE_SEC + CLIP_AFTER_SEC) * CLIP_RATE
  const pcm = Buffer.alloc(total * 2)
  let state = seed
  const rand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
  let accent = 1
  for (let i = 0; i < total; i++) {
    // Louder and quieter by up to 24 dB every 30 ms, as notes and words are.
    if (i % (CLIP_RATE * 0.03) === 0) accent = 10 ** ((-24 * rand() * rand()) / 20)
    const sec = i / CLIP_RATE - CLIP_BEFORE_SEC
    let level = 0
    let song = sec
    if (sec < endsAt) level = 0.6 * Math.min(1, (endsAt - sec) / 1.2) ** 2
    else if (sec >= beginsAt) {
      song = sec - beginsAt
      level = 0.15 + 0.5 * Math.min(1, song / 0.8)
    }
    // A beat every half second over tone and hiss.
    const beat = Math.exp(-(((song % 0.5) + 0.5) % 0.5) * 9)
    const x = level * Math.max(0.35 * accent, beat) * (0.6 * Math.sin(i * 0.35) + 0.4 * (rand() * 2 - 1))
    pcm.writeInt16LE(Math.round(32767 * Math.max(-1, Math.min(1, x))), i * 2)
  }
  return pcm
}

/** The last song changes the calibration window shows, oldest first: each song of TRACKS running into the next. */
export function makeCutClips() {
  const changes = [
    { endsAt: 0.86, beginsAt: 1.62 },
    { endsAt: 1.02, beginsAt: 1.5 },
    { endsAt: 0.7, beginsAt: 1.44 },
    { endsAt: 0.95, beginsAt: 1.71 },
    { endsAt: 0.8, beginsAt: 1.53 }
  ]
  return changes.map((change, i) => ({
    id: i + 1,
    ranOut: true,
    at: NOW - (changes.length - i) * 240_000,
    fromTitle: TRACKS[i].title,
    toTitle: TRACKS[i + 1].title,
    sampleRate: CLIP_RATE,
    channels: 1,
    // Text, because the fixtures travel to the window's host as JSON. demoApi.cjs turns it back into bytes.
    pcmBase64: makeCutClip({ ...change, seed: 20261219 + i }).toString('base64')
  }))
}

/** Version numbers in changelog.md, newest first. */
export function changelogVersions(changelog) {
  return [...changelog.replace(/\r\n/g, '\n').matchAll(/^## \[(\d+\.\d+\.\d+)\]/gm)].map((m) => m[1])
}

/**
 * Writes the covers and the waveform into `workDir` and returns the data the capture host shows.
 * The update window uses the newest changelog entry as "what's new", the same text a real release
 * ships, so that picture follows the changelog without anyone touching it.
 */
export function writeFixtures(workDir, changelogPath) {
  const artDir = join(workDir, 'art')
  mkdirSync(artDir, { recursive: true })

  const byKey = {}
  for (const track of TRACKS) {
    const png = new Resvg(coverSvg(track), { fitTo: { mode: 'width', value: ART_SIZE } }).render().asPng()
    const artFile = join(artDir, `${track.key}.png`)
    writeFileSync(artFile, png)
    byKey[track.key] = { ...track, artFile }
  }

  const audioFile = join(workDir, 'waveform.wav')
  writeFileSync(audioFile, makeWaveform(byKey['neon-harbour'].durationSec))

  const filePathOf = (t) => `${MUSIC_DIR}\\${t.artist.replace(/&/g, 'and')}\\${t.title}.mp3`
  const entryOf = (key, n, minutesAgo, extra = {}) => {
    const t = byKey[key]
    return {
      id: `demo-${n}`,
      artist: t.artist,
      title: t.title,
      album: t.album,
      filePath: filePathOf(t),
      albumArtFile: t.artFile,
      albumArtMime: 'image/png',
      durationSec: t.durationSec,
      status: 'ok',
      startedAt: NOW - minutesAgo * 60_000,
      songDurationSec: t.durationSec,
      ...extra
    }
  }

  // Newest last: the log adds each finished song as it arrives.
  const library = [
    entryOf('lantern-years', 1, 21, { durationSec: 175, startedLateSec: 74 }),
    entryOf('slow-dissolve', 2, 16, { songDurationSec: undefined }),
    entryOf('glass-weather', 3, 12, { durationSec: 157, endedEarlySec: 41, endedBy: 'next-song' }),
    entryOf('neon-harbour', 4, 8)
  ]
  // The two songs the animation records, in order. Each is added to the list when it ends.
  const demoRecorded = [entryOf('paper-satellites', 5, 0), entryOf('third-floor-radio', 6, -245 / 60)]

  const nowPlaying = (key, positionMs) => {
    const t = byKey[key]
    return {
      artist: t.artist,
      title: t.title,
      album: t.album,
      albumArtFile: t.artFile,
      albumArtMime: 'image/png',
      sourceAppId: 'MusicPlayer.exe',
      positionMs,
      durationMs: t.durationSec * 1000,
      canSeek: true,
      isPlaying: true
    }
  }

  const changelog = readFileSync(changelogPath, 'utf-8')
  const [latest, installed] = changelogVersions(changelog)
  const notes = latest ? extractReleaseNotes(changelog, latest) : null

  return {
    now: NOW,
    outputDir: MUSIC_DIR,
    audioFile,
    trimEntryId: 'demo-4',
    cutClips: makeCutClips(),
    library,
    demoRecorded,
    nowPlaying: nowPlaying('paper-satellites', 74_000),
    nextPlaying: nowPlaying('third-floor-radio', 2_000),
    midSongPrompt: {
      title: byKey['paper-satellites'].title,
      artist: byKey['paper-satellites'].artist,
      positionMs: 74_000,
      canRestart: true
    },
    update: {
      version: latest ?? '0.0.0',
      installedVersion: installed ?? latest ?? '0.0.0',
      sizeBytes: 41_943_040,
      notes: notes ?? undefined
    }
  }
}

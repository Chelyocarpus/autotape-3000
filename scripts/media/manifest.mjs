/**
 * What the README shows, and where. This file is the single list: `pnpm media` captures every shot
 * below, and rewrites each marked block in README.md from the placements.
 *
 * To add a picture: add a shot here, add a scene for its id in host/scenes.cjs, and put a
 * `<!-- media:NAME -->` / `<!-- /media:NAME -->` pair in README.md where it belongs.
 */

/** Folder the captured files are written to, relative to the repository root. */
export const MEDIA_DIR = 'docs/media'

/** Window size the shots are taken at, in CSS pixels (the app's smallest comfortable size: its minimum height is 600). */
export const WINDOW = { width: 860, height: 600 }

/**
 * `kind: 'png'` is one still. `kind: 'gif'` is an animation made from the frames its scene records.
 * `alt` is the text a screen reader or a broken image shows, so it says what the picture shows.
 */
export const SHOTS = [
  {
    id: 'demo',
    kind: 'gif',
    file: 'demo.gif',
    alt: 'Autotape 3000 recording: pressing record, a song finishing and its row appearing in the list, then stopping'
  },
  {
    id: 'app-light',
    kind: 'png',
    file: 'app-light.png',
    alt: 'Autotape 3000 in the light theme, with saved songs listed and a song playing'
  },
  {
    id: 'app-dark',
    kind: 'png',
    file: 'app-dark.png',
    alt: 'Autotape 3000 in the dark theme, with saved songs listed and a song playing'
  },
  {
    id: 'mid-song',
    kind: 'png',
    file: 'mid-song.png',
    alt: 'The question Autotape asks when recording starts partway into a song: restart it, wait for the next one, or record from here'
  },
  {
    id: 'settings',
    kind: 'png',
    file: 'settings.png',
    alt: 'The Settings tab: output folder, format, bitrate, audio device and the other options'
  },
  {
    id: 'trim-editor',
    kind: 'png',
    file: 'trim-editor.png',
    alt: 'The trim editor: a waveform with a draggable start and end'
  },
  {
    id: 'cut-calibration',
    kind: 'png',
    file: 'cut-calibration.png',
    alt: 'The calibration window: the last five song changes as waveforms, with one line through the silence between the songs'
  },
  {
    id: 'update-prompt',
    kind: 'png',
    file: 'update-prompt.png',
    alt: 'The update window: the new version, its size, what is new and a Download button'
  }
]

/**
 * `layout: 'single'` puts the first shot on its own. `layout: 'table'` puts the shots side by side
 * under `headers`, as the light and dark pair at the top of the README is.
 */
export const PLACEMENTS = [
  { marker: 'hero', layout: 'single', shots: ['demo'] },
  { marker: 'themes', layout: 'table', headers: ['Light', 'Dark'], shots: ['app-light', 'app-dark'] },
  { marker: 'mid-song', layout: 'single', shots: ['mid-song'] },
  { marker: 'update-prompt', layout: 'single', shots: ['update-prompt'] },
  { marker: 'settings', layout: 'single', shots: ['settings'] },
  { marker: 'trim-editor', layout: 'single', shots: ['trim-editor'] },
  { marker: 'cut-calibration', layout: 'single', shots: ['cut-calibration'] }
]

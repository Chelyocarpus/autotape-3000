/**
 * What gets photographed, in order. Each scene starts from a fresh window (`ctx.load`), sets the
 * state it wants by sending the same events the real app's main process sends, and takes a still
 * (`ctx.shot(id)`) or a frame of an animation (`ctx.frame(id, holdMs)`). The ids match scripts/media/manifest.mjs.
 */

const ON_RECORD = `document.querySelector('[aria-label="Start recording"]')`
const ON_STOP = `document.querySelector('[aria-label^="Stop recording"]')`
/**
 * A value as a JavaScript string literal, for code that is built as text and run in the window.
 * JSON.stringify leaves `<`, `>`, `/` and the line separators U+2028/U+2029 as they are, which is not
 * enough once the text is pasted into code (CodeQL js/bad-code-sanitization). Those are written as
 * \uXXXX, which a literal reads back as the same character.
 */
const jsString = (value) =>
  JSON.stringify(String(value)).replace(/[<>/\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)

/** The window's visible text contains this, ignoring case (many labels are drawn in capitals). */
const hasText = (text) => `document.body.innerText.toLowerCase().includes(${jsString(text.toLowerCase())})`
const tab = (name) => `[...document.querySelectorAll('[role=tab]')].find((t) => t.textContent.trim() === ${jsString(name)})`
const button = (name) => `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${jsString(name)})`
const trimButtonOf = (title) =>
  `[...document.querySelectorAll('[data-track-row]')].find((r) => r.textContent.includes(${jsString(title)}))?.querySelector('[aria-label="Trim recording"]')`

async function runScenes(ctx) {
  const { fixtures: fx } = ctx

  /** Puts saved songs in the list the way the app does: one "recording finished" event each. */
  const saveSongs = async (entries) => {
    for (const entry of entries) ctx.emit('recorder:finished', entry)
    await ctx.waitFor(
      `document.querySelectorAll('[data-track-row]').length >= ${entries.length}`,
      'the saved songs to appear'
    )
  }

  /** Opens the calibration window from the Settings tab, where its button is further down. */
  const openCalibration = async () => {
    await ctx.waitFor(button('Calibrate cuts'), 'the calibration button')
    await ctx.evalInPage(`${button('Calibrate cuts')}.scrollIntoView({ block: 'center' })`)
    await ctx.click(button('Calibrate cuts'), 'the calibration button')
  }

  /** Where the grip of the cut line is, and how many pixels one second of the waveforms takes. */
  const cutLine = () =>
    ctx.evalInPage(`(() => {
      const grip = document.querySelector('[role=slider]').firstElementChild.nextElementSibling.getBoundingClientRect()
      const seconds = [...document.querySelectorAll('span')].filter((s) => /^\\+[12] s$/.test(s.textContent))
      const [one, two] = seconds.map((s) => { const b = s.getBoundingClientRect(); return b.x + b.width / 2 })
      return { x: grip.x + grip.width / 2, y: grip.y + grip.height / 2, pxPerSec: two - one }
    })()`)

  /** Drags the cut line sideways with the mouse, slow at both ends; `onStep` runs after each move. */
  const dragCut = async (from, toX, onStep = async () => {}) => {
    const STEPS = 14
    await ctx.mouse('mousePressed', from.x, from.y, { button: 'left', buttons: 1, clickCount: 1 })
    for (let i = 1; i <= STEPS; i++) {
      const x = from.x + (toX - from.x) * (0.5 - Math.cos((i / STEPS) * Math.PI) / 2)
      await ctx.mouse('mouseMoved', x, from.y, { button: 'left', buttons: 1 })
      await onStep(x)
    }
    await ctx.mouse('mouseReleased', toX, from.y, { button: 'left', clickCount: 1 })
  }

  // The two themes, with a song playing and four saved songs showing each kind of mark.
  for (const theme of ['light', 'dark']) {
    await ctx.load(theme)
    await saveSongs(fx.library)
    await ctx.shot(`app-${theme}`)
  }

  // The question asked when recording starts partway into a song.
  await ctx.load('light')
  await saveSongs(fx.library)
  await ctx.click(ON_RECORD, 'the record button')
  await ctx.waitFor(ON_STOP, 'recording to start')
  ctx.emit('recorder:phase', { phase: 'choosing', prompt: fx.midSongPrompt })
  await ctx.waitFor(hasText('Restart this song'), 'the mid-song question')
  await ctx.shot('mid-song')

  // The update window, filled from the newest changelog entry.
  await ctx.load('light')
  await saveSongs(fx.library)
  ctx.emit('update:state', {
    kind: 'available',
    version: fx.update.version,
    sizeBytes: fx.update.sizeBytes,
    notes: fx.update.notes
  })
  await ctx.waitFor(`document.querySelector('[role=dialog]')`, 'the update window')
  await ctx.shot('update-prompt')

  // Settings.
  await ctx.load('light')
  await saveSongs(fx.library)
  await ctx.click(tab('Settings'), 'the Settings tab')
  await ctx.waitFor(hasText('Audio device'), 'the Settings tab')
  await ctx.shot('settings')

  // The trim editor, on a song whose waveform the host serves.
  await ctx.load('light')
  await saveSongs(fx.library)
  await ctx.click(trimButtonOf('Neon Harbour'), 'the trim button')
  // The length text shows at once, from the saved entry. The canvas only exists once the audio is decoded.
  await ctx.waitFor(`document.querySelector('[role=dialog] canvas') && ${hasText('total: 3:42')}`, 'the waveform to load')
  await ctx.shot('trim-editor')

  // The calibration window, on made-up song changes: the line is dragged out of the music into the silence.
  await ctx.load('light')
  await saveSongs(fx.library)
  await ctx.click(tab('Settings'), 'the Settings tab')
  await openCalibration()
  await ctx.waitFor(hasText('in silence in all 5'), 'the song changes to load')
  // A cut that is too early, saved the way a user would, so the window opens with it.
  const goodCut = await cutLine()
  await dragCut(goodCut, goodCut.x - 0.8 * goodCut.pxPerSec)
  await ctx.waitFor(hasText('cuts into sound in 5 of 5'), 'the line to be in the music')
  await ctx.click(button('Save'), 'the save button')
  await ctx.waitFor(`!document.querySelector('[role=slider]')`, 'the calibration window to close')
  await openCalibration()
  await ctx.waitFor(hasText('cuts into sound in 5 of 5'), 'the early cut to load')

  const earlyCut = await cutLine()
  await ctx.showPointer(earlyCut.x + 70, earlyCut.y + 60)
  await ctx.frame('cut-calibration', 1700)
  await ctx.showPointer(earlyCut.x, earlyCut.y)
  await ctx.frame('cut-calibration', 450)
  await dragCut(earlyCut, goodCut.x, async (x) => {
    await ctx.showPointer(x, earlyCut.y)
    await ctx.frame('cut-calibration', 80)
  })
  await ctx.waitFor(hasText('in silence in all 5'), 'the line to be in the silence')
  await ctx.frame('cut-calibration', 700)
  await ctx.showPointer(goodCut.x + 60, goodCut.y + 60)
  await ctx.frame('cut-calibration', 2600)

  /** The next answer to "where is the song": this far in, all of it recorded. */
  const playing = (ms, entry) =>
    ctx.emit('demo:playback', { positionMs: ms, recording: { entryId: entry.id, recordedMs: ms, startedLateMs: 0 } })

  // The animation: record, a song ends and its row appears, stop after the next song.
  const [first, second] = fx.demoRecorded
  await ctx.load('light')
  await saveSongs([fx.library[0], fx.library[3]])
  ctx.emit('demo:playback', { positionMs: 0 })
  await ctx.waitFor(hasText('0:00'), 'the timeline to go to the start')
  await ctx.frame('demo', 1800)

  await ctx.click(ON_RECORD, 'the record button')
  playing(0, first)
  ctx.emit('recorder:started', fx.nowPlaying)
  await ctx.waitFor(`${ON_STOP}`, 'recording to start')
  await ctx.frame('demo', 1200)

  playing(120_000, first)
  await ctx.advance(120_000)
  await ctx.frame('demo', 1200)

  // The song ends: it is saved, and the player moves on to the next one.
  await ctx.advance(125_000)
  ctx.emit('recorder:finished', first)
  ctx.emit('gsmtc:track-changed', fx.nextPlaying)
  playing(0, second)
  ctx.emit('recorder:started', fx.nextPlaying)
  await ctx.waitFor(`document.querySelectorAll('[data-track-row]').length >= 3`, 'the new song to be listed')
  await ctx.frame('demo', 2200)

  playing(20_000, second)
  await ctx.advance(20_000)
  await ctx.frame('demo', 1000)

  // One click on stop waits for the song to end; the song then saves and recording is off.
  await ctx.click(ON_STOP, 'the stop button')
  await ctx.frame('demo', 1600)

  ctx.emit('demo:playback', { positionMs: 176_000, recording: null })
  await ctx.advance(156_000)
  ctx.emit('recorder:finished', second)
  ctx.emit('recorder:ended')
  await ctx.waitFor(`document.querySelectorAll('[data-track-row]').length >= 4`, 'the last song to be listed')
  await ctx.waitFor(`${ON_RECORD}`, 'recording to be off')
  await ctx.frame('demo', 3000)
}

module.exports = { runScenes, jsString, tab, button, trimButtonOf }

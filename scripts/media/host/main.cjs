/**
 * The capture host: a small Electron program (not the app) that opens the app's built window
 * against the stand-in API in demoApi.cjs, plays the scenes in scenes.cjs, and saves what the
 * window looks like. It reads and writes only the folders it is given and never touches the user's
 * real settings, recordings or devices.
 *
 * Started by scripts/media/capture.mjs with:
 *   AUTOTAPE_MEDIA_WORK      folder with fixtures.json, the covers and the waveform (read)
 *   AUTOTAPE_MEDIA_OUT       folder to write the raw PNG captures and result.json to
 *   AUTOTAPE_MEDIA_RENDERER  path to out/renderer/index.html, the built window
 *   AUTOTAPE_MEDIA_WIDTH / _HEIGHT / _SCALE   window size in CSS pixels, and pixel density
 */
const { app, BrowserWindow, ipcMain, net, protocol } = require('electron')
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const { join, resolve, sep } = require('node:path')
const { pathToFileURL } = require('node:url')
const { runScenes } = require('./scenes.cjs')

const WORK = process.env.AUTOTAPE_MEDIA_WORK
const OUT = process.env.AUTOTAPE_MEDIA_OUT
const RENDERER = process.env.AUTOTAPE_MEDIA_RENDERER
const WIDTH = Number(process.env.AUTOTAPE_MEDIA_WIDTH)
const HEIGHT = Number(process.env.AUTOTAPE_MEDIA_HEIGHT)
const SCALE = Number(process.env.AUTOTAPE_MEDIA_SCALE)

for (const [name, value] of Object.entries({ WORK, OUT, RENDERER, WIDTH, HEIGHT, SCALE })) {
  if (!value) throw new Error(`The capture host needs AUTOTAPE_MEDIA_${name}`)
}

// The same pixels on every machine and every run: one language, the standard colour space instead of
// this screen's profile, grey text smoothing instead of the screen's sub-pixel layout, and drawing by
// the CPU, because GPUs round soft shadows and gradients differently from run to run (by one level).
app.disableHardwareAcceleration()
app.commandLine.appendSwitch('lang', 'en-US')
app.commandLine.appendSwitch('force-color-profile', 'srgb')
app.commandLine.appendSwitch('disable-lcd-text')
// Nothing here should be slowed down because the window is hidden or behind another.
// Chromium stops drawing frames for a window it judges to be covered (this one is see-through and never
// focused), and then requestAnimationFrame never fires. That stalled about one run in fifteen.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('disable-background-timer-throttling')
app.setPath('userData', join(WORK, 'user-data'))

protocol.registerSchemesAsPrivileged([
  { scheme: 'autotape-art', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
  { scheme: 'autotape-audio', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }
])

const fixtures = JSON.parse(readFileSync(join(WORK, 'fixtures.json'), 'utf-8'))

/** What the window draws as its title bar buttons: the app's own colour pairs (src/main/index.ts). */
const CAPTION_SYMBOL = { light: '#664f42', dark: '#b7a28f' }
const CAPTION_BG = { light: '#f3ebe2', dark: '#120d0a' }

/** The window or the page did not answer in time. Exits with code 2, which capture.mjs answers by trying once more. */
class Stall extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const startedAt = Date.now()
/** Every step logs, so a run that goes quiet for STALL_MS has stalled; a slow machine that keeps moving has not. */
const STALL_MS = 45_000
let stallTimer = null
const log = (...args) => {
  console.log(`[media:host +${((Date.now() - startedAt) / 1000).toFixed(1)}s]`, ...args)
  if (stallTimer) {
    clearTimeout(stallTimer)
    stallTimer = setTimeout(onStall, STALL_MS)
  }
}
function onStall() {
  console.error(`[media] No progress for ${STALL_MS / 1000} seconds`)
  app.exit(2)
}
/** Starts the inactivity timer; log() keeps pushing it back. */
function armStallTimer() {
  stallTimer = setTimeout(onStall, STALL_MS)
}

/** Files the window asked for that the host could not serve. A picture with a missing cover must not be published. */
const missingAssets = []

/**
 * Serves a file for the app's two custom schemes, but only from the covers folder: the window never
 * needs anything else, and the browser profile lives next to it in the work folder.
 */
function handleScheme(scheme) {
  const root = resolve(WORK, 'art').toLowerCase() + sep
  protocol.handle(scheme, (request) => {
    const path = new URL(request.url).searchParams.get('path')
    if (!path || !resolve(path).toLowerCase().startsWith(root)) return new Response('Forbidden', { status: 403 })
    if (!existsSync(path)) {
      missingAssets.push(path)
      return new Response('Not found', { status: 404 })
    }
    return net.fetch(pathToFileURL(path).toString())
  })
}

async function main() {
  mkdirSync(OUT, { recursive: true })
  handleScheme('autotape-art')
  handleScheme('autotape-audio')

  let theme = 'light'
  ipcMain.on('demo:fixtures', (event) => {
    event.returnValue = fixtures
  })
  ipcMain.on('demo:theme', (event) => {
    event.returnValue = theme
  })
  ipcMain.handle('demo:read-audio', () => readFileSync(fixtures.audioFile))

  const win = new BrowserWindow({
    // The size here does not decide the picture: the page is given a fixed size below (the window
    // can be clamped to a small screen, the emulated page can not).
    width: WIDTH,
    height: HEIGHT,
    useContentSize: true,
    // Shown but fully see-through, with no taskbar button, focus or mouse: a hidden window draws no
    // frames, so a screenshot of it never returns. Pictures come from the page's own pixels, so
    // nothing is visible on the user's screen and nothing they do reaches this window.
    show: true,
    opacity: 0,
    focusable: false,
    skipTaskbar: true,
    // The same title bar setup as the app, so the layout (room kept for the window buttons) matches.
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: CAPTION_BG.light, symbolColor: CAPTION_SYMBOL.light, height: 32 },
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      // The preload loads demoApi.cjs, which a sandboxed preload can't. The page itself stays isolated:
      // it only ever sees what contextBridge exposes, and this host loads nothing but the app's own build.
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  })
  win.setIgnoreMouseEvents(true)
  const wc = win.webContents

  /** A DevTools-protocol call that fails with its name instead of waiting forever if the page never answers. */
  const cdp = (method, params) =>
    Promise.race([
      wc.debugger.sendCommand(method, params),
      new Promise((_, reject) => setTimeout(() => reject(new Stall(`${method} got no answer in 20 s`)), 20_000))
    ])

  // The same time zone, language, page size and pixel density whatever machine this runs on. The page
  // must exist first: the emulation commands wait forever on a window that has loaded nothing yet.
  log('starting')
  await win.loadURL('about:blank')
  log('blank page loaded')
  wc.debugger.attach('1.3')
  await cdp('Emulation.setDeviceMetricsOverride', {
    width: WIDTH,
    height: HEIGHT,
    deviceScaleFactor: SCALE,
    mobile: false
  })
  await cdp('Emulation.setTimezoneOverride', { timezoneId: 'UTC' })
  await cdp('Emulation.setLocaleOverride', { locale: 'en-US' })

  /**
   * Runs code in the page. executeJavaScript never answers if the page was replaced while the call was
   * in flight (a reload just finishing), which once stalled a whole run, so every call has a time limit.
   */
  const evalInPage = (code, limitMs = 15_000) =>
    Promise.race([
      wc.executeJavaScript(code, true),
      new Promise((_, reject) => setTimeout(() => reject(new Stall('The page gave no answer in time')), limitMs))
    ])

  async function waitFor(expr, what, timeoutMs = 10_000) {
    log(`wait for ${what}`)
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      // A call that gets no answer or fails (the page is still loading) just means: not yet.
      const ready = await evalInPage(`Boolean(${expr})`, 2_000).catch(() => false)
      if (ready) return
      await sleep(50)
    }
    throw new Stall(`Timed out waiting for ${what}`)
  }

  /** Waits until fonts, images and two frames are done, so a picture is never taken mid-paint. */
  async function settle() {
    await evalInPage(`(async () => {
      await document.fonts.ready
      await Promise.all([...document.images].map((i) => (i.decode ? i.decode().catch(() => {}) : null)))
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    })()`)
    await sleep(120)
  }

  /**
   * Loads the app fresh in a theme, past the first-run wizard, with nothing remembered from before.
   * Animations are cut to zero length so every picture shows a finished state, not a frame of a fade.
   */
  async function load(nextTheme) {
    theme = nextTheme
    log(`load ${nextTheme}`)
    await win.loadFile(RENDERER)
    await evalInPage(`(() => {
      localStorage.clear()
      localStorage.setItem('autotape-theme', ${JSON.stringify(nextTheme)})
      localStorage.setItem('autotape-onboarding-done', '1')
    })()`)
    await win.loadFile(RENDERER)
    await waitFor(`document.querySelector('main') && document.querySelector('[role=tab]')`, 'the window to render')
    await wc.insertCSS(
      `*, *::before, *::after { animation-duration: 0s !important; animation-delay: 0s !important;
         animation-iteration-count: 1 !important; transition: none !important; caret-color: transparent !important; }
       /* The app sizes its title bar to the space left of the window buttons; pin that to this picture's width. */
       .app-titlebar { width: ${WIDTH - 138}px !important; }`
    )
    // The native title bar buttons are drawn by Windows outside the page, so a capture can't see them.
    // This puts the same three glyphs where they sit, so the picture looks like the real window.
    await evalInPage(`(() => {
      const SVG = 'http://www.w3.org/2000/svg'
      const bar = document.createElement('div')
      bar.setAttribute('aria-hidden', 'true')
      bar.style.cssText = 'position:fixed;top:0;right:0;width:138px;height:32px;display:flex;z-index:2147483647;pointer-events:none;color:${CAPTION_SYMBOL[nextTheme]}'
      const glyph = (shape, attrs) => {
        const cell = document.createElement('span')
        cell.style.cssText = 'width:46px;height:32px;display:grid;place-items:center'
        const svg = document.createElementNS(SVG, 'svg')
        for (const [k, v] of Object.entries({ width: 10, height: 10, viewBox: '0 0 10 10', fill: 'none', stroke: 'currentColor', 'stroke-width': 1 })) svg.setAttribute(k, v)
        const part = document.createElementNS(SVG, shape)
        for (const [k, v] of Object.entries(attrs)) part.setAttribute(k, v)
        svg.appendChild(part)
        cell.appendChild(svg)
        bar.appendChild(cell)
      }
      glyph('path', { d: 'M0 5.5h10' })
      glyph('rect', { x: 0.5, y: 0.5, width: 9, height: 9 })
      glyph('path', { d: 'M0 0l10 10M10 0L0 10' })
      document.body.appendChild(bar)
    })()`)
    await settle()
  }

  function emit(channel, payload) {
    wc.send('demo:emit', channel, payload)
  }

  /** A mouse event sent through the page's own input path (CDP), so it lands where the page is, not where the window is. */
  const mouse = (type, x, y, extra = {}) => cdp('Input.dispatchMouseEvent', { type, x, y, ...extra })

  /** A real mouse click at the middle of the element `expr` finds (Radix tabs react to mouse-down, not to .click()). */
  async function click(expr, what) {
    log(`click ${what}`)
    const point = await evalInPage(`(() => {
      const el = ${expr}
      if (!el) return null
      const b = el.getBoundingClientRect()
      return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) }
    })()`)
    if (!point) throw new Error(`Nothing to click for ${what}`)
    await mouse('mouseMoved', point.x, point.y)
    await mouse('mousePressed', point.x, point.y, { button: 'left', clickCount: 1 })
    await mouse('mouseReleased', point.x, point.y, { button: 'left', clickCount: 1 })
    await sleep(150)
    // Away from everything, so no hover glow or tooltip ends up in the picture.
    await mouse('mouseMoved', 4, 4)
    await sleep(80)
  }

  /** Draws a mouse pointer at a point of the page: a capture never contains the real one, and a drag is hard to follow without it. */
  async function showPointer(x, y) {
    await evalInPage(`(() => {
      let pointer = document.getElementById('demo-pointer')
      if (!pointer) {
        pointer = document.createElement('div')
        pointer.id = 'demo-pointer'
        pointer.setAttribute('aria-hidden', 'true')
        pointer.style.cssText = 'position:fixed;width:18px;height:24px;z-index:2147483647;pointer-events:none'
        pointer.innerHTML = '<svg width="18" height="24" viewBox="0 0 18 24"><path d="M1 1v18l4.6-4.3 3 7 3-1.3-3-6.8H15z" fill="#fff" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/></svg>'
        document.body.appendChild(pointer)
      }
      pointer.style.left = '${Number(x)}px'
      pointer.style.top = '${Number(y)}px'
    })()`)
  }

  /** Moves the page's clock forward and waits for the one-second recording timer to notice. */
  async function advance(ms) {
    await evalInPage(`window.__demoClock.now += ${Number(ms)}`)
    await sleep(1150)
  }

  const shots = []
  const frames = []

  /** Saves what the window shows now, checking it is the size the README expects. */
  async function capture(file) {
    log(`capture ${file}`)
    await settle()
    await evalInPage('document.activeElement && document.activeElement.blur && document.activeElement.blur()')
    const { data } = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
    const png = Buffer.from(data, 'base64')
    // The PNG header holds the size (bytes 16-23): a picture of the wrong size must never reach the README.
    const width = png.readUInt32BE(16)
    const height = png.readUInt32BE(20)
    if (width !== WIDTH * SCALE || height !== HEIGHT * SCALE) {
      throw new Error(`${file}: captured ${width}x${height}, expected ${WIDTH * SCALE}x${HEIGHT * SCALE}`)
    }
    writeFileSync(join(OUT, file), png)
    return file
  }

  const ctx = {
    fixtures,
    load,
    emit,
    click,
    advance,
    sleep,
    waitFor,
    evalInPage,
    mouse,
    showPointer,
    /** One still picture, named for its entry in the manifest. */
    async shot(id) {
      shots.push({ id, file: await capture(`${id}.png`) })
    },
    /** One frame of the animation with this id in the manifest, shown for `ms` milliseconds. */
    async frame(id, ms) {
      const count = frames.filter((f) => f.id === id).length + 1
      const file = await capture(`${id}-${String(count).padStart(2, '0')}.png`)
      frames.push({ id, file, ms })
    }
  }

  await runScenes(ctx)
  if (missingAssets.length) throw new Error(`The window asked for files that do not exist: ${[...new Set(missingAssets)].join(', ')}`)

  writeFileSync(join(OUT, 'result.json'), JSON.stringify({ shots, frames }, null, 2))
}

// A stuck window must not hang a build or a CI job: see STALL_MS above.
armStallTimer()

app
  .whenReady()
  .then(main)
  .then(() => {
    if (stallTimer) clearTimeout(stallTimer)
    app.exit(0)
  })
  .catch((err) => {
    console.error('[media] Capture failed:', err && err.stack ? err.stack : err)
    app.exit(err instanceof Stall ? 2 : 1)
  })

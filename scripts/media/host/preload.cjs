/**
 * Preload of the capture host's window: it puts the stand-in API (demoApi.cjs) where the real
 * preload would put the real one, and starts the page's clock at a fixed moment.
 */
const { contextBridge, ipcRenderer } = require('electron')
const { createDemoApi } = require('./demoApi.cjs')

const fixtures = ipcRenderer.sendSync('demo:fixtures')
const { api, emit } = createDemoApi({
  fixtures,
  readAudio: () => ipcRenderer.invoke('demo:read-audio'),
  theme: ipcRenderer.sendSync('demo:theme')
})

// The host plays the main process: it sends events and this relays them to the window's listeners.
ipcRenderer.on('demo:emit', (_event, channel, payload) => emit(channel, payload))

contextBridge.exposeInMainWorld('electronAPI', api)

// Runs in the page's own world before the app's scripts. With Date fixed (only Date; timers and
// performance.now still run), the recording timer and every "recorded at" text show the same on every run; the host moves it with
// window.__demoClock.now += ms.
contextBridge.executeInMainWorld({
  func: (start) => {
    const RealDate = Date
    const clock = { now: start }
    class FakeDate extends RealDate {
      constructor(...args) {
        if (args.length === 0) super(clock.now)
        else super(...args)
      }
      static now() {
        return clock.now
      }
    }
    window.Date = FakeDate
    window.__demoClock = clock
  },
  args: [fixtures.now]
})

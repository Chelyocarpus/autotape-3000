import { logWarn } from './log'

/** Longer than the two minutes after which a hung ffmpeg is stopped, so that its recording can usually be put aside. */
export const QUIT_WAIT_MS = 150_000
const CHECK_EVERY_MS = 100

/**
 * Stop recording and wait until everything that is being written is done, so that the app can quit.
 * Returns false when it gave up waiting; the caller must then see to the recordings that are not saved.
 *
 * Robustness / pitfalls guarded against:
 * - A song lost because the window was closed while an earlier one was still being saved: `stop` waits only for
 *   the current song, `isBusy` tells about all of them, and about a trim.
 * - An app without a window that never ends: the whole wait, `stop` included, is over after `limitMs`.
 * - A stop that fails: logged, and the saves that run are still waited for.
 */
export async function finishBeforeQuit(stop: () => Promise<void>, isBusy: () => boolean, limitMs = QUIT_WAIT_MS): Promise<boolean> {
  const until = Date.now() + limitMs
  let stopping = true
  stop()
    .catch((err) => logWarn('[App] stopping before quitting failed', err))
    .finally(() => { stopping = false })
  // The first check comes after the stop had a chance to finish.
  do {
    await new Promise((resolve) => setTimeout(resolve, CHECK_EVERY_MS))
    if (!stopping && !isBusy()) return true
  } while (Date.now() < until)
  logWarn('[App] quitting although a song is still being saved: it took too long')
  return false
}

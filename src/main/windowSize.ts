/**
 * Smallest window the app wants. The height is what the left sidebar needs to show Now
 * Playing (art, title, artist, album) and the full-size record button with everything under
 * it: measured at 567px for the cassette and 576px for the vinyl, rounded up for margin.
 * The sidebar has no shrunken layout any more, so below this its bottom would be cut off.
 */
export const MIN_WINDOW_WIDTH = 720
export const MIN_WINDOW_HEIGHT = 600
/** Never go below the app's old minimum, even on a screen that reports a tiny usable area. */
export const FLOOR_WINDOW_HEIGHT = 480

export interface FittedWindowSize {
  width: number
  height: number
  minWidth: number
  minHeight: number
}

const usable = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0

/**
 * The size and minimum size to open the window with, from a saved size and the usable area
 * (screen minus taskbar) of the display it opens on.
 *
 * Robustness / pitfalls guarded against:
 * - A screen shorter than the 600px minimum (e.g. 1080p at 175% scaling is ~569px tall above
 *   the taskbar): the minimum becomes that usable height, so the window can't be forced under
 *   the taskbar. It never drops below FLOOR_WINDOW_HEIGHT, however small the reported area.
 * - A size saved before the minimum was raised (or edited by hand) is below the minimum: it is
 *   raised to the minimum, so the sidebar isn't cut off on the next launch.
 * - A saved size larger than the screen (a hand-edited 99999, or a size saved on a bigger
 *   monitor): it is capped to the usable area.
 * - Missing, non-numeric, non-finite or non-positive values in the saved file or the display
 *   info: the fallback size, or the plain minimums, are used instead.
 */
export function fitWindowSize(
  width: unknown,
  height: unknown,
  fallback: { width: number; height: number },
  workArea: { width: number; height: number } | null
): FittedWindowSize {
  const areaW = usable(workArea?.width) ? Math.round(workArea.width) : Infinity
  const areaH = usable(workArea?.height) ? Math.round(workArea.height) : Infinity
  const minWidth = MIN_WINDOW_WIDTH
  const minHeight = Math.max(FLOOR_WINDOW_HEIGHT, Math.min(MIN_WINDOW_HEIGHT, areaH))
  const w = usable(width) ? Math.round(width) : fallback.width
  const h = usable(height) ? Math.round(height) : fallback.height
  return {
    width: Math.min(Math.max(minWidth, w), Math.max(minWidth, areaW)),
    height: Math.min(Math.max(minHeight, h), Math.max(minHeight, areaH)),
    minWidth,
    minHeight
  }
}

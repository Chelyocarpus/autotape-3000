import { release } from 'os'
import { join } from 'path'
import { app } from 'electron'

/** The first Windows build for which Microsoft documents recording a single program. Windows 10 is older. */
const FIRST_PLAYER_CAPTURE_BUILD = 20348

/** GsmtcHelper.exe: reads what the players report, and records one of them (`--capture`). */
export function helperPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'gsmtc-helper', 'GsmtcHelper.exe')
    : join(__dirname, '..', '..', 'resources', 'gsmtc-helper', 'GsmtcHelper.exe')
}

/** Whether this Windows can record a single program. `osRelease` is like "10.0.26220". */
export function canCapturePlayer(osRelease: string = release()): boolean {
  return Number(osRelease.split('.')[2]) >= FIRST_PLAYER_CAPTURE_BUILD
}

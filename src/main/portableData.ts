import { join } from 'path'
import { isAbsoluteWindowsPath } from '../shared/paths'

/** Folder created in the portable folder. Holds settings, window state, theme, logs and browser data. */
export const PORTABLE_DATA_DIR_NAME = 'Autotape3000-data'

/** The three filesystem calls the check needs, so tests can make any of them fail. */
export interface PortableDataFs {
  mkdirSync: (dir: string, options: { recursive: true }) => unknown
  writeFileSync: (file: string, data: string) => void
  unlinkSync: (file: string) => void
}

export type PortableDataResult =
  /** Not the portable build (no launcher variable): keep Electron's default data folder. */
  | { kind: 'not-portable' }
  /** Portable build and the folder next to the exe is writable: store data there. */
  | { kind: 'portable'; dir: string }
  /** Portable build, but the folder can't be used: keep the default folder and say why. */
  | { kind: 'fallback'; reason: string }

/**
 * Decide where the portable build keeps its data. `PORTABLE_EXECUTABLE_DIR` is the folder of the
 * portable download (the one with Update.exe; main/index.ts takes it from Velopack). The app itself
 * runs from its `current` subfolder, which an update replaces, so anything written beside the
 * running code would be lost.
 *
 * Robustness / pitfalls guarded against:
 * - Unusable launcher value (empty, relative, control characters, not a drive or UNC path): the
 *   data folder would resolve against the current directory, which is not where the exe is. The
 *   value is checked with isAbsoluteWindowsPath and anything else falls back to the default folder.
 * - Read-only location (CD, locked-down share, Program Files): settings would fail to save on every
 *   change. The folder is created and a probe file written and removed up front; if any step
 *   throws, the result is `fallback` and the caller keeps the default folder, so saving still works.
 * - Stale preconditions: "the directory exists" is not "I can write to it" (permissions, read-only
 *   media), so writability is proven by an actual write rather than by an existence or access check.
 * - Leftovers: the probe file is removed in `finally`. A failed removal does not change the verdict,
 *   because the write already proved the folder is usable.
 * - Two instances probing at once: the probe name includes the process id, so one instance cannot
 *   delete the other's probe and make its check fail.
 * - Reporting: the outcome is a value, never a thrown error, so a startup check can't crash startup.
 */
export function resolvePortableDataDir(
  env: Record<string, string | undefined>,
  fs: PortableDataFs,
  pid: number
): PortableDataResult {
  const exeDir = env.PORTABLE_EXECUTABLE_DIR
  if (exeDir === undefined || exeDir.trim() === '') return { kind: 'not-portable' }
  if (!isAbsoluteWindowsPath(exeDir)) {
    return { kind: 'fallback', reason: 'PORTABLE_EXECUTABLE_DIR is not an absolute path' }
  }

  const dir = join(exeDir, PORTABLE_DATA_DIR_NAME)
  const probe = join(dir, `.write-test-${pid}`)
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(probe, 'ok')
  } catch (err) {
    return { kind: 'fallback', reason: `cannot write to ${dir}: ${err instanceof Error ? err.message : String(err)}` }
  } finally {
    try {
      fs.unlinkSync(probe)
    } catch {
      // Nothing to clean up if the write never happened, and a stuck probe file is harmless.
    }
  }
  return { kind: 'portable', dir }
}

import { execFile } from 'child_process'

/**
 * Run ffmpeg and hand back everything it printed (stdout and stderr together), whether or not it
 * exited cleanly. For probes, where ffmpeg exits with an error (no output file given) but still
 * prints the information we want. Never rejects; times out after 8 s.
 */
export function runFfmpegAsync(binary: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(binary, args, { windowsHide: true, timeout: 8_000 }, (_err, stdout, stderr) => {
      resolve(`${stdout ?? ''}\n${stderr ?? ''}`)
    })
  })
}

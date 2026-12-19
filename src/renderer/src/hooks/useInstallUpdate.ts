import { useRef, useState } from 'react'

/**
 * "Restart to update": asks the main process to install the downloaded update, and says why nothing
 * happened when it could not. Shared by Settings and the update prompt, so both behave the same.
 *
 * Robustness / pitfalls guarded against:
 * - A second click before the answer arrives: the ref blocks it at once (state would still show the
 *   old value until the next render), and `busy` disables the button so the click is seen as taken.
 * - A rejected call (the main process threw): shown as a note, and `busy` is cleared in `finally`
 *   so the button never stays stuck.
 * - A stale note from the last attempt: cleared when a new attempt starts.
 */
export function useInstallUpdate(): { install: () => Promise<void>; busy: boolean; note: string | null } {
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)

  async function install(): Promise<void> {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setNote(null)
    try {
      const result = await window.electronAPI.installUpdate()
      if (result === 'busy') setNote('Stop recording and wait for saving to finish, then try again.')
      else if (result === 'not-ready') setNote('The update isn’t ready yet.')
    } catch {
      setNote('Couldn’t start the update. Try again.')
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  return { install, busy, note }
}

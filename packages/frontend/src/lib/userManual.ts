// Help ▸ User manual (#80): opens the FlowNote Guide PDF that ships with the
// app, through the shell. Shared by the Help tab and the About dialog.
import { useState } from 'react'
import { getIPCAdapter } from '../store/notebookStore'

/** Shown when there's no backend at all (browser-only dev mode). */
export const USER_MANUAL_NO_BACKEND = "The user manual isn't installed with this copy of FlowNote."

/** Opens the user manual; `error` is a readable message when that failed. */
export function useOpenUserManual(): { open: () => Promise<void>; error: string | null } {
  const [error, setError] = useState<string | null>(null)
  async function open() {
    setError(null)
    const ipc = getIPCAdapter()
    if (!ipc) {
      setError(USER_MANUAL_NO_BACKEND)
      return
    }
    try {
      await ipc.openUserManual()
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : String(e))
    }
  }
  return { open, error }
}

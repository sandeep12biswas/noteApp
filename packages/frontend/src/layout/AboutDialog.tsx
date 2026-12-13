// Help ▸ About FlowNote (#79): the running app's name, version and OS. The
// version comes from the shell (IPCAdapter.getAppInfo), so it always matches
// the build; without a backend (browser-only dev mode) it says so instead.
import { useEffect, useRef, useState } from 'react'
import type { AppInfo, AppPlatform } from '@flownote/ipc-adapter'
import iconUrl from '../assets/flownote-icon.svg'
import { useOpenUserManual } from '../lib/userManual'
import { getIPCAdapter } from '../store/notebookStore'

const PLATFORM_NAMES: Record<AppPlatform, string> = { linux: 'Linux', windows: 'Windows', macos: 'macOS' }

type Loaded = { state: 'loading' } | { state: 'known'; info: AppInfo } | { state: 'unknown' }

/** The text Copy puts on the clipboard, e.g. `FlowNote 1.0.0 (Linux)` — what a bug report needs. */
export function aboutText(info: AppInfo): string {
  return `FlowNote ${info.version} (${PLATFORM_NAMES[info.platform] ?? info.platform})`
}

export function AboutDialog({ onClose }: { onClose: () => void }) {
  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' })
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const manual = useOpenUserManual()

  useEffect(() => {
    closeRef.current?.focus()
    const ipc = getIPCAdapter()
    if (!ipc) {
      setLoaded({ state: 'unknown' })
      return
    }
    let live = true
    ipc.getAppInfo().then(
      (info) => live && setLoaded({ state: 'known', info }),
      () => live && setLoaded({ state: 'unknown' }),
    )
    return () => {
      live = false
    }
  }, [])

  async function copy() {
    if (loaded.state !== 'known') return
    try {
      await navigator.clipboard.writeText(aboutText(loaded.info))
      setCopied('yes')
    } catch {
      setCopied('failed')
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        role="dialog"
        aria-labelledby="about-flownote-title"
        aria-modal="true"
        className="flex w-[340px] flex-col items-center gap-3 rounded-dialog border border-gray-200 bg-white p-5 text-center text-sm shadow-xl dark:border-gray-700 dark:bg-gray-900"
        onKeyDown={(e) => e.key === 'Escape' && onClose()}
      >
        <img src={iconUrl} alt="" className="h-14 w-14" />
        <h2 id="about-flownote-title" className="text-base font-semibold">
          About FlowNote
        </h2>
        <div aria-live="polite" className="flex flex-col gap-0.5">
          {loaded.state === 'loading' ? (
            <p className="text-gray-500">Loading…</p>
          ) : loaded.state === 'known' ? (
            <>
              <p className="font-medium" data-testid="about-version">
                Version {loaded.info.version}
              </p>
              <p className="text-xs text-gray-500 dark:text-gray-400" data-testid="about-platform">
                {PLATFORM_NAMES[loaded.info.platform] ?? loaded.info.platform}
              </p>
            </>
          ) : (
            <p className="font-medium" data-testid="about-version">
              Version unknown
            </p>
          )}
        </div>
        <p className="text-xs text-gray-500 dark:text-gray-400">A canvas note-taking app: click anywhere on the page and start writing.</p>
        <button
          type="button"
          onClick={() => void manual.open()}
          className="text-xs font-medium text-lavender-700 underline underline-offset-2 hover:text-lavender-800 dark:text-lavender-300 dark:hover:text-lavender-200"
        >
          User manual
        </button>
        {manual.error && (
          <p role="alert" className="text-xs text-red-600 dark:text-red-400">
            {manual.error}
          </p>
        )}
        <div className="mt-1 flex items-center gap-2">
          <button
            type="button"
            onClick={() => void copy()}
            disabled={loaded.state !== 'known'}
            className="rounded-control border border-gray-300 px-3 py-1 text-xs hover:bg-gray-100 disabled:opacity-40 dark:border-gray-600 dark:hover:bg-gray-800"
          >
            Copy
          </button>
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            className="rounded-control bg-lavender-600 px-3 py-1 text-xs font-medium text-white hover:bg-lavender-700"
          >
            Close
          </button>
        </div>
        {copied && (
          <p role="status" className="text-xs text-gray-500 dark:text-gray-400">
            {copied === 'yes' ? 'Copied to the clipboard' : "Couldn't copy to the clipboard"}
          </p>
        )}
      </div>
    </div>
  )
}

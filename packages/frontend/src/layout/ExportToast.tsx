// The outcome of a page export (issue #34): "Exporting…", "Exported to …"
// with Show in folder, the print-dialog hint, or the error. Same look as
// UndoDeleteToast; successes close by themselves, errors stay until closed.
import { useEffect } from 'react'

export type ExportStatus =
  | { kind: 'busy'; label: string }
  | { kind: 'done'; path: string }
  | { kind: 'printDialog' }
  | { kind: 'error'; message: string }

const AUTO_CLOSE_MS = 8000

export function ExportToast({
  status,
  onShowInFolder,
  onClose,
}: {
  status: ExportStatus
  onShowInFolder: (path: string) => void
  onClose: () => void
}) {
  useEffect(() => {
    if (status.kind !== 'done' && status.kind !== 'printDialog') return
    const timer = setTimeout(onClose, AUTO_CLOSE_MS)
    return () => clearTimeout(timer)
  }, [status, onClose])

  const isError = status.kind === 'error'
  return (
    <div
      role={isError ? 'alert' : 'status'}
      aria-live={isError ? 'assertive' : 'polite'}
      data-testid="export-toast"
      className={
        'fixed bottom-6 left-1/2 z-50 flex max-w-[min(90vw,640px)] -translate-x-1/2 items-center gap-3 overflow-hidden rounded-menu py-2 pr-2 pl-4 text-sm shadow-lg ' +
        (isError ? 'bg-red-700 text-white' : 'bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900')
      }
    >
      <span className="min-w-0 truncate" title={status.kind === 'done' ? status.path : undefined}>
        {status.kind === 'busy' && `Exporting ${status.label}…`}
        {status.kind === 'done' && `Exported to ${status.path}`}
        {status.kind === 'printDialog' && 'Choose “Save as PDF” in the print dialog to save the page.'}
        {status.kind === 'error' && `Couldn’t export: ${status.message}`}
      </span>
      {status.kind === 'done' && (
        <button type="button" className="shrink-0 font-semibold underline-offset-2 hover:underline" onClick={() => onShowInFolder(status.path)}>
          Show in folder
        </button>
      )}
      {status.kind !== 'busy' && (
        <button type="button" aria-label="Close" className="shrink-0 rounded-control px-1 opacity-70 hover:opacity-100" onClick={onClose}>
          ✕
        </button>
      )}
    </div>
  )
}

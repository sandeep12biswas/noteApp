// Right-click file menu — DESIGN.md §2.2. Same popover pattern as
// `FolderContextMenu.tsx` (outside-click/Escape to close, roving keyboard
// nav, inline Yes/No confirmation before the destructive action).
//
// Export ▸ (issue #34) opens its PDF…/Markdown (.md)… items as a nested
// group inside the same menu, so the arrow keys move through them like any
// other item; Enter, Space, a click or → opens it and focuses the first.
import { useEffect, useRef, useState } from 'react'
import type { ExportFormat } from '../lib/exportPage'
import { useMenuKeyboardNav } from '../lib/useMenuKeyboardNav'

const ITEM = 'rounded-control px-2 py-1 text-left text-xs text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-gray-800'

export function FileContextMenu({
  x,
  y,
  fileName,
  onDelete,
  onExport,
  onClose,
}: {
  x: number
  y: number
  fileName: string
  onDelete: () => void
  /** Omitted where exporting isn't available (no backend). */
  onExport?: (format: ExportFormat) => void
  onClose: () => void
}) {
  const ref = useRef<HTMLDivElement | null>(null)
  const exportButtonRef = useRef<HTMLButtonElement | null>(null)
  const firstExportItemRef = useRef<HTMLButtonElement | null>(null)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  useMenuKeyboardNav(ref)

  useEffect(() => {
    if (exportOpen) firstExportItemRef.current?.focus()
  }, [exportOpen])

  // useMenuKeyboardNav has already moved focus on the arrow key by the time
  // React sees it; closing the group puts focus back on Export itself.
  const closeExport = () => {
    setExportOpen(false)
    exportButtonRef.current?.focus()
  }

  const exportAs = (format: ExportFormat) => {
    onExport?.(format)
    onClose()
  }

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [onClose])

  return (
    <div
      ref={ref}
      role="menu"
      aria-label="File actions"
      className="fixed z-50 flex flex-col rounded-menu border border-gray-200 bg-white p-1 shadow-lg dark:border-gray-700 dark:bg-gray-900"
      style={{ left: x, top: y }}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      {confirmingDelete ? (
        <div className="flex flex-col gap-1 px-2 py-1 text-xs text-gray-700 dark:text-gray-200">
          <p className="max-w-[180px]">Delete “{fileName}”?</p>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setConfirmingDelete(false)} className="text-gray-500 hover:underline">
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                onDelete()
                onClose()
              }}
              className="font-medium text-red-600 hover:underline"
            >
              Delete
            </button>
          </div>
        </div>
      ) : (
        <>
        {onExport && (
          <>
            <button
              ref={exportButtonRef}
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={exportOpen}
              onClick={() => setExportOpen((open) => !open)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowRight' && !exportOpen) {
                  e.preventDefault()
                  setExportOpen(true)
                } else if (e.key === 'ArrowLeft' && exportOpen) {
                  e.preventDefault()
                  closeExport()
                }
              }}
              className={`${ITEM} flex items-center justify-between gap-4`}
            >
              <span>Export</span>
              <span aria-hidden="true">{exportOpen ? '▾' : '▸'}</span>
            </button>
            {exportOpen && (
              <div role="menu" aria-label="Export" className="ml-2 flex flex-col border-l border-gray-200 pl-1 dark:border-gray-700">
                <button
                  ref={firstExportItemRef}
                  type="button"
                  role="menuitem"
                  onClick={() => exportAs('pdf')}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowLeft') closeExport()
                  }}
                  className={ITEM}
                >
                  PDF…
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => exportAs('markdown')}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowLeft') closeExport()
                  }}
                  className={ITEM}
                >
                  Markdown (.md)…
                </button>
              </div>
            )}
          </>
        )}
        <button
          type="button"
          role="menuitem"
          onClick={() => setConfirmingDelete(true)}
          className="rounded-control px-2 py-1 text-left text-xs text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40"
        >
          Delete File “{fileName}”
        </button>
        </>
      )}
    </div>
  )
}

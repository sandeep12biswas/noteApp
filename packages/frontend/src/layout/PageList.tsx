// File panel — DESIGN.md §2.2: files for the selected folder in natural
// order, new-page flow (folder pick-or-create → name), per-folder filename
// uniqueness, and search by file name or by content.
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { exportPage, type ExportFormat } from '../lib/exportPage'
import { useMenuKeyboardNav } from '../lib/useMenuKeyboardNav'
import { setDragPayload } from '../lib/dragAndDrop'
import {
  DEFAULT_NOTEBOOK_ID,
  filesInFolderOf,
  getIPCAdapter,
  searchFilesByContent,
  searchFilesByName,
  useNotebookStore,
} from '../store/notebookStore'
import { useUIStore } from '../store/uiStore'
import { ExportToast, type ExportStatus } from './ExportToast'
import { FileContextMenu } from './FileContextMenu'
import { PanelContextMenu } from './PanelContextMenu'

function allFoldersFlat(
  folders: Record<string, { id: string; name: string; parentId: string | null }>,
): { id: string; name: string }[] {
  return Object.values(folders)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((f) => ({ id: f.id, name: f.name }))
}

/**
 * New-page action (DESIGN.md §2.2): "clicking it first asks the user to
 * either create a new folder or pick an existing one, and only then
 * prompts for the file name."
 */
function NewPageFlow({ initialFolderId, onClose }: { initialFolderId: string | null; onClose: () => void }) {
  const folders = useNotebookStore((s) => s.folders)
  const createFolder = useNotebookStore((s) => s.createFolder)
  const createFile = useNotebookStore((s) => s.createFile)
  const selectFolder = useNotebookStore((s) => s.selectFolder)
  const selectFile = useNotebookStore((s) => s.selectFile)

  const [step, setStep] = useState<'folder' | 'name'>('folder')
  const [folderChoice, setFolderChoice] = useState<'existing' | 'new'>('existing')
  // Starts on the folder currently open in the folder panel, if any.
  const [existingFolderId, setExistingFolderId] = useState(initialFolderId ?? '')
  const [newFolderName, setNewFolderName] = useState('')
  const [folderId, setFolderId] = useState<string | null>(null)
  const [fileName, setFileName] = useState('')
  const [error, setError] = useState<string | null>(null)

  const flatFolders = allFoldersFlat(folders)

  const confirmFolder = (e: FormEvent) => {
    e.preventDefault()
    setError(null)
    if (folderChoice === 'existing') {
      if (!existingFolderId) {
        setError('Pick a folder.')
        return
      }
      setFolderId(existingFolderId)
      setStep('name')
      return
    }
    const result = createFolder(null, newFolderName)
    if (!result.ok) {
      setError(result.error ?? 'Could not create folder.')
      return
    }
    setFolderId(result.id!)
    setStep('name')
  }

  const confirmFile = (e: FormEvent) => {
    e.preventDefault()
    const result = createFile(folderId!, fileName)
    if (!result.ok) {
      setError(result.error ?? 'Could not create file.')
      return
    }
    selectFolder(folderId!)
    selectFile(result.id!)
    onClose()
  }

  return (
    <div role="dialog" aria-label="New page" className="absolute inset-x-2 top-10 z-10 rounded-menu border border-gray-300 bg-white p-3 shadow-lg dark:border-gray-700 dark:bg-gray-900">
      {step === 'folder' && (
        <form onSubmit={confirmFolder} className="flex flex-col gap-2">
          <p className="text-sm font-medium">Choose a folder</p>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="radio"
              checked={folderChoice === 'existing'}
              onChange={() => setFolderChoice('existing')}
            />
            Existing folder
          </label>
          {folderChoice === 'existing' && (
            <select
              aria-label="Existing folder"
              className="rounded-control border border-gray-300 px-1 py-0.5 text-sm dark:border-gray-700 dark:bg-gray-800"
              value={existingFolderId}
              onChange={(e) => setExistingFolderId(e.target.value)}
            >
              <option value="">Select…</option>
              {flatFolders.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </select>
          )}
          <label className="flex items-center gap-2 text-sm">
            <input type="radio" checked={folderChoice === 'new'} onChange={() => setFolderChoice('new')} />
            New folder
          </label>
          {folderChoice === 'new' && (
            <input
              aria-label="New folder name"
              className="rounded-control border border-gray-300 px-1 py-0.5 text-sm dark:border-gray-700 dark:bg-gray-800"
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
            />
          )}
          {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose} className="text-sm text-gray-500">
              Cancel
            </button>
            <button type="submit" className="rounded-control bg-lavender-600 px-2 py-1 text-sm text-white">
              Next
            </button>
          </div>
        </form>
      )}

      {step === 'name' && (
        <form onSubmit={confirmFile} className="flex flex-col gap-2">
          <p className="text-sm font-medium">Name the file</p>
          <input
            autoFocus
            aria-label="File name"
            className="rounded-control border border-gray-300 px-1 py-0.5 text-sm dark:border-gray-700 dark:bg-gray-800"
            value={fileName}
            onChange={(e) => {
              setFileName(e.target.value)
              setError(null)
            }}
          />
          {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose} className="text-sm text-gray-500">
              Cancel
            </button>
            <button type="submit" className="rounded-control bg-lavender-600 px-2 py-1 text-sm text-white">
              Create
            </button>
          </div>
        </form>
      )}
    </div>
  )
}

type SearchMode = 'name' | 'content'

export function PageList() {
  const selectedFolderId = useNotebookStore((s) => s.selectedFolderId)
  const allFiles = useNotebookStore((s) => s.files)
  const selectedFileId = useNotebookStore((s) => s.selectedFileId)
  const selectFile = useNotebookStore((s) => s.selectFile)
  const deleteFile = useNotebookStore((s) => s.deleteFile)

  const [showNewPage, setShowNewPage] = useState(false)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; fileId: string; fileName: string } | null>(null)
  const [exportStatus, setExportStatus] = useState<ExportStatus | null>(null)
  const closeExportToast = useCallback(() => setExportStatus(null), [])
  const ipcAvailable = getIPCAdapter() !== null

  // Export a page (issue #34) — the result shows in ExportToast.
  const runExport = (pageId: string, format: ExportFormat) => {
    const ipc = getIPCAdapter()
    if (!ipc) return
    setExportStatus({ kind: 'busy', label: format === 'pdf' ? 'PDF' : 'Markdown' })
    exportPage(ipc, pageId, format)
      .then((result) => {
        if (!result) setExportStatus(null)
        else if ('path' in result) setExportStatus({ kind: 'done', path: result.path })
        else setExportStatus({ kind: 'printDialog' })
      })
      .catch((err: unknown) => setExportStatus({ kind: 'error', message: err instanceof Error ? err.message : String(err) }))
  }
  const showInFolder = (path: string) => {
    getIPCAdapter()
      ?.revealInFolder(path)
      .catch((err: unknown) => setExportStatus({ kind: 'error', message: err instanceof Error ? err.message : String(err) }))
  }

  // Right-click on the list's empty space (file rows stop their own event).
  const [panelMenu, setPanelMenu] = useState<{ x: number; y: number } | null>(null)
  const width = useUIStore((s) => s.panelWidths.pages) // resizable — PanelResizeHandle
  const [query, setQuery] = useState('')
  const [searchMode, setSearchMode] = useState<SearchMode>('name')
  // Backend FTS5 content search (DESIGN.md §2.2, Phase 5 "Full-text
  // search") reaches every persisted segment, not just pages this session
  // has opened — `null` means "no backend result yet for this query", so
  // `visibleFiles` falls back to the local (in-memory) `searchFilesByContent`
  // while it's in flight or when no IPCAdapter is wired (e.g. tests).
  const [backendPageIds, setBackendPageIds] = useState<string[] | null>(null)

  const isSearching = query.trim().length > 0
  const files = useMemo(
    () => (selectedFolderId ? filesInFolderOf(allFiles, selectedFolderId) : []),
    [allFiles, selectedFolderId],
  )
  const localSearchResults = useMemo(() => {
    if (!isSearching) return []
    return searchMode === 'name' ? searchFilesByName(allFiles, query) : searchFilesByContent(allFiles, query)
  }, [allFiles, isSearching, query, searchMode])

  useEffect(() => {
    setBackendPageIds(null)
    if (searchMode !== 'content' || !isSearching) return
    const ipc = getIPCAdapter()
    if (!ipc) return
    let cancelled = false
    ipc
      .search(query, DEFAULT_NOTEBOOK_ID)
      .then((results) => {
        if (cancelled) return
        // Dedupe while preserving rank order — a page can match on more than one segment.
        const seen = new Set<string>()
        const ids: string[] = []
        for (const r of results) {
          if (seen.has(r.pageId)) continue
          seen.add(r.pageId)
          ids.push(r.pageId)
        }
        setBackendPageIds(ids)
      })
      .catch(() => {
        // Backend search failing (or not implemented on this platform yet)
        // just means falling back to the local index below — not worth
        // surfacing as an error for a search box.
      })
    return () => {
      cancelled = true
    }
  }, [query, searchMode, isSearching])

  const backendSearchResults = useMemo(() => {
    if (backendPageIds === null) return null
    return backendPageIds.map((id) => allFiles[id]).filter((f): f is NonNullable<typeof f> => f !== undefined)
  }, [backendPageIds, allFiles])

  const searchResults = searchMode === 'content' && backendSearchResults !== null ? backendSearchResults : localSearchResults
  const visibleFiles = isSearching ? searchResults : files

  // Phase 6 "Accessibility pass" — DESIGN.md "keyboard navigation in
  // section/page lists": Arrow Up/Down roves focus through the file list
  // like a listbox, without grabbing focus on mount (this list is always
  // visible, not a popover — stealing focus every render would fight
  // whatever the user is actually doing elsewhere in the app).
  const listRef = useRef<HTMLUListElement | null>(null)
  useMenuKeyboardNav(listRef, { autoFocus: false, itemSelector: 'button' })

  return (
    <section
      className="relative flex shrink-0 flex-col rounded-panel overflow-hidden border border-gray-200 bg-white dark:border-gray-800 dark:bg-gray-950"
      style={{ width }}
      data-testid="page-list"
      aria-label="Pages"
    >
      <div className="flex items-center justify-between px-2 py-1">
        <span className="text-xs font-semibold text-gray-500">Pages</span>
        <button
          type="button"
          aria-label="New page"
          className="text-xs text-lavender-600 hover:underline"
          onClick={() => setShowNewPage(true)}
        >
          +
        </button>
      </div>

      <div className="flex items-center gap-1 px-2 pb-1">
        <input
          aria-label="Search pages"
          placeholder="Search…"
          className="min-w-0 flex-1 rounded-control border border-gray-300 px-1 py-0.5 text-xs dark:border-gray-700 dark:bg-gray-800"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <select
          aria-label="Search mode"
          className="rounded-control border border-gray-300 px-0.5 py-0.5 text-xs dark:border-gray-700 dark:bg-gray-800"
          value={searchMode}
          onChange={(e) => setSearchMode(e.target.value as SearchMode)}
        >
          <option value="name">Name</option>
          <option value="content">Contents</option>
        </select>
      </div>

      <ul
        ref={listRef}
        className="flex-1 overflow-y-auto px-1"
        aria-label={isSearching ? 'Search results' : 'Files'}
        onContextMenu={(e) => {
          e.preventDefault()
          setPanelMenu({ x: e.clientX, y: e.clientY })
        }}
      >
        {visibleFiles.map((file) => (
          <li key={file.id}>
            <button
              type="button"
              draggable
              onDragStart={(e) => setDragPayload(e, { kind: 'file', id: file.id })}
              onClick={() => selectFile(file.id)}
              onContextMenu={(e) => {
                e.preventDefault()
                e.stopPropagation()
                setContextMenu({ x: e.clientX, y: e.clientY, fileId: file.id, fileName: file.name })
              }}
              className={
                'w-full truncate rounded-control px-1 py-1 text-left text-sm ' +
                (file.id === selectedFileId
                  ? 'border-l-2 border-lavender-600 bg-lavender-50 dark:bg-lavender-900/30'
                  : 'border-l-2 border-transparent hover:bg-gray-100 dark:hover:bg-gray-800')
              }
            >
              {file.name}
            </button>
          </li>
        ))}
        {visibleFiles.length === 0 && (
          <li className="p-2 text-sm text-gray-400">
            {isSearching ? 'No matches' : selectedFolderId ? 'No pages yet' : 'Select a folder'}
          </li>
        )}
      </ul>

      {contextMenu && (
        <FileContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          fileName={contextMenu.fileName}
          onDelete={() => deleteFile(contextMenu.fileId)}
          onExport={ipcAvailable ? (format) => runExport(contextMenu.fileId, format) : undefined}
          onClose={() => setContextMenu(null)}
        />
      )}

      {panelMenu && (
        <PanelContextMenu
          x={panelMenu.x}
          y={panelMenu.y}
          label="Page panel actions"
          items={[{ label: 'New page', onSelect: () => setShowNewPage(true) }]}
          onClose={() => setPanelMenu(null)}
        />
      )}

      {showNewPage && <NewPageFlow initialFolderId={selectedFolderId} onClose={() => setShowNewPage(false)} />}

      {exportStatus && <ExportToast status={exportStatus} onShowInFolder={showInFolder} onClose={closeExportToast} />}
    </section>
  )
}

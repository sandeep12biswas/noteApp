// Issue #34 AC1: Export ▸ PDF… / Markdown (.md)… in the page list's
// right-click menu, by mouse and keyboard, and the result toast.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { IPCAdapter } from '@flownote/ipc-adapter'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXPORT_DIR_KEY, parentDir } from '../lib/exportPage'
import { DEFAULT_MAX_FOLDER_DEPTH, setIPCAdapter, useNotebookStore } from '../store/notebookStore'
import { useCanvasStore } from '../store/canvasStore'
import { ExportToast } from './ExportToast'
import { FileContextMenu } from './FileContextMenu'
import { PageList } from './PageList'

afterEach(() => {
  cleanup()
  setIPCAdapter(null)
  localStorage.clear()
})
beforeEach(() => {
  useNotebookStore.setState({ folders: {}, files: {}, selectedFolderId: null, selectedFileId: null, maxFolderDepth: DEFAULT_MAX_FOLDER_DEPTH })
  useCanvasStore.setState({ segments: {} })
})

function renderMenu(onExport = vi.fn(), onClose = vi.fn()) {
  render(<FileContextMenu x={0} y={0} fileName="Plan" onDelete={vi.fn()} onExport={onExport} onClose={onClose} />)
  return { onExport, onClose }
}

describe('FileContextMenu — Export submenu (AC1)', () => {
  it('shows Export above Delete, collapsed until opened', async () => {
    renderMenu()
    const items = screen.getAllByRole('menuitem')
    expect(items.map((i) => i.textContent)).toEqual(['Export▸', 'Delete File “Plan”'])
    expect(items[0]).toHaveAttribute('aria-haspopup', 'menu')
    expect(items[0]).toHaveAttribute('aria-expanded', 'false')
  })

  it('a click opens PDF… and Markdown (.md)…; choosing one exports and closes the menu', async () => {
    const user = userEvent.setup()
    const { onExport, onClose } = renderMenu()
    await user.click(screen.getByRole('menuitem', { name: /Export/ }))
    expect(screen.getByRole('menu', { name: 'Export' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /Export/ })).toHaveAttribute('aria-expanded', 'true')
    await user.click(screen.getByRole('menuitem', { name: 'Markdown (.md)…' }))
    expect(onExport).toHaveBeenCalledWith('markdown')
    expect(onClose).toHaveBeenCalled()
  })

  it('keyboard: → opens the submenu on its first item, ↓ moves within it, ← goes back to Export, Enter chooses', async () => {
    const user = userEvent.setup()
    const { onExport } = renderMenu()
    const exportItem = screen.getByRole('menuitem', { name: /Export/ })
    expect(exportItem).toHaveFocus() // the menu focuses its first item when it opens

    await user.keyboard('{ArrowRight}')
    expect(screen.getByRole('menuitem', { name: 'PDF…' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Markdown (.md)…' })).toHaveFocus()
    await user.keyboard('{ArrowLeft}')
    expect(screen.queryByRole('menu', { name: 'Export' })).not.toBeInTheDocument()
    expect(exportItem).toHaveFocus()

    await user.keyboard('{Enter}')
    expect(screen.getByRole('menuitem', { name: 'PDF…' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(onExport).toHaveBeenCalledWith('pdf')
  })

  it('has no Export item where exporting is not available', () => {
    render(<FileContextMenu x={0} y={0} fileName="Plan" onDelete={vi.fn()} onClose={vi.fn()} />)
    expect(screen.queryByRole('menuitem', { name: /Export/ })).not.toBeInTheDocument()
  })
})

describe('ExportToast', () => {
  it('a finished export names the file and offers Show in folder', async () => {
    const onShow = vi.fn()
    render(<ExportToast status={{ kind: 'done', path: '/home/me/Plan.md' }} onShowInFolder={onShow} onClose={vi.fn()} />)
    expect(screen.getByRole('status')).toHaveTextContent('Exported to /home/me/Plan.md')
    fireEvent.click(screen.getByRole('button', { name: 'Show in folder' }))
    expect(onShow).toHaveBeenCalledWith('/home/me/Plan.md')
  })

  it('an error is announced as an alert and stays until closed', () => {
    const onClose = vi.fn()
    render(<ExportToast status={{ kind: 'error', message: "Couldn't write /ro/a.md: permission denied" }} onShowInFolder={vi.fn()} onClose={onClose} />)
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn’t export: Couldn't write /ro/a.md: permission denied")
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalled()
  })

  it('the print-dialog route tells the user to pick Save as PDF', () => {
    render(<ExportToast status={{ kind: 'printDialog' }} onShowInFolder={vi.fn()} onClose={vi.fn()} />)
    expect(screen.getByRole('status')).toHaveTextContent('Save as PDF')
  })
})

describe('PageList — exporting a page end to end (AC1, AC2)', () => {
  function setup(overrides: Partial<IPCAdapter> = {}) {
    const store = useNotebookStore.getState()
    const folder = store.createFolder(null, 'Notes')
    const file = store.createFile(folder.id!, 'Q3: plan/draft')
    useNotebookStore.setState({ selectedFolderId: folder.id! })
    const ipc = {
      listSegments: vi.fn().mockResolvedValue([
        { id: 's1', pageId: file.id, x: 0, y: 0, w: 200, h: 40, zIndex: 0, borderColor: null, fillColor: null, content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello' }] }] } },
      ]),
      getInkLayer: vi.fn().mockResolvedValue(null),
      exportMarkdown: vi.fn().mockResolvedValue({ path: '/home/me/out/Q3_ plan_draft.md' }),
      exportPdf: vi.fn().mockResolvedValue(null),
      revealInFolder: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    }
    setIPCAdapter(ipc as unknown as IPCAdapter)
    render(<PageList />)
    return { ipc, fileId: file.id! }
  }

  async function exportVia(format: 'PDF…' | 'Markdown (.md)…') {
    const user = userEvent.setup()
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Q3: plan/draft' }))
    await user.click(screen.getByRole('menuitem', { name: /Export/ }))
    await user.click(screen.getByRole('menuitem', { name: format }))
  }

  it('Markdown: sends the page as Markdown under a safe file name, then offers Show in folder', async () => {
    const { ipc } = setup()
    await exportVia('Markdown (.md)…')
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Exported to /home/me/out/Q3_ plan_draft.md'))
    expect(ipc.exportMarkdown).toHaveBeenCalledWith({
      suggestedName: 'Q3_ plan_draft.md',
      defaultDir: null,
      markdown: '# Q3: plan/draft\n\nHello\n',
      filesDir: 'Q3_ plan_draft_files',
      files: [],
    })
    fireEvent.click(screen.getByRole('button', { name: 'Show in folder' }))
    expect(ipc.revealInFolder).toHaveBeenCalledWith('/home/me/out/Q3_ plan_draft.md')
    // The next Save dialog opens in the same folder.
    expect(localStorage.getItem(EXPORT_DIR_KEY)).toBe('/home/me/out')
  })

  it('PDF: sends a print document of the page; cancelling the Save dialog shows nothing', async () => {
    const { ipc } = setup()
    await exportVia('PDF…')
    await waitFor(() => expect(ipc.exportPdf).toHaveBeenCalled())
    const request = (ipc.exportPdf as ReturnType<typeof vi.fn>).mock.calls[0]![0] as { suggestedName: string; html: string }
    expect(request.suggestedName).toBe('Q3_ plan_draft.pdf')
    expect(request.html).toContain('<h1>Q3: plan/draft</h1>')
    expect(request.html).toContain('<p>Hello</p>')
    await waitFor(() => expect(screen.queryByTestId('export-toast')).not.toBeInTheDocument())
  })

  it('a failed write is shown as an error', async () => {
    setup({ exportMarkdown: vi.fn().mockRejectedValue(new Error("Couldn't write /ro/a.md: Permission denied")) })
    await exportVia('Markdown (.md)…')
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Permission denied'))
  })
})

describe('parentDir', () => {
  it('handles both separators', () => {
    expect(parentDir('/a/b/c.md')).toBe('/a/b')
    expect(parentDir('C:\\Users\\me\\c.md')).toBe('C:\\Users\\me')
    expect(parentDir('/c.md')).toBe('/')
    expect(parentDir('c.md')).toBeNull()
  })
})

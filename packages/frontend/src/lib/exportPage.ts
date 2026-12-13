// Export a page to Markdown or PDF (issue #34): gathers the page's segments,
// drawing and images, builds the file with exportMarkdown.ts / exportHtml.ts,
// and hands it to the shell (IPCAdapter.exportMarkdown / exportPdf), which
// shows the Save dialog and writes it.
import type { ExportResult, IPCAdapter } from '@flownote/ipc-adapter'
import { useCanvasStore } from '../store/canvasStore'
import { effectiveBackground, useEditorBackgroundStore } from '../store/editorBackgroundStore'
import { useNotebookStore } from '../store/notebookStore'
import { usePluginStore } from '../store/pluginStore'
import { customProtocolUrl } from './customProtocolUrl'
import { pageToPrintHtml, type PrintInk } from './exportHtml'
import { pageToMarkdown, safeFileName, type ExportSegment } from './exportMarkdown'

export type ExportFormat = 'pdf' | 'markdown'

/** Where the last export was saved, so the next Save dialog opens there. */
export const EXPORT_DIR_KEY = 'flownote.exportDir'

function lastExportDir(): string | null {
  try {
    return localStorage.getItem(EXPORT_DIR_KEY)
  } catch {
    return null
  }
}

/** The folder part of a path written by either shell (`/` or `\` separators). */
export function parentDir(path: string): string | null {
  const i = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  if (i < 0) return null
  return i === 0 ? path.slice(0, 1) : path.slice(0, i)
}

function rememberExportDir(result: ExportResult): void {
  if (!result || !('path' in result)) return
  const dir = parentDir(result.path)
  try {
    if (dir) localStorage.setItem(EXPORT_DIR_KEY, dir)
  } catch {
    // Not remembering the folder is harmless.
  }
}

/**
 * The page's segments: the live ones if the page has been opened (they may
 * hold edits not saved yet), otherwise from the database.
 */
async function pageSegments(ipc: IPCAdapter, pageId: string): Promise<ExportSegment[]> {
  const local = useCanvasStore.getState().segmentsForPage(pageId)
  return local.length > 0 ? local : ipc.listSegments(pageId)
}

function pluginName(pluginId: string): string | undefined {
  return usePluginStore.getState().plugins.find((p) => p.id === pluginId)?.name
}

/** The drawing's size in CSS pixels: it's saved at the screen's device pixel ratio (InkLayer.tsx). */
function inkSize(dataUrl: string): Promise<PrintInk | null> {
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      const dpr = window.devicePixelRatio || 1
      resolve({ dataUrl, width: img.naturalWidth / dpr, height: img.naturalHeight / dpr })
    }
    img.onerror = () => resolve(null)
    img.src = dataUrl
  })
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

/** Embedded images' bytes as data URLs, so the print document needs nothing outside itself. Images that can't be read print as their name. */
async function imageSources(segments: readonly ExportSegment[]): Promise<Map<string, string>> {
  const ids = new Set<string>()
  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object') return
    const n = node as { type?: string; attrs?: Record<string, unknown>; content?: unknown[] }
    if (n.type === 'attachmentBlock' && n.attrs?.mode === 'embed' && String(n.attrs.mimeType ?? '').startsWith('image/')) {
      if (typeof n.attrs.attachmentId === 'string') ids.add(n.attrs.attachmentId)
    }
    n.content?.forEach(visit)
  }
  segments.forEach((s) => visit(s.content))
  const sources = new Map<string, string>()
  await Promise.all(
    [...ids].map(async (id) => {
      try {
        const response = await fetch(customProtocolUrl('flownote-attachment', id))
        if (response.ok) sources.set(id, await blobToDataUrl(await response.blob()))
      } catch {
        // Missing file: printed as its name instead.
      }
    }),
  )
  return sources
}

/**
 * Exports `pageId` in `format`. Resolves to what the shell did (written to a
 * path, handed to the print dialog, or cancelled); rejects with the shell's
 * message if writing failed.
 */
export async function exportPage(ipc: IPCAdapter, pageId: string, format: ExportFormat): Promise<ExportResult> {
  const file = useNotebookStore.getState().files[pageId]
  const title = file?.name ?? 'Untitled'
  const baseName = safeFileName(title)
  const [segments, inkDataUrl] = await Promise.all([pageSegments(ipc, pageId), ipc.getInkLayer(pageId).catch(() => null)])

  let result: ExportResult
  if (format === 'markdown') {
    const filesDir = `${baseName}_files`
    const { markdown, files } = pageToMarkdown({ title, segments, filesDir, inkDataUrl, pluginName })
    result = await ipc.exportMarkdown({ suggestedName: `${baseName}.md`, defaultDir: lastExportDir(), markdown, filesDir, files })
  } else {
    const [ink, images] = await Promise.all([inkDataUrl ? inkSize(inkDataUrl) : null, imageSources(segments)])
    const html = pageToPrintHtml({
      title,
      updatedAt: file?.updatedAt ?? null,
      // The colour the page shows in light mode: its own, else the app-wide default (issue #11).
      background: effectiveBackground(file?.background, useEditorBackgroundStore.getState().defaultBackground),
      segments,
      ink,
      imageSources: images,
      pluginName,
    })
    result = await ipc.exportPdf({ suggestedName: `${baseName}.pdf`, defaultDir: lastExportDir(), html })
  }
  rememberExportDir(result)
  return result
}

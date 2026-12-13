// Page → a self-contained, print-ready HTML document (issue #34 PDF export).
// Both shells print the same document: Electron renders it in a hidden
// window and calls `printToPDF`, Tauri hands it to the print dialog.
//
// Layout: the canvas is kept — every segment at its own position, size,
// border and fill — but split into horizontal *bands* of segments whose
// vertical extents overlap. Each band is a block the printer won't split
// (`break-inside: avoid`), so page breaks fall between segments. Bands tile
// the page's full height, so the ink drawing is drawn slice by slice as each
// band's background and stays lined up with the text even when a band is
// pushed onto the next page.
//
// Always light: a dark-mode user still gets dark text on the page's own
// light background colour (issue #11), not a black PDF.
import { generateHTML } from '@tiptap/core'
import { segmentEditorExtensions } from '../canvas/segmentEditorExtensions'
import { segmentText } from '../canvas/segmentText'
import { orderSegments, type ExportSegment } from './exportMarkdown'

export interface PrintInk {
  dataUrl: string
  /** The drawing's size in CSS pixels (the PNG is stored at the device pixel ratio). */
  width: number
  height: number
}

export interface PrintHtmlInput {
  title: string
  /** Epoch ms, shown under the title. */
  updatedAt?: number | null
  /** The page's own background (`#rrggbb`), or null for white. */
  background?: string | null
  segments: readonly ExportSegment[]
  ink?: PrintInk | null
  /** Attachment id → a `data:` URL of its bytes, for embedded images. Images missing here print as their file name. */
  imageSources?: ReadonlyMap<string, string>
  pluginName?: (pluginId: string) => string | undefined
}

export interface Band {
  /** Top of this band's slice of the page, in canvas pixels. */
  top: number
  /** Height of the slice — down to the next band's top (or the end of the page). */
  height: number
  segments: ExportSegment[]
}

/**
 * Groups segments into bands of vertically-overlapping segments, in reading
 * order. Bands tile [0, max(content bottom, inkHeight)) with no gaps: the
 * first starts at 0, each runs to the next one's top.
 */
export function layoutBands(segments: readonly ExportSegment[], inkHeight = 0): Band[] {
  const groups: { top: number; bottom: number; segments: ExportSegment[] }[] = []
  for (const s of orderSegments(segments)) {
    const last = groups[groups.length - 1]
    if (last && s.y < last.bottom) {
      last.segments.push(s)
      last.bottom = Math.max(last.bottom, s.y + s.h)
    } else {
      groups.push({ top: s.y, bottom: s.y + s.h, segments: [s] })
    }
  }
  const end = Math.max(inkHeight, ...groups.map((g) => g.bottom), 0)
  if (groups.length === 0) return end > 0 ? [{ top: 0, height: end, segments: [] }] : []
  return groups.map((g, i) => {
    const top = i === 0 ? 0 : g.top
    const next = groups[i + 1]
    return { top, height: (next ? next.top : end) - top, segments: g.segments }
  })
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** A colour value safe to put in a `style` attribute (`#rgb[a]`/`#rrggbb[aa]` or `rgb()/rgba()` only). */
function safeColor(value: string | null | undefined): string | null {
  if (!value) return null
  return /^#[0-9a-f]{3,8}$/i.test(value) || /^rgba?\([\d\s.,%]+\)$/i.test(value) ? value : null
}

function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return ''
  const units = ['B', 'KB', 'MB', 'GB']
  let n = size
  let u = 0
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024
    u++
  }
  return `${n < 10 && u > 0 ? n.toFixed(1) : Math.round(n)} ${units[u]}`
}

/** One segment's content as HTML, with attachment and plugin blocks replaced by printable versions. */
export function segmentHtml(content: Record<string, unknown>, input: Pick<PrintHtmlInput, 'imageSources' | 'pluginName'>): string {
  let html: string
  try {
    html = generateHTML(content, segmentEditorExtensions)
  } catch {
    return `<p>${escapeHtml(segmentText(content))}</p>`
  }
  const host = document.createElement('div')
  host.innerHTML = html

  // Attachment and plugin blocks render as bare marker divs (their real views
  // are React node views); their attributes come through as HTML attributes.
  for (const el of Array.from(host.querySelectorAll<HTMLElement>('div[data-attachment-block]'))) {
    const id = el.getAttribute('attachmentid') ?? ''
    const name = el.getAttribute('filename') || 'attachment'
    const mime = el.getAttribute('mimetype') ?? ''
    const width = Number(el.getAttribute('width'))
    const src = input.imageSources?.get(id)
    const replacement = document.createElement('div')
    if (mime.startsWith('image/') && src && el.getAttribute('mode') === 'embed') {
      replacement.className = 'fn-image'
      const img = document.createElement('img')
      img.src = src
      img.alt = name
      if (width > 0) img.style.width = `${width}px`
      replacement.append(img)
    } else {
      replacement.className = 'fn-file'
      const size = formatBytes(Number(el.getAttribute('size')))
      replacement.textContent = `📎 ${name}${size ? ` (${size})` : ''}`
    }
    el.replaceWith(replacement)
  }
  for (const el of Array.from(host.querySelectorAll<HTMLElement>('div[data-plugin-block]'))) {
    const pluginId = el.getAttribute('pluginid') ?? ''
    const label = input.pluginName?.(pluginId) ?? (el.getAttribute('blocktype') || 'Plugin block')
    const replacement = document.createElement('div')
    replacement.className = 'fn-plugin'
    replacement.textContent = `[${label}]`
    el.replaceWith(replacement)
  }
  // Task list checkboxes: generateHTML leaves `checked` as a data attribute on the item.
  for (const li of Array.from(host.querySelectorAll<HTMLElement>('li[data-type="taskItem"]'))) {
    const box = li.querySelector('input[type="checkbox"]')
    if (box && li.getAttribute('data-checked') === 'true') box.setAttribute('checked', '')
    box?.setAttribute('disabled', '')
  }
  return host.innerHTML
}

/** Printable width of an A4 page with the margins below, in CSS pixels (96 per inch). */
const PRINTABLE_WIDTH = Math.floor(((210 - 2 * 12) / 25.4) * 96)

const PRINT_CSS = `
@page { size: A4; margin: 12mm; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  font-family: ui-sans-serif, system-ui, sans-serif, 'Apple Color Emoji', 'Segoe UI Emoji';
  font-size: 16px; line-height: 1.5; color: #111827; background: var(--page-bg);
  -webkit-print-color-adjust: exact; print-color-adjust: exact;
}
header { margin-bottom: 16px; padding-bottom: 8px; border-bottom: 1px solid #e5e7eb; }
header h1 { margin: 0; font-size: 30px; font-weight: 400; line-height: 1.25; }
header .fn-date { margin-top: 2px; font-size: 11px; color: #6b7280; }
.fn-canvas { zoom: var(--fn-zoom); width: var(--fn-width); }
.fn-band { position: relative; break-inside: avoid; page-break-inside: avoid; background-repeat: no-repeat; }
.fn-segment { position: absolute; padding: 4px 8px; border: 1px solid transparent; border-radius: 8px; overflow-wrap: anywhere; }
.fn-segment > :first-child { margin-top: 0; }
.fn-segment > :last-child { margin-bottom: 0; }
/* Same sizes as the editor (index.css on top of Tailwind's reset), so text fills each segment as it does on screen. */
p, h1, h2, h3, h4, h5, h6, ul, ol, blockquote, pre, table { margin: 0; }
h1 { font-size: 30px; font-weight: 700; line-height: 1.3; }
h2 { font-size: 24px; font-weight: 700; line-height: 1.35; }
h3 { font-size: 20px; font-weight: 600; line-height: 1.4; }
ul, ol { padding-left: 1.5em; }
ul[data-type="taskList"] { list-style: none; padding-left: 0.25em; }
ul[data-type="taskList"] li { display: flex; gap: 6px; align-items: baseline; }
ul[data-type="taskList"] li > label { flex: none; }
ul[data-type="taskList"] li > div > :last-child { margin-bottom: 0; }
blockquote { padding-left: 10px; border-left: 3px solid #d1d5db; color: #374151; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.875em; background: #f3f4f6; padding: 0 3px; border-radius: 3px; }
pre { padding: 8px 12px; background: #f6f8fa; border: 1px solid #e5e7eb; border-radius: 6px; white-space: pre-wrap; }
pre code { background: none; padding: 0; font-size: 13.6px; line-height: 1.5; }
hr { border: none; border-top: 1px solid #d1d5db; margin: 8px 0; }
mark { color: inherit; padding: 0 1px; }
table { border-collapse: collapse; table-layout: fixed; width: 100%; margin: 8px 0; }
th, td { border: 1px solid #d1d5db; padding: 4px 6px; vertical-align: top; text-align: left; min-width: 2em; }
th { background: #ede9fe; }
th p, td p { margin: 0; }
img { max-width: 100%; }
.fn-image img { display: block; height: auto; }
.fn-file, .fn-plugin { margin: 4px 0; padding: 4px 8px; border: 1px solid #d1d5db; border-radius: 6px; background: #f9fafb; color: #374151; display: inline-block; }
`

/** The complete HTML document to print. */
export function pageToPrintHtml(input: PrintHtmlInput): string {
  const background = safeColor(input.background) ?? '#ffffff'
  const ink = input.ink && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(input.ink.dataUrl) ? input.ink : null
  const bands = layoutBands(input.segments, ink?.height ?? 0)
  const width = Math.max(
    PRINTABLE_WIDTH,
    ink?.width ?? 0,
    ...input.segments.map((s) => s.x + s.w),
  )
  const zoom = Math.min(1, PRINTABLE_WIDTH / width)

  const bandHtml = bands
    .map((band) => {
      const style = [`height:${band.height}px`]
      if (ink) {
        style.push(
          `background-image:url('${ink.dataUrl}')`,
          `background-size:${ink.width}px ${ink.height}px`,
          `background-position:0 ${-band.top}px`,
        )
      }
      const segments = band.segments
        .map((s) => {
          const border = safeColor(s.borderColor)
          const fill = safeColor(s.fillColor)
          const segStyle = [
            `left:${s.x}px`,
            `top:${s.y - band.top}px`,
            `width:${s.w}px`,
            `min-height:${s.h}px`,
            border ? `border-color:${border}` : '',
            fill ? `background-color:${fill}` : '',
          ]
            .filter(Boolean)
            .join(';')
          return `<div class="fn-segment" style="${segStyle}">${segmentHtml(s.content, input)}</div>`
        })
        .join('')
      return `<div class="fn-band" style="${style.join(';')}">${segments}</div>`
    })
    .join('')

  const date =
    input.updatedAt != null
      ? `<div class="fn-date">Last modified ${escapeHtml(new Date(input.updatedAt).toLocaleString())}</div>`
      : ''
  const title = escapeHtml(input.title.trim() || 'Untitled')
  return [
    '<!DOCTYPE html>',
    '<html lang="en"><head><meta charset="utf-8">',
    `<title>${title}</title>`,
    `<style>:root{--page-bg:${background};--fn-zoom:${zoom};--fn-width:${width}px}${PRINT_CSS}</style>`,
    '</head><body>',
    `<header><h1>${title}</h1>${date}</header>`,
    `<main class="fn-canvas">${bandHtml}</main>`,
    '</body></html>',
  ].join('')
}

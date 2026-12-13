// Issue #34 AC3: the print document behind the PDF export.
import { describe, expect, it } from 'vitest'
import { layoutBands, pageToPrintHtml, segmentHtml } from './exportHtml'
import type { ExportSegment } from './exportMarkdown'

const doc = (...content: unknown[]) => ({ type: 'doc', content })
const p = (t: string) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] })
let n = 0
const seg = (y: number, h: number, x = 0, content: Record<string, unknown> = doc(p(`seg ${y}`))): ExportSegment => ({
  id: `s${n++}`,
  x,
  y,
  w: 200,
  h,
  borderColor: null,
  fillColor: null,
  content,
})

/** Parses the generated document so assertions can query it like a page. */
const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html')

describe('layoutBands', () => {
  it('no segments and no ink: no bands', () => {
    expect(layoutBands([])).toEqual([])
  })

  it('ink alone: one band as tall as the drawing', () => {
    expect(layoutBands([], 500)).toEqual([{ top: 0, height: 500, segments: [] }])
  })

  it('groups vertically overlapping segments; bands tile the page without gaps', () => {
    const a = seg(20, 100)
    const b = seg(80, 100, 300) // overlaps a
    const c = seg(400, 50)
    const bands = layoutBands([c, b, a])
    expect(bands.map((x) => x.segments)).toEqual([[a, b], [c]])
    expect(bands.map((x) => [x.top, x.height])).toEqual([
      [0, 400], // from the top of the page down to c
      [400, 50],
    ])
  })

  it('the last band reaches the bottom of the ink when the drawing is lower than the text', () => {
    const bands = layoutBands([seg(0, 100)], 900)
    expect(bands[bands.length - 1]).toMatchObject({ top: 0, height: 900 })
  })
})

describe('segmentHtml', () => {
  it('keeps text formatting as HTML', () => {
    const html = segmentHtml(doc({ type: 'paragraph', content: [{ type: 'text', text: 'bold', marks: [{ type: 'bold' }] }] }), {})
    expect(html).toBe('<p><strong>bold</strong></p>')
  })

  it('embedded images use the inlined data URL at their saved width', () => {
    const image = { type: 'attachmentBlock', attrs: { attachmentId: 'a1', mode: 'embed', fileName: 'cat.png', mimeType: 'image/png', size: 10, width: 240 } }
    const html = segmentHtml(doc(image), { imageSources: new Map([['a1', 'data:image/png;base64,AAAA']]) })
    const img = parse(html).querySelector('img')
    expect(img?.getAttribute('src')).toBe('data:image/png;base64,AAAA')
    expect(img?.getAttribute('alt')).toBe('cat.png')
    expect(img?.style.width).toBe('240px')
  })

  it('file attachments print as their name and size', () => {
    const file = { type: 'attachmentBlock', attrs: { attachmentId: 'a2', mode: 'file', fileName: 'report.pdf', mimeType: 'application/pdf', size: 2048 } }
    expect(parse(segmentHtml(doc(file), {})).querySelector('.fn-file')?.textContent).toBe('📎 report.pdf (2.0 KB)')
  })

  it('plugin blocks print as a labelled placeholder', () => {
    const block = { type: 'pluginBlock', attrs: { pluginId: 'sheet', blockType: 'spreadsheet', blockId: 'b', attrs: {} } }
    expect(parse(segmentHtml(doc(block), { pluginName: () => 'Spreadsheet' })).querySelector('.fn-plugin')?.textContent).toBe('[Spreadsheet]')
  })

  it('checked task items keep their tick', () => {
    const list = { type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: true }, content: [p('done')] }] }
    expect(parse(segmentHtml(doc(list), {})).querySelector('input[type="checkbox"]')?.hasAttribute('checked')).toBe(true)
  })

  it('unreadable content falls back to escaped plain text', () => {
    const bad = doc({ type: 'paragraph', content: [{ type: 'text', text: '<b>x</b>', marks: [{ type: 'nope' }] }] })
    expect(segmentHtml(bad, {})).toBe('<p>&#60;b&#62;x&#60;/b&#62;</p>')
  })
})

describe('pageToPrintHtml', () => {
  it('has the title, the date and every segment at its canvas position with its colours', () => {
    const coloured = { ...seg(150, 80, 320), borderColor: '#2563eb', fillColor: 'rgba(37, 99, 235, 0.08)' }
    const html = pageToPrintHtml({ title: 'Plan <A>', updatedAt: 0, segments: [seg(10, 100, 40), coloured] })
    const d = parse(html)
    expect(d.querySelector('header h1')?.textContent).toBe('Plan <A>')
    expect(d.querySelector('.fn-date')?.textContent).toMatch(/^Last modified /)
    const segs = Array.from(d.querySelectorAll<HTMLElement>('.fn-segment'))
    expect(segs.map((s) => s.textContent)).toEqual(['seg 10', 'seg 150'])
    expect(segs[0]!.style.left).toBe('40px')
    expect(segs[0]!.style.top).toBe('10px')
    expect(segs[1]!.style.borderColor).toBe('rgb(37, 99, 235)') // #2563eb, as the browser reports it
    expect(segs[1]!.style.backgroundColor).toBe('rgba(37, 99, 235, 0.08)')
  })

  it("uses the page's own background colour, and white by default — never the dark theme", () => {
    expect(pageToPrintHtml({ title: 'x', segments: [], background: '#fef3c7' })).toContain('--page-bg:#fef3c7')
    expect(pageToPrintHtml({ title: 'x', segments: [] })).toContain('--page-bg:#ffffff')
  })

  it('ignores colour values that could break out of the style attribute', () => {
    const html = pageToPrintHtml({ title: 'x', segments: [{ ...seg(0, 10), borderColor: 'red;}</style><script>' }], background: 'x</style>' })
    expect(html).not.toContain('<script>')
    expect(html).toContain('--page-bg:#ffffff')
  })

  it('draws the ink as each band’s slice of the drawing', () => {
    const ink = { dataUrl: 'data:image/png;base64,AAAA', width: 800, height: 600 }
    const d = parse(pageToPrintHtml({ title: 'x', segments: [seg(0, 50), seg(300, 50)], ink }))
    const bands = Array.from(d.querySelectorAll<HTMLElement>('.fn-band'))
    expect(bands.map((b) => b.style.backgroundPosition)).toEqual(['0px 0px', '0px -300px'])
    expect(bands.every((b) => b.style.backgroundImage.includes('data:image/png;base64,AAAA'))).toBe(true)
  })

  it('scales a canvas wider than the paper down to fit', () => {
    const html = pageToPrintHtml({ title: 'x', segments: [{ ...seg(0, 10, 1300), w: 400 }] })
    const zoom = Number(/--fn-zoom:([\d.]+)/.exec(html)?.[1])
    expect(zoom).toBeGreaterThan(0.3)
    expect(zoom).toBeLessThan(1)
    expect(html).toContain('--fn-width:1700px')
  })

  it('a page that fits is printed at full size', () => {
    expect(pageToPrintHtml({ title: 'x', segments: [seg(0, 10)] })).toContain('--fn-zoom:1')
  })
})

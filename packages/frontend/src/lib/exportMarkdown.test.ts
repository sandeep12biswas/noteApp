// Issue #34 AC5: the Markdown serializer — every node and mark type,
// segment ordering, a page with no segments.
import { describe, expect, it } from 'vitest'
import { orderSegments, pageToMarkdown, safeFileName, type ExportSegment } from './exportMarkdown'

const text = (t: string, marks?: { type: string; attrs?: Record<string, unknown> }[]) => ({ type: 'text', text: t, ...(marks ? { marks } : {}) })
const p = (...content: unknown[]) => ({ type: 'paragraph', content })
const doc = (...content: unknown[]) => ({ type: 'doc', content })

let nextId = 0
function seg(content: Record<string, unknown>, x = 0, y = 0): ExportSegment {
  return { id: `s${nextId++}`, x, y, w: 300, h: 100, borderColor: null, fillColor: null, content }
}

/** The Markdown for one segment, without the title line. */
function md(content: Record<string, unknown>): string {
  return pageToMarkdown({ title: 'T', segments: [seg(content)], filesDir: 'T_files' }).markdown.replace(/^# T\n\n/, '')
}

describe('pageToMarkdown — page structure (AC5)', () => {
  it('a page with no segments is just its title', () => {
    expect(pageToMarkdown({ title: 'Empty page', segments: [], filesDir: 'x' })).toEqual({ markdown: '# Empty page\n', files: [] })
  })

  it('writes segments in reading order (y, then x), separated by a blank line', () => {
    const segments = [seg(doc(p(text('third'))), 0, 300), seg(doc(p(text('second'))), 400, 10), seg(doc(p(text('first'))), 20, 10)]
    expect(pageToMarkdown({ title: 'Order', segments, filesDir: 'x' }).markdown).toBe('# Order\n\nfirst\n\nsecond\n\nthird\n')
  })

  it('skips empty segments', () => {
    const segments = [seg(doc(p(text('a'))), 0, 0), seg(doc({ type: 'paragraph' }), 0, 50), seg(doc(p(text('b'))), 0, 100)]
    expect(pageToMarkdown({ title: 'T', segments, filesDir: 'x' }).markdown).toBe('# T\n\na\n\nb\n')
  })

  it('escapes Markdown syntax in the title', () => {
    expect(pageToMarkdown({ title: '#1 *draft* [v2]', segments: [], filesDir: 'x' }).markdown).toBe('# \\#1 \\*draft\\* \\[v2\\]\n')
  })

  it('falls back to plain text for content the schema cannot read', () => {
    expect(md(doc({ type: 'paragraph', content: [{ type: 'text', text: 'kept', marks: [{ type: 'noSuchMark' }] }] }))).toBe('kept\n')
  })
})

describe('pageToMarkdown — nodes (AC5)', () => {
  it('headings 1–3', () => {
    expect(md(doc({ type: 'heading', attrs: { level: 1 }, content: [text('One')] }, { type: 'heading', attrs: { level: 3 }, content: [text('Three')] }))).toBe(
      '# One\n\n### Three\n',
    )
  })

  // An underscore inside a word isn't emphasis in CommonMark, so it stays as typed.
  it('paragraphs, escaping literal Markdown characters', () => {
    expect(md(doc(p(text('2 * 3 = 6 and a_b')), p(text('next'))))).toBe('2 \\* 3 = 6 and a_b\n\nnext\n')
  })

  it('bullet lists, nested', () => {
    const li = (...c: unknown[]) => ({ type: 'listItem', content: c })
    const out = md(doc({ type: 'bulletList', content: [li(p(text('a')), { type: 'bulletList', content: [li(p(text('a1')))] }), li(p(text('b')))] }))
    expect(out).toBe('- a\n  - a1\n- b\n')
  })

  it('numbered lists keep their start number', () => {
    const li = (t: string) => ({ type: 'listItem', content: [p(text(t))] })
    expect(md(doc({ type: 'orderedList', attrs: { start: 3 }, content: [li('c'), li('d')] }))).toBe('3. c\n4. d\n')
  })

  it('task lists as - [ ] / - [x]', () => {
    const item = (t: string, checked: boolean) => ({ type: 'taskItem', attrs: { checked }, content: [p(text(t))] })
    expect(md(doc({ type: 'taskList', content: [item('todo', false), item('done', true)] }))).toBe('- [ ] todo\n- [x] done\n')
  })

  it('a task list right after a bullet list stays a separate list', () => {
    const li = { type: 'listItem', content: [p(text('a'))] }
    const task = { type: 'taskItem', attrs: { checked: false }, content: [p(text('t'))] }
    expect(md(doc({ type: 'bulletList', content: [li] }, { type: 'taskList', content: [task] }))).toBe('- a\n\n* [ ] t\n')
  })

  it('quotes', () => {
    expect(md(doc({ type: 'blockquote', content: [p(text('quoted')), p(text('more'))] }))).toBe('> quoted\n>\n> more\n')
  })

  it('code blocks keep their language and are not escaped', () => {
    expect(md(doc({ type: 'codeBlock', attrs: { language: 'js' }, content: [text('const a = b * 2\nlog(a)')] }))).toBe(
      '```js\nconst a = b * 2\nlog(a)\n```\n',
    )
  })

  it('a code block containing ``` gets a longer fence', () => {
    expect(md(doc({ type: 'codeBlock', attrs: { language: null }, content: [text('```\nx')] }))).toBe('````\n```\nx\n````\n')
  })

  it('horizontal rules', () => {
    expect(md(doc(p(text('a')), { type: 'horizontalRule' }, p(text('b'))))).toBe('a\n\n---\n\nb\n')
  })

  it('hard breaks', () => {
    expect(md(doc(p(text('line 1'), { type: 'hardBreak' }, text('line 2'))))).toBe('line 1\\\nline 2\n')
  })

  it('tables as GFM pipe tables, escaping pipes and joining multi-line cells', () => {
    const cell = (type: string, t: string) => ({ type, content: [p(text(t))] })
    const row = (...cells: unknown[]) => ({ type: 'tableRow', content: cells })
    const table = {
      type: 'table',
      content: [
        row(cell('tableHeader', 'Name'), cell('tableHeader', 'Value')),
        row(cell('tableCell', 'a|b'), { type: 'tableCell', content: [p(text('1')), p(text('2'))] }),
        row(cell('tableCell', 'bold'), { type: 'tableCell', content: [{ type: 'paragraph' }] }),
      ],
    }
    expect(md(doc(table))).toBe('| Name | Value |\n| --- | --- |\n| a\\|b | 1<br>2 |\n| bold |  |\n')
  })

  it('images become ![name](files/name) and are listed for copying', () => {
    const image = { type: 'attachmentBlock', attrs: { attachmentId: 'att-1', mode: 'embed', fileName: 'my photo.png', mimeType: 'image/png', size: 3 } }
    const result = pageToMarkdown({ title: 'P', segments: [seg(doc(image))], filesDir: 'P_files' })
    expect(result.markdown).toBe('# P\n\n![my photo.png](P_files/my%20photo.png)\n')
    expect(result.files).toEqual([{ name: 'my photo.png', attachmentId: 'att-1' }])
  })

  it('other attachments become links; clashing names are made unique', () => {
    const file = (id: string) => ({ type: 'attachmentBlock', attrs: { attachmentId: id, mode: 'file', fileName: 'report.pdf', mimeType: 'application/pdf' } })
    const result = pageToMarkdown({ title: 'P', segments: [seg(doc(file('a'), file('b')))], filesDir: 'P_files' })
    expect(result.markdown).toBe('# P\n\n[report.pdf](P_files/report.pdf)\n\n[report.pdf](P_files/report%20(2).pdf)\n')
    expect(result.files.map((f) => f.name)).toEqual(['report.pdf', 'report (2).pdf'])
  })

  it('plugin blocks become a placeholder with the plugin name', () => {
    const block = { type: 'pluginBlock', attrs: { pluginId: 'com.flownote.spreadsheet', blockType: 'spreadsheet', blockId: 'b1', attrs: {} } }
    const out = pageToMarkdown({ title: 'P', segments: [seg(doc(block))], filesDir: 'x', pluginName: () => 'Spreadsheet' }).markdown
    expect(out).toBe('# P\n\n*\\[Spreadsheet\\]*\n')
  })

  it('the ink drawing is exported as an image at the end', () => {
    const result = pageToMarkdown({ title: 'P', segments: [seg(doc(p(text('hi'))))], filesDir: 'P_files', inkDataUrl: 'data:image/png;base64,AAAA' })
    expect(result.markdown).toBe('# P\n\nhi\n\n![Drawing](P_files/drawing.png)\n')
    expect(result.files).toEqual([{ name: 'drawing.png', dataBase64: 'AAAA' }])
  })
})

describe('pageToMarkdown — marks (AC5)', () => {
  it('bold, italic, strike, inline code', () => {
    expect(
      md(doc(p(text('b', [{ type: 'bold' }]), text(' '), text('i', [{ type: 'italic' }]), text(' '), text('s', [{ type: 'strike' }]), text(' '), text('a*b', [{ type: 'code' }])))),
    ).toBe('**b** *i* ~~s~~ `a*b`\n')
  })

  it('underline becomes <u>…</u>', () => {
    expect(md(doc(p(text('u', [{ type: 'underline' }]))))).toBe('<u>u</u>\n')
  })

  it('colour, highlight, font and sub/superscript fall back to plain text', () => {
    const marks = [
      { type: 'textStyle', attrs: { color: '#ff0000', fontFamily: 'Georgia', fontSize: '20px' } },
      { type: 'highlight', attrs: { color: '#ffff00' } },
    ]
    expect(md(doc(p(text('plain', marks), text('2', [{ type: 'superscript' }]), text('x', [{ type: 'subscript' }]))))).toBe('plain2x\n')
  })

  it('nested marks close in the right order', () => {
    expect(md(doc(p(text('both', [{ type: 'bold' }, { type: 'italic' }]))))).toBe('***both***\n')
  })
})

describe('orderSegments', () => {
  it('sorts by y then x without changing the input', () => {
    const input = [{ x: 5, y: 1 }, { x: 1, y: 1 }, { x: 0, y: 0 }]
    expect(orderSegments(input)).toEqual([{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 5, y: 1 }])
    expect(input[0]).toEqual({ x: 5, y: 1 })
  })
})

describe('safeFileName', () => {
  it('replaces characters not allowed in file names', () => {
    expect(safeFileName('a/b\\c:d*e?"f<g>h|i')).toBe('a_b_c_d_e__f_g_h_i')
  })
  it('drops trailing dots and spaces, and falls back when nothing is left', () => {
    expect(safeFileName('notes. . ')).toBe('notes')
    expect(safeFileName('...')).toBe('Untitled')
    expect(safeFileName('', 'page')).toBe('page')
  })
  it('avoids Windows device names', () => {
    expect(safeFileName('CON')).toBe('_CON')
  })
})

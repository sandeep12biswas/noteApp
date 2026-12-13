// Page → Markdown (issue #34). A page is a set of segments, each holding a
// TipTap/ProseMirror JSON document; this turns them into one GitHub-flavoured
// Markdown file using prosemirror-markdown's serializer (via `@tiptap/pm`)
// with node specs for FlowNote's own node names (`codeBlock`, `taskItem`,
// tables, attachments, plugin blocks…) rather than a hand-rolled walker.
//
// Formatting Markdown can't express (text colour, highlight, font, size,
// alignment, sub/superscript, segment colours) is dropped, leaving the plain
// text; underline is written as `<u>…</u>`, which GitHub and VS Code render.
import { getSchema } from '@tiptap/core'
import { MarkdownSerializer, type MarkdownSerializerState } from '@tiptap/pm/markdown'
import { Node as PMNode, type Mark, type Schema } from '@tiptap/pm/model'
import type { ExportFile } from '@flownote/ipc-adapter'
import { segmentEditorExtensions } from '../canvas/segmentEditorExtensions'
import { segmentText } from '../canvas/segmentText'

/** The parts of a segment an export needs. */
export interface ExportSegment {
  id: string
  x: number
  y: number
  w: number
  h: number
  borderColor: string | null
  fillColor: string | null
  content: Record<string, unknown>
}

/** Reading order: top to bottom, then left to right — the same order linear mode shows (LinearRoot.tsx). */
export function orderSegments<T extends { y: number; x: number }>(segments: readonly T[]): T[] {
  return [...segments].sort((a, b) => a.y - b.y || a.x - b.x)
}

/** Characters that aren't allowed in a file name on Windows, macOS or Linux, plus control characters. */
// eslint-disable-next-line no-control-regex
const UNSAFE_FILE_CHARS = /[<>:"/\\|?*\u0000-\u001f]/g

/** Makes `name` safe to use as a file name: forbidden characters become `_`, trailing dots/spaces go, and an empty result becomes `fallback`. */
export function safeFileName(name: string, fallback = 'Untitled'): string {
  const cleaned = name.replace(UNSAFE_FILE_CHARS, '_').replace(/[. ]+$/, '').trim()
  if (!cleaned || /^\.+$/.test(cleaned)) return fallback
  // Windows reserves these device names whatever the extension.
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(cleaned)) return `_${cleaned}`
  return cleaned
}

/** `a.png`, `a (2).png`, `a (3).png`… — the first name not already in `taken` (compared ignoring case, as Windows and macOS do). */
function uniqueName(name: string, taken: Set<string>): string {
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  let candidate = name
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${stem} (${n})${ext}`
  taken.add(candidate.toLowerCase())
  return candidate
}

/** A relative link target: each path part percent-encoded, so spaces and brackets don't end the link early. */
function linkTarget(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/')
}

/** `[`, `]` and `\` escaped, for text inside a link's or image's brackets. */
function escapeLinkText(text: string): string {
  return text.replace(/[\\[\]]/g, '\\$&')
}

let cachedSchema: Schema | null = null
/** The same schema every segment editor uses (segmentEditorExtensions.ts), so any saved segment parses. */
function exportSchema(): Schema {
  cachedSchema ??= getSchema(segmentEditorExtensions)
  return cachedSchema
}

interface SerializeContext {
  /** Attachment id → its path relative to the `.md` file. */
  attachmentPaths: Map<string, string>
  pluginName: (pluginId: string) => string | undefined
}

/** Renders one table cell's content on a single line, as a GFM pipe table needs: line breaks become `<br>`, pipes are escaped. */
function cellMarkdown(serializer: MarkdownSerializer, cell: PMNode): string {
  return serializer
    .serialize(cell, { tightLists: true })
    .trim()
    .replace(/\n+/g, '<br>')
    .replace(/\|/g, '\\|')
}

/**
 * `-`, unless the block just before is a different kind of `-` list (a
 * bullet list right before a task list, or the reverse): Markdown would
 * merge the two into one list, so this one uses `*`, which starts a new list.
 */
function listBullet(parent: PMNode, index: number): '-' | '*' {
  const previous = index > 0 ? parent.child(index - 1) : null
  const current = parent.child(index)
  const dashLists = ['bulletList', 'taskList']
  return previous && previous.type !== current.type && dashLists.includes(previous.type.name) ? '*' : '-'
}

function buildSerializer(schema: Schema, ctx: SerializeContext): MarkdownSerializer {
  // Filled in below; table cells need to call back into the finished serializer.
  let serializer: MarkdownSerializer | null = null

  const nodes: Record<string, (state: MarkdownSerializerState, node: PMNode, parent: PMNode, index: number) => void> = {
    doc(state, node) {
      state.renderContent(node)
    },
    paragraph(state, node) {
      state.renderInline(node)
      state.closeBlock(node)
    },
    heading(state, node) {
      state.write(`${'#'.repeat(Math.min(6, Math.max(1, Number(node.attrs.level) || 1)))} `)
      state.renderInline(node, false)
      state.closeBlock(node)
    },
    blockquote(state, node) {
      state.wrapBlock('> ', null, node, () => state.renderContent(node))
    },
    codeBlock(state, node) {
      // A fence longer than any run of backticks inside the code.
      const runs = node.textContent.match(/`{3,}/g)
      const fence = runs ? '`'.repeat(Math.max(...runs.map((r) => r.length)) + 1) : '```'
      const language = typeof node.attrs.language === 'string' ? node.attrs.language : ''
      state.write(`${fence}${language}\n`)
      state.text(node.textContent, false)
      state.ensureNewLine()
      state.write(fence)
      state.closeBlock(node)
    },
    horizontalRule(state, node) {
      state.write('---')
      state.closeBlock(node)
    },
    hardBreak(state, node, parent, index) {
      // A trailing break has nothing to break before; Markdown would show a stray backslash.
      for (let i = index + 1; i < parent.childCount; i++) {
        if (parent.child(i).type !== node.type) {
          state.write('\\\n')
          return
        }
      }
    },
    bulletList(state, node, parent, index) {
      const bullet = listBullet(parent, index)
      state.renderList(node, '  ', () => `${bullet} `)
    },
    orderedList(state, node) {
      const start = Number(node.attrs.start) || 1
      const width = String(start + node.childCount - 1).length
      const indent = ' '.repeat(width + 2)
      state.renderList(node, indent, (i) => `${String(start + i).padStart(width, ' ')}. `)
    },
    listItem(state, node) {
      state.renderContent(node)
    },
    taskList(state, node, parent, index) {
      const bullet = listBullet(parent, index)
      state.renderList(node, '  ', () => `${bullet} `)
    },
    taskItem(state, node) {
      state.write(node.attrs.checked ? '[x] ' : '[ ] ')
      state.renderContent(node)
    },
    table(state, node) {
      if (!serializer) return
      const rows: string[][] = []
      node.forEach((row) => {
        const cells: string[] = []
        row.forEach((cell) => cells.push(cellMarkdown(serializer!, cell)))
        rows.push(cells)
      })
      const columns = Math.max(1, ...rows.map((r) => r.length))
      const line = (cells: string[]) =>
        `| ${Array.from({ length: columns }, (_, i) => cells[i] ?? '').join(' | ')} |`
      // GFM needs a header row: the table's first row is one (issue #37 tables always start with a header row).
      const [header = [], ...body] = rows
      state.write(line(header))
      state.ensureNewLine()
      state.write(`| ${Array.from({ length: columns }, () => '---').join(' | ')} |`)
      for (const row of body) {
        state.ensureNewLine()
        state.write(line(row))
      }
      state.closeBlock(node)
    },
    // Only ever rendered through `table` above; listed so the serializer knows them.
    tableRow() {},
    tableHeader() {},
    tableCell() {},
    attachmentBlock(state, node) {
      const id = typeof node.attrs.attachmentId === 'string' ? node.attrs.attachmentId : ''
      const name = String(node.attrs.fileName || 'attachment')
      const path = ctx.attachmentPaths.get(id)
      const isImage = String(node.attrs.mimeType ?? '').startsWith('image/')
      if (!path) state.write(`*${escapeLinkText(name)} (attachment not found)*`)
      else state.write(`${isImage ? '!' : ''}[${escapeLinkText(name)}](${linkTarget(path)})`)
      state.closeBlock(node)
    },
    pluginBlock(state, node) {
      const pluginId = typeof node.attrs.pluginId === 'string' ? node.attrs.pluginId : ''
      const blockType = typeof node.attrs.blockType === 'string' ? node.attrs.blockType : ''
      const label = ctx.pluginName(pluginId) ?? (blockType || pluginId || 'Plugin block')
      state.write(`*\\[${escapeLinkText(label)}\\]*`)
      state.closeBlock(node)
    },
    text(state, node) {
      state.text(node.text ?? '')
    },
  }
  // Any node type added to the editor later still exports its text rather than throwing.
  for (const name of Object.keys(schema.nodes)) {
    nodes[name] ??= (state, node) => {
      if (node.isTextblock) {
        state.renderInline(node)
        state.closeBlock(node)
      } else if (node.isLeaf) {
        state.closeBlock(node)
      } else {
        state.renderContent(node)
      }
    }
  }

  type MarkSpec = {
    open: string | ((state: MarkdownSerializerState, mark: Mark) => string)
    close: string | ((state: MarkdownSerializerState, mark: Mark) => string)
    mixable?: boolean
    expelEnclosingWhitespace?: boolean
    escape?: boolean
  }
  const marks: Record<string, MarkSpec> = {
    bold: { open: '**', close: '**', mixable: true, expelEnclosingWhitespace: true },
    italic: { open: '*', close: '*', mixable: true, expelEnclosingWhitespace: true },
    strike: { open: '~~', close: '~~', mixable: true, expelEnclosingWhitespace: true },
    underline: { open: '<u>', close: '</u>', mixable: true, expelEnclosingWhitespace: true },
    code: { open: '`', close: '`', escape: false },
    link: {
      open: '[',
      close: (_state, mark) => `](${String(mark.attrs.href ?? '').replace(/[()]/g, '\\$&')})`,
    },
  }
  // Colour, highlight, font, size, sub/superscript…: no Markdown form, so plain text.
  for (const name of Object.keys(schema.marks)) marks[name] ??= { open: '', close: '' }

  serializer = new MarkdownSerializer(nodes, marks)
  return serializer
}

/** Walks a TipTap JSON document, calling `visit` for every node object. */
function walkJson(node: unknown, visit: (n: Record<string, unknown>) => void): void {
  if (!node || typeof node !== 'object') return
  const n = node as Record<string, unknown>
  visit(n)
  if (Array.isArray(n.content)) for (const child of n.content) walkJson(child, visit)
}

export interface MarkdownExportInput {
  title: string
  segments: readonly ExportSegment[]
  /** The folder next to the `.md` that attachments and the drawing are copied into, e.g. `Meeting notes_files`. */
  filesDir: string
  /** The page's ink layer as a PNG data URL, if it has one — exported as an image at the end. */
  inkDataUrl?: string | null
  /** A plugin's display name, for its blocks' placeholder. */
  pluginName?: (pluginId: string) => string | undefined
}

export interface MarkdownExport {
  markdown: string
  /** Files to put in `filesDir`: attachments (copied by id) and the drawing (inline bytes). */
  files: ExportFile[]
}

/**
 * Converts a page to Markdown: the title as `# Title`, then each segment in
 * reading order, separated by a blank line. Attachments are linked from
 * `filesDir/` and listed in `files` so the caller can copy them there.
 */
export function pageToMarkdown(input: MarkdownExportInput): MarkdownExport {
  const schema = exportSchema()
  const files: ExportFile[] = []
  const taken = new Set<string>()
  const attachmentPaths = new Map<string, string>()
  const ordered = orderSegments(input.segments)

  // Attachments in reading order, each under a unique, safe name.
  for (const segment of ordered) {
    walkJson(segment.content, (n) => {
      if (n.type !== 'attachmentBlock') return
      const attrs = (n.attrs ?? {}) as Record<string, unknown>
      const id = typeof attrs.attachmentId === 'string' ? attrs.attachmentId : ''
      if (!id || attachmentPaths.has(id)) return
      const name = uniqueName(safeFileName(String(attrs.fileName || 'attachment'), 'attachment'), taken)
      attachmentPaths.set(id, `${input.filesDir}/${name}`)
      files.push({ name, attachmentId: id })
    })
  }

  const serializer = buildSerializer(schema, {
    attachmentPaths,
    pluginName: input.pluginName ?? (() => undefined),
  })

  const blocks: string[] = [`# ${escapeHeading(input.title.trim() || 'Untitled')}`]
  for (const segment of ordered) {
    let text: string
    try {
      text = serializer.serialize(PMNode.fromJSON(schema, segment.content), { tightLists: true })
    } catch {
      // Content this schema can't read (e.g. from a newer version) still exports as plain text.
      text = segmentText(segment.content)
    }
    if (text.trim()) blocks.push(text.trim())
  }

  const ink = input.inkDataUrl ? /^data:image\/png;base64,(.+)$/.exec(input.inkDataUrl)?.[1] : undefined
  if (ink) {
    const name = uniqueName('drawing.png', taken)
    files.push({ name, dataBase64: ink })
    blocks.push(`![Drawing](${linkTarget(`${input.filesDir}/${name}`)})`)
  }

  return { markdown: `${blocks.join('\n\n')}\n`, files }
}

/** A title can hold Markdown syntax characters; escape the ones that would change its meaning. */
function escapeHeading(title: string): string {
  return title.replace(/[\\`*_[\]<>#]/g, '\\$&').replace(/\s+/g, ' ')
}

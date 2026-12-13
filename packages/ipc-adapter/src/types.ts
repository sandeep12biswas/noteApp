// IPCAdapter — the one and only backend-call surface for the frontend.
// packages/frontend must never call invoke() or ipcRenderer directly (DESIGN.md §3.3).
// Fill in Page / Segment / Block / SearchResult / SyncEvent / PluginManifest with the
// shared types once they're defined (likely generated via tauri-specta for the Tauri
// side, mirrored by hand or via electron-trpc types for the Electron side).

// Matches the `pages` table (DESIGN.md §7.2) and generated/tauri-bindings.ts's
// `PageDto` — both flownote-electron's protocol.rs and flownote-tauri's
// commands.rs return exactly this shape for getPage (DESIGN.md §10 "IPCAdapter
// type drift"). Timestamps are epoch milliseconds.
export interface Page {
  id: string
  notebookId: string
  title: string
  mode: 'canvas' | 'linear'
  createdAt: number
  updatedAt: number
  /** The page's own editor background (`#rrggbb`, light mode only), or null to use the app-wide default. */
  background: string | null
}

// `folderId` isn't on the shared `PageDto`/`get_page` response yet (DESIGN.md
// §10 "IPCAdapter type drift" — keep Page's on-the-wire shape stable),
// hence the separate input type `savePage`/`listPages` use.

// Matches packages/frontend/src/store/canvasStore.ts's `Segment` (minus
// `createdAt`/`updatedAt`, which the backend owns) and both
// flownote-electron's protocol.rs / flownote-tauri's commands.rs
// `save_segment`/`SegmentInput` — DESIGN.md §4.1/§7.1. `content` is the
// TipTap JSON document, passed through as an opaque value; see the V2
// migration's notes on why it isn't decomposed into `blocks` rows yet.
export interface Segment {
  id: string
  pageId: string
  x: number
  y: number
  w: number
  h: number
  zIndex: number
  borderColor: string | null
  fillColor: string | null
  content: Record<string, unknown>
}

// Matches notebookStore.ts's `Folder` — DESIGN.md §2.1.
export interface Folder {
  id: string
  name: string
  parentId: string | null
  icon: string | null
  expanded: boolean
}

export interface Block {
  id: string
  segmentId: string
  // TODO
}

// File attachment support (EXECUTION_PLAN.md "Features") — a segment can
// hold zero or more attachments, referenced by id from an `attachmentBlock`
// node inside that segment's TipTap content
// (packages/frontend/src/canvas/attachmentBlockNode.tsx). This carries only
// metadata; the actual bytes live on disk, served to the renderer via the
// `flownote-attachment://<id>` scheme (apps/electron/src/main.ts) rather
// than round-tripped through this IPC layer as JSON.
export interface Attachment {
  id: string
  fileName: string
  mimeType: string
  size: number
}

export interface SearchResult {
  pageId: string
  segmentId: string
  snippet: string
}

// ---- Sync (flownote_core::sync::service, step S5) ----

/** Where this device syncs to: nowhere, a folder on this computer, or a cloud drive. */
export type SyncTarget = 'none' | 'folder' | 'onedrive' | 'gdrive'

/** The targets that need a sign-in (`signInSync`). */
export type SyncCloudTarget = 'onedrive' | 'gdrive'

/**
 * - `off`: no target chosen;
 * - `needsSignIn`: a cloud drive is chosen but not signed in (or the sign-in expired or was revoked);
 * - `needsPassphrase`: a target is chosen but this device hasn't joined its vault;
 * - `syncing`: a cycle is running;
 * - `heldBack`: another device's changes would delete a lot, waiting for `confirmSyncMassDelete()`;
 * - `error`: the last cycle failed (`lastError`); automatic cycles retry after a minute;
 * - `idle`: up to date as of `lastSyncAt`.
 */
export type SyncState = 'off' | 'needsSignIn' | 'needsPassphrase' | 'syncing' | 'heldBack' | 'error' | 'idle'

/** Sync settings and state. The passphrase key and any tokens are never included. */
export interface SyncStatus {
  state: SyncState
  target: SyncTarget
  /** The sync folder, when `target` is `folder`. */
  folderPath: string | null
  /** The signed-in account (e-mail), when `target` is a cloud drive. */
  accountLabel: string | null
  /** A sign-in is waiting in the browser. */
  signingIn: boolean
  deviceId: string
  deviceName: string
  /** Joined the target's vault, and sync is on. */
  connected: boolean
  /** Epoch ms of the last successful cycle. */
  lastSyncAt: number | null
  lastError: string | null
  heldBack: {
    deviceId: string
    deviceName: string | null
    pagesDeleted: number
    pagesTotal: number
    segmentsDeleted: number
    segmentsTotal: number
  } | null
  /** Cloud files that couldn't be read (that device's later changes wait behind them). */
  quarantined: number
  /** Change files that can't be applied yet. */
  waiting: number
  /** The other devices seen in the sync folder. */
  peers: Array<{ deviceId: string; name: string | null; lastSeenAt: number | null }>
  /** While `needsPassphrase`: whether the target already has a vault (join it) or not (this device creates it). `null` if unknown. */
  vaultExists: boolean | null
}

/** Choosing a different target forgets the sign-in and the passphrase key, so `signInSync()` (cloud) and `connectSync()` are needed again. */
export interface SyncConfigInput {
  target?: SyncTarget
  /** Required with `target: 'folder'`: an existing folder's full path. */
  folderPath?: string
  deviceName?: string
}

/**
 * Pushed by the backend:
 * - `status` on every change of `SyncStatus`;
 * - `docsChanged` after another device's changes were applied: the pages
 *   whose segments/ink/attachments changed, whether folders, the page
 *   list or the dictionary did (`folders`), and whether the table templates
 *   did (`templates`; absent from backends older than #50);
 * - `conflict` when concurrent edits to one segment were kept as conflict copies;
 * - `signIn` when a cloud sign-in is waiting in the browser at `url` (to show
 *   as a link in case the browser didn't open).
 */
export type SyncEvent =
  | { type: 'status'; status: SyncStatus }
  | { type: 'docsChanged'; pageIds: string[]; folders: boolean; templates?: boolean }
  | { type: 'conflict'; segmentIds: string[] }
  | { type: 'signIn'; url: string }

// Matches `flownote-plugin.json` (DESIGN.md §9.3) plus the two columns
// `plugins` (Rust) tracks itself (`enabled`, `installedAt`) — both
// `install_plugin` and `get_installed_plugins` return this full shape so
// `PluginManager` never needs a second round-trip to read a plugin's
// declared permissions/extensionPoints/entry before creating its iframe.
/** The wire protocol a provider speaks (flownote_core::ai). `openai_compatible` also covers Ollama, LM Studio, OpenRouter, Mistral, Groq, …. */
export type AiProviderKind = 'anthropic' | 'gemini' | 'openai_compatible'

/** A saved table template (issue #38): a table layout to insert again on any page. `table` is the TipTap `table` node. */
export interface TableTemplate {
  name: string
  table: Record<string, unknown>
  /** Whether the body cells' text was saved too (otherwise only the structure and header row). */
  includesContents: boolean
  /** Unix seconds. */
  updatedAt: number
}

export type TableTemplateInput = Omit<TableTemplate, 'updatedAt'>

/** A configured AI provider, as listed. The API key itself is never returned — only whether one is stored. */
export interface AiProvider {
  id: string
  kind: AiProviderKind
  name: string
  baseUrl: string
  model: string
  hasApiKey: boolean
  isDefault: boolean
}

/**
 * Adds or edits a provider. Blank `baseUrl`/`model` fall back to the kind's
 * defaults. `apiKey`: a string sets it, `null` clears it, omitted keeps the
 * stored one (so an edit form never needs to send the key back).
 */
export interface AiProviderInput {
  id: string
  kind: AiProviderKind
  name: string
  baseUrl?: string
  model?: string
  apiKey?: string | null
}

// ---- Page export (issue #34) ----

/** A file to write into an export's `filesDir`: an attachment copied by id, or bytes given inline (the drawing). */
export interface ExportFile {
  /** The file name inside `filesDir` — already made safe and unique by the caller. */
  name: string
  attachmentId?: string
  dataBase64?: string
}

export interface MarkdownExportRequest {
  /** Suggested file name for the Save dialog, e.g. `Meeting notes.md`. */
  suggestedName: string
  /** The folder the Save dialog opens in (the last one used), if any. */
  defaultDir?: string | null
  markdown: string
  /** The sibling folder the `.md` links files from, e.g. `Meeting notes_files`. Only created when `files` isn't empty. */
  filesDir: string
  files: ExportFile[]
}

export interface PdfExportRequest {
  suggestedName: string
  defaultDir?: string | null
  /** A complete, self-contained HTML document (images inlined) to print. */
  html: string
}

/**
 * - `{ path }`: written to `path`;
 * - `{ printDialog: true }`: handed to the system print dialog instead (Tauri — choose "Save as PDF" there);
 * - `null`: the user cancelled the Save dialog.
 */
export type ExportResult = { path: string } | { printDialog: true } | null

export interface PluginManifest {
  id: string
  name: string
  version: string
  description: string
  author: string
  entry: string
  sdkVersion: string
  permissions: string[]
  extensionPoints: string[]
  minAppVersion: string
  enabled: boolean
  installedAt: number
}

export interface IPCAdapter {
  getPage(pageId: string): Promise<Page>
  saveFolder(folder: Folder): Promise<void>
  listFolders(): Promise<Folder[]>
  savePage(page: { id: string; folderId: string; title: string }): Promise<void>
  listPages(folderId: string): Promise<Page[]>
  deletePage(id: string): Promise<void>
  deleteFolder(id: string): Promise<void>
  listSegments(pageId: string): Promise<Segment[]>
  saveSegment(seg: Segment): Promise<void>
  saveSegmentsBatch(segs: Segment[]): Promise<void>
  deleteSegment(id: string): Promise<void>
  saveBlock(block: Block): Promise<void>
  saveAttachment(id: string, segmentId: string, fileName: string, mimeType: string, dataBase64: string): Promise<Attachment>
  getAttachment(id: string): Promise<Attachment & { path: string }>
  deleteAttachment(id: string): Promise<void>
  /** Opens the attachment's file with the OS's default handler (Electron's `shell.openPath`) — not supported on every platform's IPCAdapter yet. */
  openAttachment(id: string): Promise<void>
  saveInkLayer(pageId: string, dataUrl: string): Promise<void>
  getInkLayer(pageId: string): Promise<string | null>
  addDictionaryWord(word: string): Promise<void>
  listDictionaryWords(): Promise<string[]>
  /** Table templates (issue #38), app-wide, sorted by name. */
  listTableTemplates(): Promise<TableTemplate[]>
  /** Saves a template, replacing any with the same name (ignoring case) — callers confirm overwrites first. */
  saveTableTemplate(template: TableTemplateInput): Promise<void>
  /** Rejects if `to` is another template's name. */
  renameTableTemplate(from: string, to: string): Promise<void>
  deleteTableTemplate(name: string): Promise<void>
  mergeSegments(idA: string, idB: string): Promise<void>
  search(query: string, notebookId: string): Promise<SearchResult[]>
  setPageMode(pageId: string, mode: 'canvas' | 'linear'): Promise<void>
  /** Sets a page's own editor background (`#rrggbb`), or clears it with null so the page uses the app-wide default. */
  setPageBackground(pageId: string, background: string | null): Promise<void>
  // Sync (step S5). Each settings call resolves to the new status.
  getSyncStatus(): Promise<SyncStatus>
  configureSync(input: SyncConfigInput): Promise<SyncStatus>
  /**
   * Signs in to a cloud drive in the system browser and makes it the target.
   * Resolves when the browser comes back; rejects if declined, cancelled
   * (`cancelSyncSignIn`) or timed out. Then `connectSync()` — unless it was
   * the same account again, which carries on syncing.
   */
  signInSync(target: SyncCloudTarget): Promise<SyncStatus>
  cancelSyncSignIn(): Promise<SyncStatus>
  /** Joins the target's vault (creating it on the first device). Rejects with a message starting "Wrong passphrase" if it doesn't match. */
  connectSync(passphrase: string): Promise<SyncStatus>
  syncNow(): Promise<SyncStatus>
  confirmSyncMassDelete(): Promise<SyncStatus>
  /** Stops syncing; notes stay on this device and in the sync folder. */
  disconnectSync(): Promise<SyncStatus>
  /** The OS "choose a folder" dialog; `null` if cancelled. Rejects where there's none (Tauri, for now) — type the path instead. */
  pickFolder(): Promise<string | null>
  /**
   * Page export (issue #34). Shows the Save dialog, then writes the `.md`
   * and copies `files` into `filesDir` next to it. Resolves to the written
   * path, or null if cancelled; rejects with a readable message if writing
   * fails (e.g. a read-only folder).
   */
  exportMarkdown(request: MarkdownExportRequest): Promise<ExportResult>
  /** Prints `html` to a PDF chosen in the Save dialog — or, where the shell can't, opens the print dialog. */
  exportPdf(request: PdfExportRequest): Promise<ExportResult>
  /** Shows `path` in the system file manager. */
  revealInFolder(path: string): Promise<void>
  /** The running app's version and OS, for Help ▸ About FlowNote (#79). */
  getAppInfo(): Promise<AppInfo>
  /**
   * Opens the FlowNote Guide PDF that ships with this copy of the app in the
   * system's PDF viewer (#80). Rejects with a readable message if the guide
   * isn't installed.
   */
  openUserManual(): Promise<void>
  /** Subscribes to sync events; returns the unsubscribe function. */
  onSyncEvent(handler: (event: SyncEvent) => void): () => void
  /**
   * Streams generated text for `prompt` (with the current segment's text as
   * `context`) from `providerId`, or the default provider. Requests are made
   * by the Rust backend; API keys never reach the frontend. Stopping the
   * iteration early (`break`) cancels the request.
   */
  aiComplete(prompt: string, context: string, providerId?: string): AsyncIterableIterator<string>
  listAiProviders(): Promise<AiProvider[]>
  saveAiProvider(provider: AiProviderInput): Promise<AiProvider>
  deleteAiProvider(id: string): Promise<void>
  setDefaultAiProvider(id: string): Promise<void>
  // Plugin-related IPC (added in v1.4)
  installPlugin(source: string): Promise<PluginManifest>
  uninstallPlugin(id: string): Promise<void>
  setPluginEnabled(id: string, enabled: boolean): Promise<void>
  getInstalledPlugins(): Promise<PluginManifest[]>
  pluginStorageGet(pluginId: string, key: string): Promise<string | null>
  pluginStorageSet(pluginId: string, key: string, value: string): Promise<void>
  pluginStorageDelete(pluginId: string, key: string): Promise<void>
  pluginStorageList(pluginId: string): Promise<string[]>
  /** The Content-Security-Policy for a plugin's documents (DESIGN.md §9.3 — enforces `network:fetch`); `origin` is where plugin files are served from. */
  pluginContentSecurityPolicy(pluginId: string, origin: string): Promise<string>
}

/** The OS FlowNote is running on, as Help ▸ About shows it. */
export type AppPlatform = 'linux' | 'windows' | 'macos'

/**
 * What the running shell reports about itself (#79): the version comes from
 * Electron's `app.getVersion()` / Tauri's `package_info()`, both stamped
 * from the root VERSION file at build time, never from a string in the
 * frontend.
 */
export interface AppInfo {
  version: string
  platform: AppPlatform
}

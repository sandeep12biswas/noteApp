import { createTRPCProxyClient } from '@trpc/client'
import { ipcLink } from 'electron-trpc/renderer'
import { pushIterator } from './pushIterator'
import type { ButtonLayout, ButtonTheme } from './windowChrome'
import type {
  AppInfo,
  ExportResult,
  MarkdownExportRequest,
  PdfExportRequest,
  AiProvider,
  AiProviderInput,
  Attachment,
  Block,
  Folder,
  IPCAdapter,
  Page,
  PluginManifest,
  SearchResult,
  Segment,
  SyncCloudTarget,
  SyncConfigInput,
  SyncEvent,
  SyncStatus,
  TableTemplate,
  TableTemplateInput,
} from './types'

// The renderer-side trpc client's procedure shape, hand-mirrored from
// apps/electron/src/trpc/router.ts's `AppRouter` rather than imported from
// it — apps/electron depends on this package, not the other way around, and
// pulling its type across that boundary would need a shared third package.
// electron-trpc's `ipcLink` is structural at runtime (DESIGN.md §10
// "IPCAdapter type drift" is exactly this risk); keep this type in sync by
// hand when router.ts's procedures change, the same discipline
// contract.test.ts and tauri.test.ts already apply to the Tauri side.
interface ElectronRouter {
  ping: { query: () => Promise<string> }
  getPage: { query: (pageId: string) => Promise<Page> }
  saveFolder: { mutate: (folder: Folder) => Promise<void> }
  listFolders: { query: () => Promise<Folder[]> }
  savePage: { mutate: (page: { id: string; folderId: string; title: string }) => Promise<void> }
  listPages: { query: (folderId: string) => Promise<Page[]> }
  deletePage: { mutate: (id: string) => Promise<void> }
  deleteFolder: { mutate: (id: string) => Promise<void> }
  listSegments: { query: (pageId: string) => Promise<Segment[]> }
  saveSegment: { mutate: (seg: Segment) => Promise<void> }
  saveSegmentsBatch: { mutate: (segs: Segment[]) => Promise<void> }
  deleteSegment: { mutate: (id: string) => Promise<void> }
  saveAttachment: {
    mutate: (input: { id: string; segmentId: string; fileName: string; mimeType: string; dataBase64: string }) => Promise<Attachment>
  }
  getAttachment: { query: (id: string) => Promise<Attachment & { path: string }> }
  deleteAttachment: { mutate: (id: string) => Promise<void> }
  openAttachment: { mutate: (id: string) => Promise<void> }
  saveInkLayer: { mutate: (input: { pageId: string; dataUrl: string }) => Promise<void> }
  getInkLayer: { query: (pageId: string) => Promise<string | null> }
  addDictionaryWord: { mutate: (word: string) => Promise<void> }
  listDictionaryWords: { query: () => Promise<string[]> }
  listTableTemplates: { query: () => Promise<TableTemplate[]> }
  saveTableTemplate: { mutate: (template: TableTemplateInput) => Promise<void> }
  renameTableTemplate: { mutate: (input: { from: string; to: string }) => Promise<void> }
  deleteTableTemplate: { mutate: (name: string) => Promise<void> }
  setPageMode: { mutate: (input: { pageId: string; mode: 'canvas' | 'linear' }) => Promise<void> }
  setPageBackground: { mutate: (input: { pageId: string; background: string | null }) => Promise<void> }
  search: { query: (input: { query: string; notebookId: string }) => Promise<SearchResult[]> }
  installPlugin: { mutate: (source: string) => Promise<PluginManifest> }
  uninstallPlugin: { mutate: (id: string) => Promise<void> }
  setPluginEnabled: { mutate: (input: { id: string; enabled: boolean }) => Promise<void> }
  getInstalledPlugins: { query: () => Promise<PluginManifest[]> }
  pluginStorageGet: { query: (input: { pluginId: string; key: string }) => Promise<string | null> }
  pluginStorageSet: { mutate: (input: { pluginId: string; key: string; value: string }) => Promise<void> }
  pluginStorageDelete: { mutate: (input: { pluginId: string; key: string }) => Promise<void> }
  pluginStorageList: { query: (pluginId: string) => Promise<string[]> }
  pluginContentSecurityPolicy: { query: (input: { pluginId: string; origin: string }) => Promise<string> }
  listAiProviders: { query: () => Promise<AiProvider[]> }
  syncStatus: { query: () => Promise<SyncStatus> }
  syncConfigure: { mutate: (input: SyncConfigInput) => Promise<SyncStatus> }
  syncConnect: { mutate: (passphrase: string) => Promise<SyncStatus> }
  pickFolder: { mutate: () => Promise<string | null> }
  exportMarkdown: { mutate: (request: MarkdownExportRequest) => Promise<ExportResult> }
  exportPdf: { mutate: (request: PdfExportRequest) => Promise<ExportResult> }
  revealInFolder: { mutate: (path: string) => Promise<void> }
  appInfo: { query: () => Promise<AppInfo> }
  openUserManual: { mutate: () => Promise<void> }
  syncSignIn: { mutate: (target: SyncCloudTarget) => Promise<SyncStatus> }
  syncCancelSignIn: { mutate: () => Promise<SyncStatus> }
  syncNow: { mutate: () => Promise<SyncStatus> }
  syncConfirmMassDelete: { mutate: () => Promise<SyncStatus> }
  syncDisconnect: { mutate: () => Promise<SyncStatus> }
  onSyncEvent: {
    subscribe: (input: undefined, handlers: { onData: (event: SyncEvent) => void; onError?: (err: unknown) => void }) => { unsubscribe: () => void }
  }
  saveAiProvider: { mutate: (input: AiProviderInput) => Promise<AiProvider> }
  deleteAiProvider: { mutate: (id: string) => Promise<void> }
  setDefaultAiProvider: { mutate: (id: string) => Promise<void> }
  windowChrome: { query: () => Promise<{ frameless: boolean; rounded?: boolean; layout: ButtonLayout; theme: ButtonTheme | null }> }
  windowIsMaximized: { query: () => Promise<boolean> }
  windowMinimize: { mutate: () => Promise<void> }
  windowToggleMaximize: { mutate: () => Promise<void> }
  windowClose: { mutate: () => Promise<void> }
  aiComplete: {
    subscribe: (
      input: { prompt: string; context: string; providerId?: string },
      handlers: {
        onData: (event: { type: 'text'; text: string } | { type: 'done' }) => void
        onError: (err: unknown) => void
        onComplete?: () => void
      },
    ) => { unsubscribe: () => void }
  }
}

let client: ElectronRouter | null = null
function getClient(): ElectronRouter {
  // `createTRPCProxyClient` has no way to know `ElectronRouter`'s procedures
  // are real trpc router procedures (it isn't a genuine `AnyRouter` — see
  // the module doc above), so its generic is `any` here and the cast below
  // is what actually gives call sites their types.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client ??= createTRPCProxyClient<any>({ links: [ipcLink()] }) as unknown as ElectronRouter
  return client
}

/** The window-control procedures, for windowChrome.ts (they aren't part of IPCAdapter: the title bar isn't app data). */
export function electronWindowApi(): Pick<ElectronRouter, 'windowChrome' | 'windowIsMaximized' | 'windowMinimize' | 'windowToggleMaximize' | 'windowClose'> {
  return getClient()
}

// Backed by electron-trpc, exposed on window.electronTRPC by the Electron
// preload script (apps/electron/src/preload.ts). Every method below is a
// thin pass-through matching apps/electron/src/trpc/router.ts's procedure
// names one-for-one — see that file's module doc for how to add a new one.
export class ElectronIPCAdapter implements IPCAdapter {
  async getPage(pageId: string): Promise<Page> {
    return getClient().getPage.query(pageId)
  }

  async saveFolder(folder: Folder): Promise<void> {
    await getClient().saveFolder.mutate(folder)
  }

  async listFolders(): Promise<Folder[]> {
    return getClient().listFolders.query()
  }

  async savePage(page: { id: string; folderId: string; title: string }): Promise<void> {
    await getClient().savePage.mutate(page)
  }

  async listPages(folderId: string): Promise<Page[]> {
    return getClient().listPages.query(folderId)
  }

  async deletePage(id: string): Promise<void> {
    await getClient().deletePage.mutate(id)
  }

  async deleteFolder(id: string): Promise<void> {
    await getClient().deleteFolder.mutate(id)
  }

  async listSegments(pageId: string): Promise<Segment[]> {
    return getClient().listSegments.query(pageId)
  }

  async saveSegment(seg: Segment): Promise<void> {
    await getClient().saveSegment.mutate(seg)
  }

  async saveSegmentsBatch(segs: Segment[]): Promise<void> {
    await getClient().saveSegmentsBatch.mutate(segs)
  }

  async deleteSegment(id: string): Promise<void> {
    await getClient().deleteSegment.mutate(id)
  }

  async saveAttachment(id: string, segmentId: string, fileName: string, mimeType: string, dataBase64: string): Promise<Attachment> {
    return getClient().saveAttachment.mutate({ id, segmentId, fileName, mimeType, dataBase64 })
  }

  async getAttachment(id: string): Promise<Attachment & { path: string }> {
    return getClient().getAttachment.query(id)
  }

  async deleteAttachment(id: string): Promise<void> {
    await getClient().deleteAttachment.mutate(id)
  }

  async openAttachment(id: string): Promise<void> {
    await getClient().openAttachment.mutate(id)
  }

  async saveBlock(_block: Block): Promise<void> {
    throw new Error('ElectronIPCAdapter.saveBlock not implemented')
  }

  async saveInkLayer(pageId: string, dataUrl: string): Promise<void> {
    await getClient().saveInkLayer.mutate({ pageId, dataUrl })
  }

  async getInkLayer(pageId: string): Promise<string | null> {
    return getClient().getInkLayer.query(pageId)
  }

  async addDictionaryWord(word: string): Promise<void> {
    await getClient().addDictionaryWord.mutate(word)
  }

  async listDictionaryWords(): Promise<string[]> {
    return getClient().listDictionaryWords.query()
  }

  async listTableTemplates(): Promise<TableTemplate[]> {
    return getClient().listTableTemplates.query()
  }

  async saveTableTemplate(template: TableTemplateInput): Promise<void> {
    await getClient().saveTableTemplate.mutate(template)
  }

  async renameTableTemplate(from: string, to: string): Promise<void> {
    await getClient().renameTableTemplate.mutate({ from, to })
  }

  async deleteTableTemplate(name: string): Promise<void> {
    await getClient().deleteTableTemplate.mutate(name)
  }

  async mergeSegments(_idA: string, _idB: string): Promise<void> {
    throw new Error('ElectronIPCAdapter.mergeSegments not implemented')
  }

  async search(query: string, notebookId: string): Promise<SearchResult[]> {
    return getClient().search.query({ query, notebookId })
  }

  async setPageMode(pageId: string, mode: 'canvas' | 'linear'): Promise<void> {
    await getClient().setPageMode.mutate({ pageId, mode })
  }

  async setPageBackground(pageId: string, background: string | null): Promise<void> {
    await getClient().setPageBackground.mutate({ pageId, background })
  }

  async getSyncStatus(): Promise<SyncStatus> {
    return getClient().syncStatus.query()
  }

  async configureSync(input: SyncConfigInput): Promise<SyncStatus> {
    return getClient().syncConfigure.mutate(input)
  }

  async connectSync(passphrase: string): Promise<SyncStatus> {
    return getClient().syncConnect.mutate(passphrase)
  }

  async pickFolder(): Promise<string | null> {
    return getClient().pickFolder.mutate()
  }

  async exportMarkdown(request: MarkdownExportRequest): Promise<ExportResult> {
    return getClient().exportMarkdown.mutate(request)
  }

  async exportPdf(request: PdfExportRequest): Promise<ExportResult> {
    return getClient().exportPdf.mutate(request)
  }

  async revealInFolder(path: string): Promise<void> {
    await getClient().revealInFolder.mutate(path)
  }

  async getAppInfo(): Promise<AppInfo> {
    return getClient().appInfo.query()
  }

  async openUserManual(): Promise<void> {
    await getClient().openUserManual.mutate()
  }

  async signInSync(target: SyncCloudTarget): Promise<SyncStatus> {
    return getClient().syncSignIn.mutate(target)
  }

  async cancelSyncSignIn(): Promise<SyncStatus> {
    return getClient().syncCancelSignIn.mutate()
  }

  async syncNow(): Promise<SyncStatus> {
    return getClient().syncNow.mutate()
  }

  async confirmSyncMassDelete(): Promise<SyncStatus> {
    return getClient().syncConfirmMassDelete.mutate()
  }

  async disconnectSync(): Promise<SyncStatus> {
    return getClient().syncDisconnect.mutate()
  }

  onSyncEvent(handler: (event: SyncEvent) => void): () => void {
    const sub = getClient().onSyncEvent.subscribe(undefined, {
      onData: handler,
      onError: (err) => {
        // eslint-disable-next-line no-console -- nothing else observes a dropped subscription
        console.error('ElectronIPCAdapter: sync event subscription failed', err)
      },
    })
    return () => sub.unsubscribe()
  }

  aiComplete(prompt: string, context: string, providerId?: string): AsyncIterableIterator<string> {
    return pushIterator<string>((sink) => {
      const sub = getClient().aiComplete.subscribe(
        { prompt, context, ...(providerId ? { providerId } : {}) },
        {
          onData: (event) => (event.type === 'text' ? sink.push(event.text) : sink.end()),
          onError: (err) => sink.fail(err instanceof Error ? err : new Error(String(err))),
          onComplete: () => sink.end(),
        },
      )
      // Stopped early: unsubscribing makes the main process cancel the request.
      return () => sub.unsubscribe()
    })
  }

  async listAiProviders(): Promise<AiProvider[]> {
    return getClient().listAiProviders.query()
  }

  async saveAiProvider(provider: AiProviderInput): Promise<AiProvider> {
    return getClient().saveAiProvider.mutate(provider)
  }

  async deleteAiProvider(id: string): Promise<void> {
    await getClient().deleteAiProvider.mutate(id)
  }

  async setDefaultAiProvider(id: string): Promise<void> {
    await getClient().setDefaultAiProvider.mutate(id)
  }

  async installPlugin(source: string): Promise<PluginManifest> {
    return getClient().installPlugin.mutate(source)
  }

  async uninstallPlugin(id: string): Promise<void> {
    await getClient().uninstallPlugin.mutate(id)
  }

  async setPluginEnabled(id: string, enabled: boolean): Promise<void> {
    await getClient().setPluginEnabled.mutate({ id, enabled })
  }

  async getInstalledPlugins(): Promise<PluginManifest[]> {
    return getClient().getInstalledPlugins.query()
  }

  async pluginStorageGet(pluginId: string, key: string): Promise<string | null> {
    return getClient().pluginStorageGet.query({ pluginId, key })
  }

  async pluginStorageSet(pluginId: string, key: string, value: string): Promise<void> {
    await getClient().pluginStorageSet.mutate({ pluginId, key, value })
  }

  async pluginStorageDelete(pluginId: string, key: string): Promise<void> {
    await getClient().pluginStorageDelete.mutate({ pluginId, key })
  }

  async pluginStorageList(pluginId: string): Promise<string[]> {
    return getClient().pluginStorageList.query(pluginId)
  }

  async pluginContentSecurityPolicy(pluginId: string, origin: string): Promise<string> {
    return getClient().pluginContentSecurityPolicy.query({ pluginId, origin })
  }
}

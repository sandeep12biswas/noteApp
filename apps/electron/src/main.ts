// Electron main process (Linux shell, DESIGN.md §3.2/§8.1).
// Starts the flownote-electron Rust sidecar under a crash-restart
// supervisor, wires it into an electron-trpc router, and opens a window
// whose preload script exposes that router to the renderer.
import { createIPCHandler } from 'electron-trpc/main'
import { app, BrowserWindow, dialog, net, protocol, shell } from 'electron'
import { appPlatform } from './appInfo'
import { planUserManual, USER_MANUAL_MISSING, userCacheDir } from './userManual'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { appRouter, type Context } from './trpc/router'
import { systemButtonLayout } from './buttonLayout'
import { systemButtonTheme } from './windowTheme'
import { SidecarSupervisor, type SupervisedProcess } from './sidecarSupervisor'

const isDev = !!process.env.VITE_DEV_SERVER_URL

// `flownote-plugin://` — DESIGN.md §9.1's sandboxed plugin iframes
// (`sandbox="allow-scripts"`, no `allow-same-origin`) get an opaque origin
// regardless of how their document is loaded (`src`, `srcdoc`, a `blob:`
// URL — tried all three live via `run-electron`), and Chromium refuses a
// `file://` subresource load from an opaque-origin document even for a
// sibling file in the same directory ("Not allowed to load local
// resource"). A privileged custom scheme sidesteps this the way DESIGN.md's
// own "served through a custom protocol handler" follow-up note anticipates
// — `registerSchemesAsPrivileged` must run before `app.whenReady()`, so
// it's here at module load, not inside `createWindow`.
protocol.registerSchemesAsPrivileged([
  { scheme: 'flownote-plugin', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
  // `flownote-attachment://<id>` — streams an attachment's bytes straight
  // from disk (EXECUTION_PLAN.md "Features" file-attachment entry) for an
  // embedded `<img>` or a file download, without round-tripping the bytes
  // through trpc/JSON. Same privilege set as `flownote-plugin` above, for
  // the same reason (a real `<img src>` load needs `supportFetchAPI`).
  { scheme: 'flownote-attachment', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
])

/**
 * Path to the compiled flownote-electron binary. electron-builder.yml's
 * `extraResources` copies the release binary to `resources/bin/` in a
 * packaged app; unpackaged (dev, or `electron-builder --dir`), it's read
 * straight out of the Cargo workspace's `target/` — see also
 * frontendIndexPath() below, which makes the same packaged/unpackaged split.
 */
function sidecarBinaryPath(): string {
  const name = process.platform === 'win32' ? 'flownote-electron.exe' : 'flownote-electron'
  if (app.isPackaged) return join(process.resourcesPath, 'bin', name)

  const profile = isDev ? 'debug' : 'release'
  // apps/electron/dist/main.js -> apps/electron -> apps -> repo root -> target/<profile>
  return join(__dirname, '..', '..', '..', 'target', profile, name)
}

/** Same packaged/unpackaged split as sidecarBinaryPath(), for the built frontend. */
function frontendIndexPath(): string {
  return join(frontendDistDir(), 'index.html')
}

/** The directory `frontendIndexPath()` lives in — also where `plugins/` and `sdk/` (Vite's copied-through `public/`) end up, so `flownote-plugin://` resolves against this same root. */
function frontendDistDir(): string {
  if (app.isPackaged) return join(process.resourcesPath, 'frontend')
  // apps/electron/dist/main.js -> apps/electron -> apps -> repo root -> packages/frontend/dist
  return join(__dirname, '..', '..', '..', 'packages', 'frontend', 'dist')
}

/**
 * Help ▸ User manual (#80): opens the FlowNote Guide PDF bundled with this
 * copy of the app (electron-builder `extraResources` → `<resources>/docs/`),
 * or the repo's in an unpackaged build. An AppImage's copy goes to the cache
 * first, since its mount disappears when FlowNote quits.
 */
async function openUserManual(): Promise<void> {
  const plan = planUserManual({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    // apps/electron/dist/main.js -> apps/electron -> apps -> repo root
    repoRoot: join(__dirname, '..', '..', '..'),
    appImage: process.env.APPIMAGE,
    cacheDir: userCacheDir(process.env, app.getPath('home')),
    version: app.getVersion(),
    exists: existsSync,
  })
  if (plan.kind === 'missing') throw new Error(USER_MANUAL_MISSING)
  let path: string
  if (plan.kind === 'copyThenOpen') {
    await mkdir(dirname(plan.to), { recursive: true })
    await copyFile(plan.from, plan.to)
    path = plan.to
  } else {
    path = plan.path
  }
  // Looked up at call time (not captured) so e2e tests can stub it.
  const error = await shell.openPath(path)
  if (error) throw new Error(`Couldn't open the user manual: ${error}`)
}

function spawnSidecar(): SupervisedProcess {
  const child = spawn(sidecarBinaryPath(), [], {
    env: { ...process.env, FLOWNOTE_DB_PATH: join(app.getPath('userData'), 'flownote.sqlite3') },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  // child_process's typings don't know stdio was requested as pipes, but we
  // just asked for exactly that above, so these are never null.
  return child as unknown as SupervisedProcess
}

const DEV_ICON = join(__dirname, '..', 'build', 'icons', '512x512.png')

/** The renderer draws the title bar on Linux (the only platform this shell ships on); elsewhere the native frame stays. */
const FRAMELESS = process.platform === 'linux'

/**
 * Rounded window corners (the "softer look"): the frameless window is made
 * transparent and the renderer clips its own root to `--radius-window`
 * (packages/frontend/src/index.css). Without a compositing window manager a
 * transparent window can show black corners, so it can be turned off with
 * FLOWNOTE_SQUARE_WINDOW=1 or `--square-window`; the window is then opaque
 * and square, as before.
 */
const ROUNDED_WINDOW = FRAMELESS && process.env.FLOWNOTE_SQUARE_WINDOW !== '1' && !app.commandLine.hasSwitch('square-window')

/**
 * Page export to PDF (issue #34): loads the self-contained print document
 * (packages/frontend/src/lib/exportHtml.ts) into a hidden window — from a
 * temp file, since a large `data:` URL can't be navigated to — and writes
 * Chromium's `printToPDF` of it to `path`. Scripts are off: the document
 * is static.
 */
async function printHtmlToPdf(html: string, path: string): Promise<void> {
  const dir = await mkdtemp(join(app.getPath('temp'), 'flownote-export-'))
  const htmlPath = join(dir, 'page.html')
  const win = new BrowserWindow({ show: false, width: 1024, height: 1400, webPreferences: { javascript: false, sandbox: true } })
  try {
    await writeFile(htmlPath, html, 'utf8')
    await win.loadFile(htmlPath)
    const pdf = await win.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true, generateTaggedPDF: true })
    await writeFile(path, pdf).catch((err: NodeJS.ErrnoException) => {
      throw new Error(`Couldn't write ${path}: ${err.code === 'EACCES' || err.code === 'EPERM' ? 'permission denied' : err.message}`)
    })
  } finally {
    win.destroy()
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

function createWindow(sidecar: SidecarSupervisor): void {
  // Theme (light/dark/system) is renderer-owned and localStorage-persisted
  // (packages/frontend/src/store/themeStore.ts) — nativeTheme.themeSource
  // sync is deferred since no native chrome/dialogs exist yet on the
  // primary Linux shell to benefit from it.
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    // Lavender title bar (issue #40): on Linux the native frame is hidden
    // and the renderer draws the whole bar, window buttons included
    // (packages/frontend/src/layout/TitleBar.tsx), placed where the desktop
    // puts them (buttonLayout.ts). Electron's titleBarOverlay isn't used: it
    // always draws its buttons on the right, ignoring e.g. KDE/GNOME set up
    // with close-minimise-maximise on the left.
    ...(FRAMELESS ? { titleBarStyle: 'hidden' as const } : {}),
    ...(ROUNDED_WINDOW ? { transparent: true, backgroundColor: '#00000000' } : { backgroundColor: '#ffffff' }),
    // Packaged builds get their icon from the .desktop file (build/ isn't
    // shipped); in dev runs the window sets it itself.
    ...(existsSync(DEV_ICON) ? { icon: DEV_ICON } : {}),
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      // Electron's default sandboxed preload can only resolve Node/Electron
      // built-ins, not third-party packages — `preload.js`'s plain
      // `require('electron-trpc/main')` fails under it ("module not
      // found") since the preload is only `tsc`-compiled, not bundled.
      // `sandbox: false` runs the preload with normal Node module
      // resolution instead (contextIsolation stays on, so the renderer
      // still only gets what preload.ts explicitly puts on
      // `contextBridge`) — this is what electron-trpc's own examples do.
      sandbox: false,
    },
  })

  createIPCHandler<typeof appRouter>({
    router: appRouter,
    windows: [win],
    // `openPath` is injected rather than router.ts importing `electron`
    // itself, the same way `sidecar` is — keeps the trpc layer's only
    // dependency on real OS/process facilities at this one boundary.
    createContext: async (): Promise<Context> => ({
      sidecar,
      openPath: shell.openPath,
      pickFolder: async () => {
        const result = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] })
        return result.canceled ? null : (result.filePaths[0] ?? null)
      },
      saveDialog: async ({ defaultPath, filterName, extension }) => {
        const result = await dialog.showSaveDialog(win, {
          defaultPath,
          filters: [{ name: filterName, extensions: [extension] }],
          properties: ['createDirectory', 'showOverwriteConfirmation'],
        })
        return result.canceled || !result.filePath ? null : result.filePath
      },
      printHtmlToPdf,
      revealInFolder: (path) => shell.showItemInFolder(path),
      appInfo: () => ({ version: app.getVersion(), platform: appPlatform(process.platform) }),
      openUserManual,
      window: {
        frameless: FRAMELESS,
        rounded: ROUNDED_WINDOW,
        buttonLayout: systemButtonLayout,
        buttonTheme: systemButtonTheme,
        isMaximized: () => win.isMaximized(),
        minimize: () => win.minimize(),
        toggleMaximize: () => (win.isMaximized() ? win.unmaximize() : win.maximize()),
        close: () => win.close(),
      },
    }),
  })

  if (isDev) {
    win.loadURL(process.env.VITE_DEV_SERVER_URL as string)
  } else {
    win.loadFile(frontendIndexPath())
  }
}

/** `flownote-plugin://localhost/plugins/<id>/<path>` / `…/sdk/<path>` (or the old empty-host `flownote-plugin:///…` form) → a file under `frontendDistDir()`. A plugin's HTML gets its Content-Security-Policy header (DESIGN.md §9.3 `network:fetch`) from the sidecar — a plugin's own page can't be trusted to carry a `<meta>` policy itself. Registered once the sidecar exists, since it needs it for that lookup. */
function registerPluginProtocol(sidecar: SidecarSupervisor): void {
  protocol.handle('flownote-plugin', async (request) => {
    const url = new URL(request.url)
    // `pluginAssetUrl()`/`sdkAssetUrl()` (PluginManager.tsx) build
    // `flownote-plugin:///plugins/<id>/<path>` — an empty-host, "authority
    // absent" URL, same shape as `file:///...`. But Chromium's URL parser
    // for a *custom* privileged "standard" scheme (unlike the built-in
    // `file:`) doesn't special-case an empty host the same way: it reads
    // whatever comes right after `//` as the host regardless, so
    // `flownote-plugin:///plugins/x` round-trips through `request.url` as
    // `flownote-plugin://plugins/x` — `url.host` is `"plugins"`, not `""`,
    // and `url.pathname` is missing that leading segment entirely. A real
    // bug caught live by `e2e-electron/plugin-lifecycle.spec.ts`: the
    // dropped segment 404'd, and the resulting rejected `net.fetch()`
    // promise (unhandled — `protocol.handle` doesn't catch a synchronously
    // *returned* rejection either) crashed the whole main process. Folding
    // `url.host` back onto the front of `url.pathname` recovers the
    // originally-intended path regardless of which way a given Chromium
    // version normalizes it.
    // URLs now carry an explicit `localhost` host
    // (packages/frontend/src/lib/customProtocolUrl.ts), so the path is
    // simply `url.pathname`; the fold above still handles the old
    // empty-host form.
    const pathname = url.host && url.host !== 'localhost' ? `/${url.host}${url.pathname}` : url.pathname
    const response = await net.fetch(pathToFileURL(join(frontendDistDir(), pathname)).toString())

    const pluginId = /^\/plugins\/([^/]+)\//.exec(pathname)?.[1]
    if (!pluginId || !pathname.endsWith('.html')) return response
    const csp = (await sidecar
      .request('plugin_csp', { pluginId, origin: 'flownote-plugin://localhost' })
      .catch(() => null)) as string | null
    const headers = new Headers(response.headers)
    headers.set('Content-Type', 'text/html; charset=utf-8')
    // If the policy can't be fetched, refuse rather than serve the page unrestricted.
    if (!csp) return new Response('plugin policy unavailable', { status: 503 })
    headers.set('Content-Security-Policy', csp)
    return new Response(response.body, { status: response.status, headers })
  })
}

/** `flownote-attachment://<id>` → the attachment's absolute path on disk, resolved via the sidecar's `get_attachment`. Registered once `sidecar` exists (unlike `registerPluginProtocol`, which needs nothing but the frontend dist dir), so this runs inside `app.whenReady()` after the sidecar is constructed rather than alongside it. */
function registerAttachmentProtocol(sidecar: SidecarSupervisor): void {
  protocol.handle('flownote-attachment', async (request) => {
    const url = new URL(request.url)
    // Same empty-host quirk `registerPluginProtocol` already documents for
    // this class of custom "standard" scheme — `url.host` carries the id
    // for `flownote-attachment://<id>`, not `url.pathname`.
    // `flownote-attachment://localhost/<id>` (customProtocolUrl.ts) carries
    // the id in the path; the old `flownote-attachment://<id>` form, in the host.
    const id = url.host === 'localhost' ? decodeURIComponent(url.pathname.slice(1)) : url.host
    const attachment = (await sidecar.request('get_attachment', { id })) as { path: string }
    return net.fetch(pathToFileURL(attachment.path).toString())
  })
}

app.whenReady().then(() => {
  const sidecar = new SidecarSupervisor({
    spawn: spawnSidecar,
    crashLogPath: join(app.getPath('userData'), 'sidecar-crash.log'),
    onGiveUp: (lastExitCode) => {
      // TODO(DESIGN.md §10 "Rust sidecar crash on Linux"): surface an error
      // dialog to the user once the renderer/UI shell exists to host one.
      console.error(`flownote-electron sidecar exited (code ${lastExitCode}) and exhausted restarts`)
    },
  })
  sidecar.start()
  registerPluginProtocol(sidecar)
  registerAttachmentProtocol(sidecar)

  createWindow(sidecar)
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

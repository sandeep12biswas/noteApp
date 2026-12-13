// Page export (issue #34) in the real app: build a page with a heading,
// lists, a task list, a code block, a table and an embedded image, then
// export it from the page list's right-click menu as Markdown and as PDF
// and check the files written to disk. The native Save dialog can't be
// driven, so it's replaced in the main process with one that "chooses" a
// path in a temp folder; everything after it (the sidecar writing the
// Markdown and copying the image, printToPDF) is the real code path.
import { expect, test } from '@playwright/test'
import type { ElectronApplication, Page } from 'playwright-core'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { clickCanvasAt, closeApp, createFolderAndPage, launchApp, type LaunchedApp } from './helpers'

/** A valid 2×2 red PNG. */
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMAAAA0RAQH4m/5cAAAAAElFTkSuQmCC'

/** Makes the next Save dialog "choose" `filePath`, and records what it was offered. */
async function answerSaveDialogWith(app: ElectronApplication, filePath: string): Promise<void> {
  await app.evaluate(({ dialog }, chosen) => {
    const g = globalThis as unknown as { lastSaveDialog?: unknown }
    dialog.showSaveDialog = (async (...args: unknown[]) => {
      g.lastSaveDialog = args[args.length - 1]
      return { canceled: false, filePath: chosen }
    }) as typeof dialog.showSaveDialog
  }, filePath)
}

async function lastSaveDialogOptions(app: ElectronApplication): Promise<{ defaultPath?: string }> {
  return app.evaluate(() => (globalThis as unknown as { lastSaveDialog: { defaultPath?: string } }).lastSaveDialog)
}

async function exportFromPageMenu(page: Page, pageName: string, format: 'PDF…' | 'Markdown (.md)…'): Promise<void> {
  await page.getByTestId('page-list').getByRole('button', { name: pageName, exact: true }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: /Export/ }).click()
  await page.getByRole('menuitem', { name: format }).click()
}

/** Pastes a PNG named `image.png` (a screenshot-style name, so it's embedded without asking) into the focused editor. */
async function pasteImage(page: Page): Promise<void> {
  await page.evaluate((b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
    const data = new DataTransfer()
    data.items.add(new File([bytes], 'image.png', { type: 'image/png' }))
    document.activeElement?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  }, PNG_BASE64)
}

test('export a page as Markdown and as PDF from the page menu', async () => {
  test.setTimeout(120_000)
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flownote-export-e2e-'))
  const ctx: LaunchedApp = await launchApp()
  const { app, page } = ctx
  try {
    await createFolderAndPage(page, 'Exports', 'Trip plan')
    const canvas = page.getByTestId('canvas-root')

    // Reading order is top to bottom, then left to right: segment 1, 3, 2, 4.
    // Segment 1: heading, bullet list, task list (Markdown-style input rules).
    await clickCanvasAt(page, 60, 40)
    await page.keyboard.type('# Packing')
    await page.keyboard.press('Enter')
    await page.keyboard.type('- Passport')
    await page.keyboard.press('Enter')
    await page.keyboard.type('Charger')
    await page.keyboard.press('Enter')
    await page.keyboard.press('Enter')
    await page.keyboard.type('[ ] Book hotel')
    await expect(canvas.locator('h1', { hasText: 'Packing' })).toBeVisible()
    await expect(canvas.locator('ul[data-type="taskList"]')).toContainText('Book hotel')

    // Segment 2: a code block with a language.
    await clickCanvasAt(page, 60, 330)
    await page.keyboard.type('```js ')
    await page.keyboard.type('const total = 2 * 3')
    await expect(canvas.locator('pre')).toContainText('const total = 2 * 3')

    // Segment 3: a table from the "/" menu (high up, so the menu fits in the window).
    await clickCanvasAt(page, 520, 140)
    await page.keyboard.type('/')
    await page.getByRole('menu', { name: 'Insert block' }).getByRole('menuitem', { name: 'Table…' }).click()
    await page.getByRole('dialog', { name: 'Insert table' }).getByRole('button', { name: '2 by 2 table' }).click()
    await expect(canvas.locator('table')).toBeVisible()
    await expect
      .poll(() => page.evaluate(() => !!document.activeElement?.classList.contains('ProseMirror')))
      .toBe(true)
    await page.keyboard.type('Day')
    await page.keyboard.press('Tab')
    await page.keyboard.type('City')
    await page.keyboard.press('Tab')
    await page.keyboard.type('Mon')
    await page.keyboard.press('Tab')
    await page.keyboard.type('Rome')

    // Segment 4: an embedded image.
    await clickCanvasAt(page, 520, 330)
    await page.keyboard.type('Map')
    await page.keyboard.press('Enter')
    await pasteImage(page)
    await expect(canvas.locator('img')).toBeVisible()

    // ---- Markdown ----
    const mdPath = path.join(outDir, 'Trip plan.md')
    await answerSaveDialogWith(app, mdPath)
    await exportFromPageMenu(page, 'Trip plan', 'Markdown (.md)…')
    await expect(page.getByTestId('export-toast')).toContainText(`Exported to ${mdPath}`)
    expect((await lastSaveDialogOptions(app)).defaultPath).toBe('Trip plan.md')

    const md = fs.readFileSync(mdPath, 'utf8')
    expect(md).toBe(
      [
        '# Trip plan',
        '',
        '# Packing',
        '',
        '- Passport',
        '- Charger',
        '',
        '* [ ] Book hotel', // `*`: a separate list from the bullets above
        '',
        '| Day | City |',
        '| --- | --- |',
        '| Mon | Rome |',
        '',
        '```js',
        'const total = 2 * 3',
        '```',
        '',
        'Map',
        '',
        '![image.png](Trip%20plan_files/image.png)',
        '',
      ].join('\n'),
    )
    // The image was copied next to the .md, byte for byte.
    expect(fs.readFileSync(path.join(outDir, 'Trip plan_files', 'image.png')).toString('base64')).toBe(PNG_BASE64)

    // Show in folder hands the file to the system file manager.
    await app.evaluate(({ shell }) => {
      const g = globalThis as unknown as { revealed?: string }
      shell.showItemInFolder = (p: string) => {
        g.revealed = p
      }
    })
    await page.getByTestId('export-toast').getByRole('button', { name: 'Show in folder' }).click()
    await expect.poll(() => app.evaluate(() => (globalThis as unknown as { revealed?: string }).revealed)).toBe(mdPath)

    // ---- PDF ---- (the Save dialog now opens in the folder used last time)
    const pdfPath = path.join(outDir, 'Trip plan.pdf')
    await answerSaveDialogWith(app, pdfPath)
    await exportFromPageMenu(page, 'Trip plan', 'PDF…')
    await expect(page.getByTestId('export-toast')).toContainText(`Exported to ${pdfPath}`, { timeout: 30_000 })
    expect((await lastSaveDialogOptions(app)).defaultPath).toBe(path.join(outDir, 'Trip plan.pdf'))

    const pdf = fs.readFileSync(pdfPath)
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    const body = pdf.toString('latin1')
    // Real text (fonts), not a picture of the page, and the image is in it.
    expect(body).toMatch(/\/Font\b/)
    expect(body).toMatch(/\/Subtype\s*\/Image/)
  } finally {
    await closeApp(ctx)
    fs.rmSync(outDir, { recursive: true, force: true })
  }
})

test('a folder that cannot be written shows a readable error', async () => {
  const ctx: LaunchedApp = await launchApp()
  const { app, page } = ctx
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flownote-export-e2e-ro-'))
  try {
    await createFolderAndPage(page, 'Exports', 'Notes')
    await clickCanvasAt(page, 60, 40)
    await page.keyboard.type('hello')
    // A path under a regular file can't be created, whoever runs the test.
    fs.writeFileSync(path.join(outDir, 'not-a-folder'), '')
    await answerSaveDialogWith(app, path.join(outDir, 'not-a-folder', 'Notes.md'))
    await exportFromPageMenu(page, 'Notes', 'Markdown (.md)…')
    const toast = page.getByTestId('export-toast')
    await expect(toast).toHaveAttribute('role', 'alert')
    await expect(toast).toContainText("Couldn't write")
  } finally {
    await closeApp(ctx)
    fs.rmSync(outDir, { recursive: true, force: true })
  }
})

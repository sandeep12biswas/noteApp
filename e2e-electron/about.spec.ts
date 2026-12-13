// Help ▸ About FlowNote (issue #79) in the real Electron app: the version
// shown comes from the main process's app.getVersion(), which must match
// apps/electron/package.json (stamped from the root VERSION file).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { closeApp, launchApp } from './helpers'

const expectedVersion = (JSON.parse(readFileSync(join(__dirname, '..', 'apps', 'electron', 'package.json'), 'utf8')) as { version: string }).version

test('Help ▸ About FlowNote shows the running version and copies it', async () => {
  const ctx = await launchApp()
  try {
    const { app, page } = ctx
    await page.getByRole('tab', { name: 'Help' }).click()
    await page.getByRole('button', { name: 'About FlowNote' }).click()

    const dialog = page.getByRole('dialog', { name: 'About FlowNote' })
    await expect(dialog.getByTestId('about-version')).toHaveText(`Version ${expectedVersion}`)
    await expect(dialog.getByTestId('about-platform')).toHaveText('Linux')

    await dialog.getByRole('button', { name: 'Copy' }).click()
    await expect(dialog.getByRole('status')).toHaveText('Copied to the clipboard')
    expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe(`FlowNote ${expectedVersion} (Linux)`)

    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(page.getByRole('tab', { name: 'Help' })).toBeFocused()
  } finally {
    await closeApp(ctx)
  }
})

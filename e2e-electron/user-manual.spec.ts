// Help ▸ User manual (issue #80) in the real Electron app. shell.openPath is
// stubbed so no PDF viewer opens; the test checks that the path handed to
// the OS is an existing FlowNote Guide PDF. (This unpackaged run uses the
// repo's docs/FlowNote-Guide.pdf; packaged builds use the copy bundled in
// <resources>/docs/, see apps/electron/src/userManual.ts.)
import { existsSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { expect, test } from '@playwright/test'
import type { ElectronApplication } from 'playwright-core'
import { closeApp, launchApp } from './helpers'

async function stubOpener(app: ElectronApplication) {
  await app.evaluate(({ shell }) => {
    const g = globalThis as unknown as { opened?: string[] }
    g.opened = []
    shell.openPath = async (p: string) => {
      g.opened!.push(p)
      return ''
    }
  })
}

const opened = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { opened: string[] }).opened)

test('Help ▸ User manual and About ▸ User manual open the shipped guide PDF', async () => {
  const ctx = await launchApp()
  try {
    const { app, page } = ctx
    await stubOpener(app)

    await page.getByRole('tab', { name: 'Help' }).click()
    await page.getByRole('button', { name: 'User manual' }).click()
    await expect.poll(() => opened(app)).toHaveLength(1)
    const [path] = await opened(app)
    expect(basename(path)).toBe('FlowNote-Guide.pdf')
    expect(existsSync(path)).toBe(true)
    expect(readFileSync(path).subarray(0, 5).toString()).toBe('%PDF-')
    await expect(page.getByRole('alert')).toHaveCount(0)

    await page.getByRole('button', { name: 'About FlowNote' }).click()
    await page.getByRole('dialog', { name: 'About FlowNote' }).getByRole('button', { name: 'User manual' }).click()
    await expect.poll(() => opened(app)).toEqual([path, path])
  } finally {
    await closeApp(ctx)
  }
})

test('a viewer that refuses to open the guide shows a readable error', async () => {
  const ctx = await launchApp()
  try {
    const { app, page } = ctx
    await app.evaluate(({ shell }) => {
      shell.openPath = async () => 'No application is registered as handling this file'
    })
    await page.getByRole('tab', { name: 'Help' }).click()
    await page.getByRole('button', { name: 'User manual' }).click()
    await expect(page.getByRole('alert')).toContainText("Couldn't open the user manual: No application is registered")
  } finally {
    await closeApp(ctx)
  }
})

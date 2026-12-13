// Help ▸ User manual (#80): the Help tab button and the About dialog link
// open the guide through the shell, and say so when it can't.
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { IPCAdapter } from '@flownote/ipc-adapter'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AboutDialog } from './AboutDialog'
import { RibbonRoot } from './RibbonRoot'
import { setIPCAdapter } from '../store/notebookStore'
import { useUIStore } from '../store/uiStore'

const MISSING = "The user manual isn't installed with this copy of FlowNote."

function withShell(openUserManual: IPCAdapter['openUserManual']) {
  setIPCAdapter({ openUserManual, getAppInfo: vi.fn().mockResolvedValue({ version: '1.0.0', platform: 'linux' }) } as unknown as IPCAdapter)
}

beforeEach(() => useUIStore.setState({ activeRibbonTab: 'Help' }))
afterEach(() => {
  cleanup()
  setIPCAdapter(null)
})

describe('Help ▸ User manual', () => {
  it('AC1: the Help tab has a User manual button that opens the guide through the shell', async () => {
    const user = userEvent.setup()
    const openUserManual = vi.fn().mockResolvedValue(undefined)
    withShell(openUserManual)
    render(<RibbonRoot />)

    await user.click(screen.getByRole('button', { name: 'User manual' }))
    expect(openUserManual).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it("AC4: shows the shell's message when the guide is missing, and clears it on a retry that works", async () => {
    const user = userEvent.setup()
    const openUserManual = vi.fn().mockRejectedValueOnce(new Error(MISSING)).mockResolvedValueOnce(undefined)
    withShell(openUserManual)
    render(<RibbonRoot />)

    await user.click(screen.getByRole('button', { name: 'User manual' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(MISSING)
    await user.click(screen.getByRole('button', { name: 'User manual' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('AC4: without a backend it says the manual is not installed', async () => {
    const user = userEvent.setup()
    render(<RibbonRoot />)
    await user.click(screen.getByRole('button', { name: 'User manual' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(MISSING)
  })
})

describe('About FlowNote ▸ User manual link', () => {
  it('AC1: opens the guide from the About dialog', async () => {
    const user = userEvent.setup()
    const openUserManual = vi.fn().mockResolvedValue(undefined)
    withShell(openUserManual)
    render(<AboutDialog onClose={() => {}} />)
    await screen.findByText('Version 1.0.0')

    await user.click(screen.getByRole('button', { name: 'User manual' }))
    expect(openUserManual).toHaveBeenCalledTimes(1)
  })

  it('AC4: shows the error inside the dialog', async () => {
    const user = userEvent.setup()
    withShell(vi.fn().mockRejectedValue(new Error(MISSING)))
    render(<AboutDialog onClose={() => {}} />)
    await user.click(screen.getByRole('button', { name: 'User manual' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(MISSING)
    expect(screen.getByRole('dialog')).toContainElement(screen.getByRole('alert'))
  })
})

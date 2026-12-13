// Help ▸ About FlowNote (#79).
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { IPCAdapter } from '@flownote/ipc-adapter'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AboutDialog, aboutText } from './AboutDialog'
import { RibbonRoot } from './RibbonRoot'
import { setIPCAdapter } from '../store/notebookStore'
import { useUIStore } from '../store/uiStore'

function withAppInfo(getAppInfo: IPCAdapter['getAppInfo']) {
  setIPCAdapter({ getAppInfo } as unknown as IPCAdapter)
}

beforeEach(() => useUIStore.setState({ activeRibbonTab: 'Home' }))
afterEach(() => {
  cleanup()
  setIPCAdapter(null)
  vi.restoreAllMocks()
})

describe('Help tab (AC1)', () => {
  it('comes after View and has an About FlowNote button', async () => {
    const user = userEvent.setup()
    render(<RibbonRoot />)
    const names = screen.getAllByRole('tab').map((t) => t.textContent)
    expect(names.indexOf('Help')).toBe(names.indexOf('View') + 1)

    expect(screen.queryByRole('button', { name: 'About FlowNote' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('tab', { name: 'Help' }))
    expect(screen.getByRole('button', { name: 'About FlowNote' })).toBeInTheDocument()
  })
})

describe('About FlowNote dialog', () => {
  it('AC2: shows the name and the version and platform the shell reports', async () => {
    const getAppInfo = vi.fn().mockResolvedValue({ version: '1.0.0', platform: 'linux' })
    withAppInfo(getAppInfo)
    render(<AboutDialog onClose={() => {}} />)

    const dialog = screen.getByRole('dialog', { name: 'About FlowNote' })
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    expect(await screen.findByText('Version 1.0.0')).toBeInTheDocument()
    expect(screen.getByText('Linux')).toBeInTheDocument()
    expect(getAppInfo).toHaveBeenCalledTimes(1)
  })

  it('AC2: names Windows', async () => {
    withAppInfo(vi.fn().mockResolvedValue({ version: '1.2.3', platform: 'windows' }))
    render(<AboutDialog onClose={() => {}} />)
    expect(await screen.findByText('Version 1.2.3')).toBeInTheDocument()
    expect(screen.getByText('Windows')).toBeInTheDocument()
  })

  it('AC3: Copy puts "FlowNote <version> (<platform>)" on the clipboard and confirms it', async () => {
    const user = userEvent.setup()
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
    withAppInfo(vi.fn().mockResolvedValue({ version: '1.0.0', platform: 'linux' }))
    render(<AboutDialog onClose={() => {}} />)
    await screen.findByText('Version 1.0.0')

    await user.click(screen.getByRole('button', { name: 'Copy' }))
    expect(writeText).toHaveBeenCalledWith('FlowNote 1.0.0 (Linux)')
    expect(screen.getByRole('status')).toHaveTextContent('Copied to the clipboard')
  })

  it('AC3: says so when the clipboard refuses', async () => {
    const user = userEvent.setup()
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'))
    withAppInfo(vi.fn().mockResolvedValue({ version: '1.0.0', platform: 'linux' }))
    render(<AboutDialog onClose={() => {}} />)
    await screen.findByText('Version 1.0.0')

    await user.click(screen.getByRole('button', { name: 'Copy' }))
    expect(screen.getByRole('status')).toHaveTextContent("Couldn't copy")
  })

  it('aboutText formats each platform', () => {
    expect(aboutText({ version: '1.0.0', platform: 'windows' })).toBe('FlowNote 1.0.0 (Windows)')
    expect(aboutText({ version: '1.0.0', platform: 'macos' })).toBe('FlowNote 1.0.0 (macOS)')
  })

  it.each([
    ['Escape', async (user: ReturnType<typeof userEvent.setup>) => user.keyboard('{Escape}')],
    ['the Close button', async (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByRole('button', { name: 'Close' }))],
  ])('AC4: closes on %s', async (_how, act) => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    withAppInfo(vi.fn().mockResolvedValue({ version: '1.0.0', platform: 'linux' }))
    render(<AboutDialog onClose={onClose} />)
    await screen.findByText('Version 1.0.0')
    await act(user)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('AC4: closes on a click outside, not on a click inside', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    withAppInfo(vi.fn().mockResolvedValue({ version: '1.0.0', platform: 'linux' }))
    render(<AboutDialog onClose={onClose} />)
    await screen.findByText('Version 1.0.0')

    await user.click(screen.getByText('Version 1.0.0'))
    expect(onClose).not.toHaveBeenCalled()
    await user.click(screen.getByRole('dialog').parentElement!)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('AC4: focus starts in the dialog and returns to the Help tab when it closes', async () => {
    const user = userEvent.setup()
    withAppInfo(vi.fn().mockResolvedValue({ version: '1.0.0', platform: 'linux' }))
    render(<RibbonRoot />)
    await user.click(screen.getByRole('tab', { name: 'Help' }))
    await user.click(screen.getByRole('button', { name: 'About FlowNote' }))

    const dialog = screen.getByRole('dialog', { name: 'About FlowNote' })
    expect(dialog).toContainElement(document.activeElement as HTMLElement)
    await screen.findByText('Version 1.0.0')
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Help' })).toHaveFocus()
  })

  it('AC5: without a backend it shows "Version unknown" and nothing to copy', async () => {
    setIPCAdapter(null)
    render(<AboutDialog onClose={() => {}} />)
    expect(await screen.findByText('Version unknown')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy' })).toBeDisabled()
  })

  it('AC5: a failing getAppInfo also shows "Version unknown"', async () => {
    withAppInfo(vi.fn().mockRejectedValue(new Error('No IPC transport found')))
    render(<AboutDialog onClose={() => {}} />)
    await waitFor(() => expect(screen.getByText('Version unknown')).toBeInTheDocument())
  })
})

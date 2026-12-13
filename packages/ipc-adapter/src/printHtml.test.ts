// The Tauri shell's PDF route (issue #34): the print document goes into a
// hidden iframe, which is printed and then removed.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { printHtml } from './printHtml'

afterEach(() => {
  document.body.innerHTML = ''
})

/** The iframe printHtml just appended (it does so synchronously), with `print`/`focus` stubbed before it loads. */
function frameWith(print: () => void): HTMLIFrameElement {
  const frame = document.querySelector('iframe')!
  Object.defineProperty(frame.contentWindow!, 'print', { value: print, configurable: true })
  Object.defineProperty(frame.contentWindow!, 'focus', { value: () => {}, configurable: true })
  return frame
}

describe('printHtml', () => {
  it('prints the document in a hidden iframe and removes it after printing', async () => {
    const print = vi.fn()
    const done = printHtml('<!DOCTYPE html><p>page</p>')
    const frame = frameWith(print)
    await done
    expect(frame.srcdoc).toBe('<!DOCTYPE html><p>page</p>')
    expect(frame.getAttribute('aria-hidden')).toBe('true')
    expect(print).toHaveBeenCalledTimes(1)
    expect(frame.isConnected).toBe(true) // still open in the print dialog
    frame.contentWindow!.dispatchEvent(new Event('afterprint'))
    expect(frame.isConnected).toBe(false)
  })

  it('rejects, and cleans up, if printing throws', async () => {
    const done = printHtml('<p>x</p>')
    const frame = frameWith(() => {
      throw new Error('no printer')
    })
    await expect(done).rejects.toThrow('no printer')
    expect(frame.isConnected).toBe(false)
  })
})

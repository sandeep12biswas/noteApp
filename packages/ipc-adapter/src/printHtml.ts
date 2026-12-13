// Prints a self-contained HTML document through the system print dialog —
// the Tauri shell's PDF export (issue #34): WebView2 has no API we can reach
// for a silent print-to-PDF, so the user picks "Save as PDF" there. The
// document goes in a hidden iframe so the app's own page isn't printed.

/** Removes the iframe this long after printing starts if `afterprint` never fires. */
const CLEANUP_FALLBACK_MS = 10 * 60_000

export function printHtml(html: string, doc: Document = document): Promise<void> {
  return new Promise((resolve, reject) => {
    const frame = doc.createElement('iframe')
    frame.setAttribute('aria-hidden', 'true')
    frame.tabIndex = -1
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden'
    let timer: ReturnType<typeof setTimeout> | undefined
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      frame.remove()
    }
    frame.onload = () => {
      const win = frame.contentWindow
      if (!win) {
        cleanup()
        reject(new Error('Could not open the print view'))
        return
      }
      win.addEventListener('afterprint', cleanup, { once: true })
      timer = setTimeout(cleanup, CLEANUP_FALLBACK_MS)
      try {
        win.focus()
        win.print()
        resolve()
      } catch (err) {
        cleanup()
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    }
    frame.srcdoc = html
    doc.body.append(frame)
  })
}

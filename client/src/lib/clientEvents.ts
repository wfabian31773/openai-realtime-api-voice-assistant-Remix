/**
 * Breadcrumbs for redirects the Hub makes on its own (Wayne 2026-12-14: the
 * screen "keeps blinking and sending me back to the home page"). Path names
 * and reasons only, never page data. Fire and forget: logging never blocks
 * or breaks navigation.
 */
export function reportClientEvent(kind: string, detail: Record<string, string | number | null> = {}): void {
  try {
    const body = JSON.stringify({ kind, detail, at: new Date().toISOString() })
    if (typeof navigator !== 'undefined' && navigator.sendBeacon) {
      navigator.sendBeacon('/api/client-events', new Blob([body], { type: 'application/json' }))
      return
    }
    void fetch('/api/client-events', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => undefined)
  } catch {
    /* never let logging break the page */
  }
}

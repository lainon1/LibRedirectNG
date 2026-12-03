import utils, { fetchProbe, isRedirectStatus } from "../../assets/javascripts/utils.ts"

const redirectDeadline = 150
const pages = new Set(["/pages/options/index.html", "/pages/popup/index.html", "/pages/messages/index.html"])
type ProbeSlot = { location?: (value: string) => void; waiters: Set<() => void> }

export function registerInstanceProbes(browser: typeof chrome) {
  const extension = new URL(browser.runtime.getURL(""))
  const pending = new Map<string, ProbeSlot>()
  const fromExtension = (value: string | undefined) => {
    const source = value && URL.parse(value)
    return !!source && source.protocol === extension.protocol && source.host === extension.host
  }

  const inspect: Parameters<typeof browser.webRequest.onHeadersReceived.addListener>[0] = details => {
    const request = pending.get(details.url)
    if (!request?.location || !isRedirectStatus(details.statusCode) || details.tabId !== -1) return
    const { initiator, originUrl } = details as typeof details & { originUrl?: string }
    if (!fromExtension(initiator ?? originUrl)) return
    const location = details.responseHeaders?.find(header => header.name.toLowerCase() === "location")?.value
    if (location) request.location(location)
  }

  async function request(url: URL, signal: AbortSignal) {
    signal.throwIfAborted()
    const key = url.href
    const active = pending.get(key)
    const slot: ProbeSlot = active ?? { waiters: new Set() }
    // Fetch's opaque response and webRequest's headers share a URL but no request ID.
    // Allow only one request for that URL to collect redirect headers at a time.
    if (active) {
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          slot.waiters.delete(wake)
          signal.removeEventListener("abort", canceled)
        }
        const wake = () => {
          cleanup()
          resolve()
        }
        const canceled = () => {
          cleanup()
          reject(signal.reason)
        }
        slot.waiters.add(wake)
        signal.addEventListener("abort", canceled, { once: true })
      })
    } else {
      if (!pending.size) {
        browser.webRequest.onHeadersReceived.addListener(
          inspect,
          { urls: ["http://*/*", "https://*/*"], types: ["xmlhttprequest"] },
          ["responseHeaders"]
        )
      }
      pending.set(key, slot)
    }
    const location = Promise.withResolvers<string | undefined>()
    const abort = () => location.resolve(undefined)
    try {
      signal.throwIfAborted()
      slot.location = location.resolve
      signal.addEventListener("abort", abort, { once: true })
      const { response } = await fetchProbe(url, signal)
      if (response.type !== "opaqueredirect" || signal.aborted) return { response }
      // The Fetch response hides Location. Only the browser's extension-owned
      // response event can reveal the target for a manual same-origin hop.
      const timer = setTimeout(abort, redirectDeadline)
      try {
        return { response, location: await location.promise }
      } finally {
        clearTimeout(timer)
      }
    } finally {
      signal.removeEventListener("abort", abort)
      slot.location = undefined
      const next = slot.waiters.values().next().value
      if (next) next()
      else {
        pending.delete(key)
        if (!pending.size) browser.webRequest.onHeadersReceived.removeListener(inspect)
      }
    }
  }

  browser.runtime.onConnect.addListener(port => {
    const sender = port.sender
    const url = sender?.url
    const page = url && URL.parse(url)
    if (
      port.name !== "instance-probe" ||
      sender?.id !== browser.runtime.id ||
      !fromExtension(url) ||
      !page ||
      !pages.has(page.pathname)
    )
      return
    const controller = new AbortController()
    port.onDisconnect.addListener(() => controller.abort())
    const start = (href: unknown) => {
      port.onMessage.removeListener(start)
      if (typeof href !== "string") {
        port.disconnect()
        return
      }
      void utils
        .ping(href, controller.signal, request)
        .then(result => {
          if (!controller.signal.aborted) port.postMessage(result)
        })
        .catch(() => port.disconnect())
    }
    port.onMessage.addListener(start)
  })
}

import utils, { fetchProbe, isRedirectStatus } from "../../assets/javascripts/utils.ts"

const redirectDeadline = 150
const pages = new Set(["/pages/options/index.html", "/pages/popup/index.html", "/pages/messages/index.html"])

export function registerInstanceProbes(browser: typeof chrome) {
  const extension = new URL(browser.runtime.getURL(""))
  const pending = new Map<string, Set<(location: string) => void>>()
  const fromExtension = (value: string | undefined) => {
    const source = value && URL.parse(value)
    return !!source && source.protocol === extension.protocol && source.host === extension.host
  }

  const inspect: Parameters<typeof browser.webRequest.onHeadersReceived.addListener>[0] = details => {
    const waiters = pending.get(details.url)
    if (!waiters || !isRedirectStatus(details.statusCode) || details.tabId !== -1) return
    const { initiator, originUrl } = details as typeof details & { originUrl?: string }
    if (!fromExtension(initiator ?? originUrl)) return
    const location = details.responseHeaders?.find(header => header.name.toLowerCase() === "location")?.value
    if (location) for (const notify of waiters) notify(location)
  }

  async function request(url: URL, signal: AbortSignal) {
    if (!pending.size) {
      browser.webRequest.onHeadersReceived.addListener(
        inspect,
        { urls: ["http://*/*", "https://*/*"], types: ["xmlhttprequest"] },
        ["responseHeaders"]
      )
    }
    const key = url.href
    const waiters = pending.get(key) ?? new Set()
    const location = Promise.withResolvers<string | undefined>()
    waiters.add(location.resolve)
    pending.set(key, waiters)
    const abort = () => location.resolve(undefined)
    signal.addEventListener("abort", abort, { once: true })
    try {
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
      waiters.delete(location.resolve)
      if (!waiters.size) pending.delete(key)
      if (!pending.size) browser.webRequest.onHeadersReceived.removeListener(inspect)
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

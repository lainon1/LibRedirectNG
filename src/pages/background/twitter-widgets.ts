type PostOptions = { theme?: string; width?: string | number }
type WidgetApi = {
  ready?: (callback: (api: WidgetApi) => void) => void
  _e?: Array<(api: WidgetApi) => void>
  widgets?: {
    createTweet: (id: string, container: HTMLElement, options?: PostOptions) => Promise<HTMLIFrameElement | undefined>
    load: (root?: ParentNode) => void
  }
}

// This script runs on the publisher page as a replacement for widgets.js.
// The browser redirects the iframe navigation separately, keeping instance
// code in the embedded browsing context.
;(() => {
  const page = window as Window & { twttr?: WidgetApi }
  page.twttr ??= {}
  const api = page.twttr
  if (api.widgets) {
    api.widgets.load?.()
    return
  }
  const converted = new WeakSet<Element>()
  const quoteSelector = "blockquote.twitter-tweet"
  const postHosts = new Set([
    "x.com",
    "twitter.com",
    "www.x.com",
    "www.twitter.com",
    "mobile.x.com",
    "mobile.twitter.com",
  ])

  async function createTweet(id: string, container: HTMLElement, options: PostOptions = {}) {
    if (typeof id !== "string" || !/^\d{1,20}$/.test(id) || !(container instanceof HTMLElement)) return
    const url = new URL("https://platform.twitter.com/embed/Tweet.html")
    url.searchParams.set("id", id)
    if (options.theme === "dark") url.searchParams.set("theme", "dark")
    const frame = document.createElement("iframe")
    frame.title = "𝕏 post"
    frame.src = url.href
    frame.loading = "lazy"
    frame.referrerPolicy = "no-referrer"
    frame.sandbox.add("allow-scripts", "allow-same-origin", "allow-popups")
    frame.style.width = "100%"
    frame.style.maxWidth = "550px"
    const width = Number(options.width)
    if (Number.isFinite(width) && width >= 220 && width <= 550) frame.style.maxWidth = `${width}px`
    frame.height = "400"
    frame.style.border = "0"
    container.append(frame)
    return frame
  }

  function quotedPost(quote: HTMLElement) {
    let attribution: string | undefined
    let fallback: string | undefined
    for (const link of quote.querySelectorAll<HTMLAnchorElement>("a[href]")) {
      const url = URL.parse(link.href)
      if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || !postHosts.has(url.hostname)) continue
      const id = /^\/(?:[a-z\d_]+|i\/web)\/status\/(\d{1,20})(?:\/|$)/i.exec(url.pathname)?.[1]
      if (!id) continue
      // In oEmbed markup the attribution link is outside the paragraph containing the post text.
      if (link.parentElement === quote) attribution = id
      else fallback ??= id
    }
    return attribution ?? fallback
  }

  function renderQuote(quote: HTMLElement) {
    if (converted.has(quote)) return
    const id = quotedPost(quote)
    if (!id) return
    const container = document.createElement("div")
    quote.before(container)
    // Keep the original quote available if the publisher blocks the iframe.
    const original = document.createElement("details")
    const summary = document.createElement("summary")
    summary.textContent = "Original post"
    container.after(original)
    original.append(summary, quote)
    converted.add(quote)
    void createTweet(id, container, { theme: quote.dataset.theme, width: quote.dataset.width })
  }

  function load(root: ParentNode = document) {
    if (root instanceof HTMLElement && root.matches(quoteSelector)) renderQuote(root)
    for (const quote of root.querySelectorAll<HTMLElement>(quoteSelector)) renderQuote(quote)
  }

  api.widgets = { createTweet, load }
  const callbacks = Array.isArray(api._e) ? api._e.splice(0) : []
  api.ready = callback => callback(api)
  const render = () => {
    load()
    for (const callback of callbacks) {
      if (typeof callback !== "function") continue
      try {
        callback(api)
      } catch (error) {
        console.error(error)
      }
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", render, { once: true })
  else render()
})()

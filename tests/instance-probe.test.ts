import { expect, test } from "bun:test"
import utils from "../src/assets/javascripts/utils.ts"
import { registerInstanceProbes } from "../src/pages/background/instance-probe.ts"

function event<T>() {
  const listeners = new Set<(value: T) => void>()
  return {
    addListener(listener: (value: T) => void) {
      listeners.add(listener)
    },
    removeListener(listener: (value: T) => void) {
      listeners.delete(listener)
    },
    emit(value: T) {
      for (const listener of listeners) listener(value)
    },
    size: () => listeners.size,
  }
}

test("observes opaque redirect headers for same-origin probes without following cross-origin targets", async () => {
  const id = "abcdefghijklmnopabcdefghijklmnop"
  const extension = `chrome-extension://${id}`
  const headers = event<Partial<chrome.webRequest.OnHeadersReceivedDetails>>()
  const message = event<unknown>()
  const disconnect = event<void>()
  const connected = event<unknown>()
  registerInstanceProbes({
    runtime: { id, getURL: (path: string) => new URL(path, extension + "/").href, onConnect: connected },
    webRequest: { onHeadersReceived: headers },
  } as unknown as typeof chrome)
  const previousFetch = globalThis.fetch
  const requested: string[] = []
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, options?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input)
      requested.push(url.href)
      expect(options?.redirect).toBe("manual")
      expect(options?.credentials).toBe("omit")
      if (url.pathname === "/home") return new Response("healthy")
      const details = { url: url.href, tabId: -1, statusCode: 302 }
      // An unrelated page that reaches the same URL must never supply the hop.
      headers.emit({
        ...details,
        initiator: "https://other.example",
        responseHeaders: [{ name: "Location", value: "https://wrong.example/" }],
      })
      setTimeout(
        () =>
          headers.emit({
            ...details,
            initiator: extension,
            responseHeaders: [
              {
                name: "Location",
                value: url.hostname === "healthy.example" ? "/home" : "https://other.example/home",
              },
            ],
          }),
        0
      )
      return Object.defineProperty(new Response(null), "type", { value: "opaqueredirect" })
    },
    { preconnect: previousFetch.preconnect }
  )

  function probe(url: string) {
    const result = Promise.withResolvers<unknown>()
    connected.emit({
      sender: { id, url: extension + "/pages/options/index.html" },
      name: "instance-probe",
      onMessage: message,
      onDisconnect: disconnect,
      postMessage: result.resolve,
    })
    message.emit(url)
    return result.promise
  }

  try {
    expect(await probe("https://healthy.example")).toMatchObject({ kind: "ok" })
    expect(await probe("https://moved.example")).toEqual({ kind: "redirect" })
    expect(requested).toEqual(["https://healthy.example/", "https://healthy.example/home", "https://moved.example/"])
    expect(headers.size()).toBe(0)
  } finally {
    globalThis.fetch = previousFetch
  }
})

test("recognizes go-away challenge responses and keeps healthy proxied instances eligible", async () => {
  const previousFetch = globalThis.fetch
  const via = "HTTP/2.0 git.gammaspectra.live/git/go-away@v0.7.0, 1.1 gateway"
  const fixture: Record<string, () => Response> = {
    "challenged.example": () => new Response(null, { status: 418, headers: { via } }),
    "proxied.example": () => new Response(null, { status: 200, headers: { via } }),
    "ordinary.example": () => new Response(null, { status: 418 }),
    "refresh.example": () => new Response(null, { headers: { Refresh: "0; url=/.well-known/.go-away/verify" } }),
    "redirect.example": () =>
      new Response(null, { status: 302, headers: { Location: "/.well-known/.go-away/verify" } }),
    "page.example": () =>
      new Response(
        '<footer>Protected by <a href="https://git.gammaspectra.live/git/go-away">go-away</a> :: Request Id <em>example</em></footer>',
        { headers: { "content-type": "text/html; charset=utf-8" } }
      ),
    "article.example": () =>
      new Response('<p>Read about the <a href="https://git.gammaspectra.live/git/go-away">go-away</a> proxy.</p>', {
        headers: { "content-type": "text/html" },
      }),
  }
  const paths: string[] = []
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input)
      paths.push(url.pathname)
      return fixture[url.hostname]()
    },
    { preconnect: previousFetch.preconnect }
  )
  try {
    for (const host of ["challenged", "refresh", "redirect", "page"]) {
      expect(await utils.ping(`https://${host}.example`)).toEqual({ kind: "challenge", provider: "go-away" })
    }
    expect(await utils.ping("https://ordinary.example")).toEqual({ kind: "http-error", status: 418 })
    expect(await utils.ping("https://article.example")).toMatchObject({ kind: "ok" })
    expect(await utils.ping("https://proxied.example")).toMatchObject({ kind: "ok", protection: "go-away" })
    expect(await utils.autoPickInstance(["https://challenged.example"])).toEqual({ error: "autoPickFailed" })
    expect(await utils.autoPickInstance(["https://challenged.example", "https://proxied.example"])).toEqual({
      instance: "https://proxied.example",
    })
    expect(new Set(paths)).toEqual(new Set(["/"]))
  } finally {
    globalThis.fetch = previousFetch
  }
})

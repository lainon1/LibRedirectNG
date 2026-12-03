import { expect, spyOn, test } from "bun:test"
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

function backgroundProbes() {
  const id = "abcdefghijklmnopabcdefghijklmnop"
  const extension = `chrome-extension://${id}`
  const headers = event<Partial<chrome.webRequest.OnHeadersReceivedDetails>>()
  const connected = event<unknown>()
  registerInstanceProbes({
    runtime: { id, getURL: (path: string) => new URL(path, extension + "/").href, onConnect: connected },
    webRequest: { onHeadersReceived: headers },
  } as unknown as typeof chrome)

  function open(url: string) {
    const result = Promise.withResolvers<unknown>()
    const message = event<unknown>()
    const disconnected = event<void>()
    connected.emit({
      sender: { id, url: extension + "/pages/options/index.html" },
      name: "instance-probe",
      onMessage: message,
      onDisconnect: disconnected,
      postMessage: result.resolve,
    })
    message.emit(url)
    return { result: result.promise, disconnect: () => disconnected.emit() }
  }

  return { extension, headers, open }
}

test("observes opaque redirect headers for same-origin probes without following cross-origin targets", async () => {
  const { extension, headers, open } = backgroundProbes()
  const previousFetch = globalThis.fetch
  const requested: string[] = []
  let overlappingRequests = 0
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, options?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input)
      requested.push(url.href)
      expect(options?.redirect).toBe("manual")
      expect(options?.credentials).toBe("omit")
      if (url.pathname === "/home") return new Response("healthy")
      const sameOrigin =
        url.hostname === "healthy.example" || (url.hostname === "overlap.example" && ++overlappingRequests === 1)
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
                value: sameOrigin ? "/home" : "https://other.example/home",
              },
            ],
          }),
        0
      )
      return Object.defineProperty(new Response(null), "type", { value: "opaqueredirect" })
    },
    { preconnect: previousFetch.preconnect }
  )

  const probe = (url: string) => open(url).result

  try {
    expect(await probe("https://healthy.example")).toMatchObject({ kind: "ok" })
    expect(await probe("https://moved.example")).toEqual({ kind: "redirect" })
    expect(requested).toEqual(["https://healthy.example/", "https://healthy.example/home", "https://moved.example/"])
    const [first, second] = await Promise.all([probe("https://overlap.example"), probe("https://overlap.example")])
    expect(first).toMatchObject({ kind: "ok" })
    expect(second).toEqual({ kind: "redirect" })
    expect(overlappingRequests).toBe(2)
    expect(headers.size()).toBe(0)
  } finally {
    globalThis.fetch = previousFetch
  }
})

test("releases a canceled probe waiting for the same URL before the active request finishes", async () => {
  const { headers, open } = backgroundProbes()
  const shared = "https://shared.example/"
  const other = "https://other.example/"
  const release = Promise.withResolvers<void>()
  const requests: string[] = []
  const previousFetch = globalThis.fetch
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input)
      requests.push(url)
      if (requests.length === 1) await release.promise
      return new Response("healthy")
    },
    { preconnect: previousFetch.preconnect }
  )
  const ping = utils.ping
  const operations: ReturnType<typeof ping>[] = []
  const observed = spyOn(utils, "ping").mockImplementation((...args) => {
    const operation = ping(...args)
    operations.push(operation)
    return operation
  })

  try {
    const active = open(shared)
    const canceled = open(shared)
    const waiting = open(shared)
    const independent = open(other)
    let settled = false
    void operations[1].then(() => (settled = true))
    canceled.disconnect()
    expect(await independent.result).toMatchObject({ kind: "ok" })
    await Bun.sleep(0)
    expect(settled).toBe(true)
    expect(await operations[1]).toEqual({ kind: "unreachable" })
    expect(requests).toEqual([shared, other])
    expect(headers.size()).toBe(1)

    release.resolve()
    expect(await active.result).toMatchObject({ kind: "ok" })
    expect(await waiting.result).toMatchObject({ kind: "ok" })
    expect(requests).toEqual([shared, other, shared])
    expect(headers.size()).toBe(0)
  } finally {
    release.resolve()
    await Promise.allSettled(operations)
    observed.mockRestore()
    globalThis.fetch = previousFetch
  }
})

test("does not report a healthy response after cancellation during fetch or HTML inspection", async () => {
  const instance = "https://healthy.example"
  const duringFetch = new AbortController()
  const fetched = await utils.ping(instance, duringFetch.signal, async () => {
    duringFetch.abort()
    return { response: new Response(null) }
  })
  expect(fetched).toEqual({ kind: "unreachable" })

  const duringBody = new AbortController()
  const body = new ReadableStream(
    {
      pull() {
        duringBody.abort()
      },
    },
    { highWaterMark: 0 }
  )
  const inspected = await utils.ping(instance, duringBody.signal, async () => ({
    response: new Response(body, { headers: { "content-type": "text/html" } }),
  }))
  expect(inspected).toEqual({ kind: "unreachable" })
})

test.each([
  ["internal deadline", "<html>Healthy</html>", false, { kind: "ok" }],
  [
    "challenge before the deadline",
    '<script id="anubis_challenge" type="application/json">{}</script>',
    false,
    { kind: "challenge", provider: "anubis" },
  ],
  ["no bytes before the deadline", "", false, { kind: "unreachable" }],
  ["caller canceled", "<html>Healthy</html>", true, { kind: "unreachable" }],
] as const)("handles interrupted HTML sampling (%s)", async (_, prefix, canceled, expected) => {
  const stop = new AbortController()
  const mockTimeout = spyOn(AbortSignal, "timeout")
  if (!canceled) mockTimeout.mockReturnValue(stop.signal)
  try {
    const result = await utils.ping(
      "https://stream.example",
      canceled ? stop.signal : undefined,
      async (_, deadline) => {
        let sent = false
        const body = new ReadableStream(
          {
            start(stream) {
              deadline.addEventListener("abort", () => stream.error(deadline.reason), { once: true })
            },
            pull(stream) {
              if (sent || !prefix) {
                stop.abort()
                return
              }
              sent = true
              stream.enqueue(new TextEncoder().encode(prefix))
            },
          },
          { highWaterMark: 0 }
        )
        return { response: new Response(body, { headers: { "content-type": "text/html" } }) }
      }
    )
    expect(result).toMatchObject(expected)
  } finally {
    mockTimeout.mockRestore()
  }
})

test("bounds HTML inspection so incomplete response bodies do not exhaust the probe", async () => {
  const probe = async (status: number, prefix: string) => {
    let requests = 0
    let canceled = false
    const deadline = AbortSignal.timeout(2000)
    const result = await utils.ping("https://stream.example", deadline, async (_, signal) => {
      if (++requests > 1) return { response: new Response("healthy") }
      const body = new ReadableStream({
        start(stream) {
          if (prefix) stream.enqueue(new TextEncoder().encode(prefix))
          signal.addEventListener("abort", () => {
            if (!canceled) stream.error(signal.reason)
          })
        },
        cancel() {
          canceled = true
        },
      })
      return { response: new Response(body, { status, headers: { "content-type": "text/html" } }) }
    })
    return { result, requests, canceled }
  }
  const [healthy, retried, challenged] = await Promise.all([
    probe(200, "<html><head><title>Instance</title></head>"),
    probe(503, ""),
    probe(503, '<script id="anubis_challenge" type="application/json">{}</script>'),
  ])
  expect(healthy).toMatchObject({ result: { kind: "ok" }, requests: 1, canceled: true })
  expect(retried).toMatchObject({ result: { kind: "ok" }, requests: 2, canceled: true })
  expect(challenged).toEqual({ result: { kind: "challenge", provider: "anubis" }, requests: 1, canceled: true })
})

test("retries a temporary HTTP error when the error page body fails to load", async () => {
  let requests = 0
  const result = await utils.ping("https://stream.example", undefined, async () => {
    if (++requests > 1) return { response: new Response("healthy") }
    const body = new ReadableStream({
      pull(stream) {
        stream.error(new Error("Connection reset"))
      },
    })
    return { response: new Response(body, { status: 503, headers: { "content-type": "text/html" } }) }
  })
  expect(result.kind).toBe("ok")
  expect(requests).toBe(2)
})

test.each(["reset", "empty", "missing"])("retries an incomplete successful HTML response (%s)", async failure => {
  const instance = "https://frontend.example"
  const headers = { "content-type": "text/html" }
  function incomplete() {
    if (failure === "missing") return new Response(null, { headers })
    if (failure === "empty") return new Response("", { headers })
    return new Response(
      new ReadableStream({
        pull(stream) {
          stream.error(new Error("Connection reset after headers"))
        },
      }),
      { headers }
    )
  }

  let requests = 0
  const probe = (url: string, signal?: AbortSignal) =>
    utils.ping(url, signal, async () => ({
      response: ++requests === 1 ? incomplete() : new Response("<html>Healthy</html>", { headers }),
    }))
  expect(await utils.autoPickInstance([instance], undefined, probe)).toEqual({ instance })
  expect(requests).toBe(2)

  requests = 0
  const result = await utils.ping(instance, undefined, async () => {
    requests++
    return { response: incomplete() }
  })
  expect(result).toEqual({ kind: "unreachable" })
  expect(requests).toBe(2)
})

test("auto-pick keeps checking candidates if a probe rejects", async () => {
  const healthy = "https://healthy.example"
  const candidates = Array.from({ length: 6 }, (_, index) => `https://unreachable-${index}.example`)
  const result = await utils.autoPickInstance([...candidates, healthy], undefined, async instance => {
    if (instance !== healthy) throw new Error("Probe disconnected unexpectedly")
    await Promise.resolve()
    return { kind: "ok", time: 1 }
  })
  expect(result).toEqual({ instance: healthy })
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

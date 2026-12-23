import { expect, test } from "bun:test"
import { runInNewContext } from "node:vm"
import type { NavigationMessage, NavigationResponse } from "../src/assets/javascripts/types.ts"

const bundle = Bun.build({
  entrypoints: [new URL("../src/pages/background/redirect.ts", import.meta.url).pathname],
  target: "browser",
  format: "esm",
}).then(async result => {
  if (!result.success) throw new AggregateError(result.logs, "Could not build the redirect page")
  return await result.outputs[0].text()
})

async function redirectPage(sendMessage: (request: NavigationMessage) => Promise<NavigationResponse | undefined>) {
  const status = { textContent: "", hidden: true }
  const open = { textContent: "", href: "", hidden: true }
  let retryClick: (() => void) | undefined
  const retry = {
    textContent: "",
    hidden: true,
    before(element: typeof open) {
      expect(element).toBe(open)
    },
    addEventListener(_event: "click", callback: () => void) {
      retryClick = callback
    },
  }
  const controls: Record<string, unknown> = { "#status": status, "#retry": retry }
  const timers = new Map<number, () => void>()
  const navigations: string[] = []
  const context = {
    chrome: { i18n: { getMessage: (key: string) => key, getUILanguage: () => "en" }, runtime: { sendMessage } },
    document: {
      querySelector: (selector: string) => controls[selector],
      createElement: (tag: string) => {
        expect(tag).toBe("a")
        return open
      },
      documentElement: {},
      body: {},
    },
    location: { protocol: "chrome-extension:", replace: (url: string) => navigations.push(url) },
    URL,
    crypto,
    AbortController,
    setTimeout: (callback: () => void, delay: number) => {
      timers.set(delay, callback)
      return delay
    },
    clearTimeout: (delay: number) => timers.delete(delay),
  }
  const completed = runInNewContext(`(async () => { ${await bundle}\n })()`, context) as Promise<void>
  return { completed, status, open, retry, timers, navigations, clickRetry: () => retryClick?.() }
}

test.each([
  { reason: "a retry hint", response: { retryable: true } as const },
  { reason: "a missing reply", response: undefined },
])("the redirect page retries $reason using the same router ID", async ({ response }) => {
  const requests: NavigationMessage[] = []
  const page = await redirectPage(async request => {
    requests.push(request)
    return requests.length === 1 ? response : { url: "https://frontend.example/" }
  })
  await page.completed
  expect(requests).toHaveLength(2)
  expect(requests[0]).toEqual(requests[1])
  expect(page.navigations).toEqual(["https://frontend.example/"])
  expect(page.timers.size).toBe(0)
})

test("the redirect page reports failure after two receipt waits expire", async () => {
  let requests = 0
  const page = await redirectPage(async () => {
    requests++
    return { retryable: true }
  })
  await page.completed
  expect(requests).toBe(2)
  expect(page.navigations).toEqual([])
  expect(page.status).toEqual({ textContent: "redirectFailed", hidden: false })
  expect(page.retry.hidden).toBe(false)
})

test("the redirect page reveals a link when the destination requires a click", async () => {
  const url = "mpv://https%3A%2F%2Fexample.com%2Fvideo"
  const page = await redirectPage(async () => ({ url, requireClick: true }))
  await page.completed
  expect(page.open).toMatchObject({ href: url, hidden: false, textContent: "openDestination" })
  expect(page.navigations).toEqual([])
})

test("the redirect page surfaces a stalled message and discards its late retry hint", async () => {
  const reply = Promise.withResolvers<NavigationResponse>()
  let requests = 0
  const page = await redirectPage(() => {
    requests++
    return requests === 1 ? reply.promise : Promise.resolve({ url: "https://frontend.example/" })
  })
  page.timers.get(200)?.()
  expect(page.status).toEqual({ textContent: "redirecting", hidden: false })
  page.timers.get(10000)?.()
  await page.completed
  expect(page.status).toEqual({ textContent: "redirectFailed", hidden: false })
  expect(page.retry.hidden).toBe(false)
  reply.resolve({ retryable: true })
  await Bun.sleep(0)
  expect(requests).toBe(1)
  expect(page.navigations).toEqual([])
  page.clickRetry()
  await Bun.sleep(0)
  expect(requests).toBe(2)
  expect(page.navigations).toEqual(["https://frontend.example/"])
})

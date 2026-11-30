import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import config from "../src/config.json"
import { ruleStatusKey, serviceSettings } from "../src/assets/javascripts/types.ts"
import type { NavigationMessage, NavigationResponse, RuleStatuses, Settings } from "../src/assets/javascripts/types.ts"

type Rule = chrome.declarativeNetRequest.Rule
type NavigationReply = NavigationResponse & { ready?: boolean; status?: RuleStatuses; valid?: boolean; error?: string }
type MockSender = { id: string; url: string; frameId?: number; tab?: { id: number; incognito: boolean } }
type FrameNavigation = { tabId: number; frameId: number; url: string }
type RequestRedirect = FrameNavigation & { redirectUrl: string; parentFrameId: number; initiator?: string }

const id = "abcdefghijklmnopabcdefghijklmnop"
const extension = `chrome-extension://${id}`
const tabId = 1

function event<Args extends unknown[] = []>() {
  let handler: ((...args: Args) => unknown) | undefined
  return {
    addListener(listener: (...args: Args) => unknown) {
      handler = listener
    },
    emit(...args: Args) {
      return handler?.(...args)
    },
  }
}

function ruleStore() {
  const rules = new Map<number, Rule>()
  return {
    get: async () => [...rules.values()],
    update: async ({ removeRuleIds = [], addRules = [] }: { removeRuleIds?: number[]; addRules?: Rule[] }) => {
      for (const id of removeRuleIds) rules.delete(id)
      for (const rule of addRules) {
        if (rules.has(rule.id)) throw new Error("Duplicate rule ID")
        rules.set(rule.id, rule)
      }
    },
  }
}

const realFetch = globalThis.fetch
const writes = { dynamic: 0, session: 0 }
const reads = { settings: 0, session: 0 }
const dynamic = ruleStore()
const session = ruleStore()
const local: Record<string, unknown> & { options?: Settings } = {}
const sessionStorage: Record<string, unknown> = {}
let regexBudget = 2000
let rejectRegex: ((regex: string) => boolean) | undefined
let failDynamicUpdate = false
const nativeRegexChecker = process.env.LIBREDIRECT_TEST_RE2
const nativeRegexCache = new Map<string, boolean>()
const navigations: ({ id: number } & chrome.tabs.UpdateProperties)[] = []
const originalChrome = Object.getOwnPropertyDescriptor(globalThis, "chrome")
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator")
const clipboard = {
  open: false,
  opened: 0,
  closed: 0,
  writes: [] as string[],
  reply: undefined as Promise<{ copied: boolean }> | undefined,
}

function savedOptions(): Settings {
  if (!local.options) throw new Error("The test extension has no saved settings")
  return local.options
}
const extensionEvents = {
  installed: event<[{ reason: "install" | "update"; previousVersion?: string }]>(),
  beforeRedirect: event<[RequestRedirect]>(),
  committed: event<[FrameNavigation]>(),
  message: event<[NavigationMessage, MockSender, (response: NavigationReply) => void]>(),
  menu: event(),
  command: event<[string, { id: number; url: string; incognito: boolean }]>(),
  storage: event<[Record<string, chrome.storage.StorageChange>, string]>(),
  removed: event<[number]>(),
  created: event<[{ id: number; incognito: boolean }]>(),
}
const mockChrome = {
  extension: { inIncognitoContext: false },
  declarativeNetRequest: {
    getDynamicRules: dynamic.get,
    updateDynamicRules: async (change: Parameters<typeof dynamic.update>[0]) => {
      writes.dynamic++
      if (failDynamicUpdate) throw new Error("Simulated dynamic rule installation failure")
      await dynamic.update(change)
    },
    getSessionRules: () => {
      reads.session++
      return session.get()
    },
    updateSessionRules: async (change: Parameters<typeof session.update>[0]) => {
      writes.session++
      await session.update(change)
    },
    isRegexSupported: async ({ regex, requireCapturing }: { regex: string; requireCapturing?: boolean }) => {
      if (regex.length >= regexBudget || rejectRegex?.(regex))
        return { isSupported: false, reason: "memoryLimitExceeded" }
      if (nativeRegexChecker) {
        const input = `${requireCapturing ? 1 : 0}${regex}`
        let isSupported = nativeRegexCache.get(input)
        if (isSupported === undefined) {
          const result = Bun.spawnSync([nativeRegexChecker], { stdin: Buffer.from(`${input}\n`) })
          if (result.exitCode !== 0 && result.exitCode !== 1) throw new Error("Could not run the RE2 rule checker")
          isSupported = result.exitCode === 0
          nativeRegexCache.set(input, isSupported)
        }
        return { isSupported, reason: isSupported ? undefined : "memoryLimitExceeded" }
      }
      const hasLookaround = /\(\?[=!<]/.test(regex)
      return { isSupported: !hasLookaround }
    },
  },
  runtime: {
    id,
    getURL: (path: string) => `${extension}/${path}`.replace(/([^:]\/)\//g, "$1"),
    getManifest: () => ({ version: "3.5.1" }),
    onInstalled: extensionEvents.installed,
    onStartup: event(),
    onMessage: extensionEvents.message,
    ContextType: { OFFSCREEN_DOCUMENT: "OFFSCREEN_DOCUMENT" },
    getContexts: async () => (clipboard.open ? [{}] : []),
    sendMessage: async ({ message, text }: { message: string; text: string }) => {
      if (message !== "clipboard" || !clipboard.open) throw new Error("No clipboard document")
      clipboard.writes.push(text)
      const reply = clipboard.reply
      clipboard.reply = undefined
      return reply ?? { copied: true }
    },
  },
  offscreen: {
    Reason: { CLIPBOARD: "CLIPBOARD" },
    createDocument: async () => {
      if (clipboard.open) throw new Error("Duplicate clipboard document")
      clipboard.opened++
      clipboard.open = true
    },
    closeDocument: async () => {
      if (!clipboard.open) throw new Error("No clipboard document")
      clipboard.closed++
      clipboard.open = false
    },
  },
  tabs: {
    onRemoved: extensionEvents.removed,
    onCreated: extensionEvents.created,
    query: async () => [{ id: tabId }],
    get: async (id: number) => ({ id, url: source, incognito: false }),
    update: async (id: number, details: chrome.tabs.UpdateProperties) => {
      navigations.push({ id, ...details })
    },
  },
  webRequest: { onBeforeRedirect: extensionEvents.beforeRedirect },
  webNavigation: {
    onCommitted: extensionEvents.committed,
    onErrorOccurred: event(),
    getFrame: async () => ({ url: "https://parent.example/" }),
  },
  contextMenus: { onClicked: extensionEvents.menu, removeAll: async () => {}, create() {} },
  commands: { onCommand: extensionEvents.command },
  storage: {
    session: {
      get: async (key: string) => ({ [key]: structuredClone(sessionStorage[key]) }),
      set: async (values: Record<string, unknown>) => {
        Object.assign(sessionStorage, structuredClone(values))
      },
    },
    local: {
      getKeys: async () => Object.keys(local),
      get: async (request: string | string[]) => {
        reads.settings++
        const keys = Array.isArray(request) ? request : [request]
        return Object.fromEntries(
          keys.filter(key => Object.hasOwn(local, key)).map(key => [key, structuredClone(local[key])])
        )
      },
      set: async (values: Record<string, unknown>) => {
        const changes = Object.fromEntries(
          Object.keys(values).map(key => [
            key,
            {
              oldValue: local[key],
              newValue: values[key],
            },
          ])
        )
        Object.assign(local, structuredClone(values))
        extensionEvents.storage.emit(changes, "local")
      },
    },
    onChanged: extensionEvents.storage,
  },
  i18n: { getMessage: (key: string) => key },
  omnibox: { onInputEntered: event() },
}

async function changeOptions(edit: (current: Settings) => void) {
  const options = structuredClone(savedOptions())
  edit(options)
  await mockChrome.storage.local.set({ options })
}

async function until(ready: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (await ready()) return
    await Bun.sleep(5)
  }
  throw new Error("Timed out waiting for extension state")
}

const source = "https://www.youtube.com/watch?v=example&si=tracking#time"
function route(
  url: string,
  {
    frameId = 0,
    initiator,
    incognito = false,
    receipt = true,
    messageFirst = false,
    requestTabId = tabId,
  }: {
    frameId?: number
    initiator?: string
    incognito?: boolean
    receipt?: boolean
    messageFirst?: boolean
    requestTabId?: number
  } = {}
) {
  const redirectUrl = `${extension}/pages/background/redirect.html`
  const observe = () =>
    extensionEvents.beforeRedirect.emit({
      url,
      redirectUrl,
      initiator,
      frameId,
      tabId: requestTabId,
      parentFrameId: 0,
    })
  if (receipt && !messageFirst) observe()
  const response = new Promise<NavigationReply>(resolve =>
    extensionEvents.message.emit(
      { message: "resolveNavigation" },
      { url: redirectUrl, id, frameId, tab: { id: requestTabId, incognito } },
      resolve
    )
  )
  if (receipt && messageFirst) setTimeout(observe, 10)
  return response
}

function optionsRequest(message: NavigationMessage) {
  return new Promise<NavigationReply>(resolve =>
    extensionEvents.message.emit(
      message,
      { url: `${extension}/pages/options/index.html?theme=dark#services:reddit`, id },
      resolve
    )
  )
}

async function ruleStatus() {
  return (await optionsRequest({ message: "getRuleStatus" })).status
}

let services: typeof import("../src/assets/javascripts/services.ts").default
let rules: typeof import("../src/pages/background/rules.ts")
beforeAll(async () => {
  globalThis.chrome = mockChrome as unknown as typeof globalThis.chrome
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url === `${extension}/config.json`) return Response.json(config)
      const parsed = new URL(url)
      if (parsed.hostname === "nominatim.openstreetmap.org") {
        return Response.json([{ lat: "51.50", lon: "-0.12", boundingbox: ["51.49", "51.51", "-0.13", "-0.11"] }])
      }
      throw new Error(`Unexpected fetch ${url}`)
    },
    { preconnect: realFetch.preconnect }
  )
  services = (await import("../src/assets/javascripts/services.ts")).default
  rules = await import("../src/pages/background/rules.ts")
  await import("../src/pages/background/background.ts")
  extensionEvents.installed.emit({ reason: "install" })
  await until(async () => (await dynamic.get()).length > 0)
})
afterAll(() => {
  globalThis.fetch = realFetch
  if (originalChrome) Object.defineProperty(globalThis, "chrome", originalChrome)
  else Reflect.deleteProperty(globalThis, "chrome")
})

describe("MV3 navigation", () => {
  test("installs matching rules and reports a missing upstream default instance", async () => {
    const installed = await dynamic.get()
    expect(
      installed.some(
        rule =>
          rule.condition.resourceTypes?.some(type => type === "main_frame") &&
          rule.condition.regexFilter &&
          new RegExp(rule.condition.regexFilter).test(source)
      )
    ).toBe(true)
    const { url } = await route(source)
    const params = new URL(url ?? "").searchParams
    expect(params.get("message")).toBe("no_instance")
    expect(params.get("frontend")).toBe("invidious")
    expect(params.get("url")).toBe(source)
  })

  test("installs a domain-scoped Reddit redirect for a fresh tab", async () => {
    const config = await (await import("../src/assets/javascripts/utils.ts")).default.getConfig()
    const { writeSetting } = await import("../src/assets/javascripts/settings.ts")
    const reddit = "https://www.reddit.com/r/privacy/?sort=new"
    const redditRule = (rules: Rule[]) =>
      rules.find(
        rule =>
          rule.condition.requestDomains?.includes("reddit.com") &&
          rule.condition.resourceTypes?.some(type => type === "main_frame") &&
          rule.action.redirect?.extensionPath
      )

    regexBudget = 150
    try {
      await writeSetting("reddit", true, "enabled")
      await until(async () => !!redditRule(await dynamic.get()))
      const rule = redditRule(await dynamic.get())
      expect(rule?.condition.requestMethods).toEqual(["get"])
      const regex = new RegExp(rule?.condition.regexFilter ?? "^$")
      expect(regex.test(reddit)).toBe(true)
      expect(regex.test("https://old.reddit.com/")).toBe(true)
      expect(regex.test("https://www.reddit.com/login/")).toBe(false)
      expect(regex.test("https://other.reddit.com/")).toBe(false)
      expect(services.regexArray("reddit", new URL("https://example.com/r/privacy/"), config, savedOptions())).toBe(
        false
      )
      expect(await session.get()).toHaveLength(0)
      expect(await route(reddit)).toEqual({ url: "https://safereddit.com/r/privacy/?sort=new" })
    } finally {
      regexBudget = 2000
      await writeSetting("reddit", false, "enabled")
      await until(async () => !redditRule(await dynamic.get()))
    }
  })

  test("reports successful, partially rejected and failed automatic rule updates", async () => {
    const { writeSetting } = await import("../src/assets/javascripts/settings.ts")
    expect((await ruleStatus())?.youtube).toBe("active")
    const warn = console.warn
    const error = console.error
    try {
      console.warn = () => {}
      console.error = () => {}
      rejectRegex = regex => regex.includes("(?:www|old|np|new|amp)")
      await writeSetting("reddit", true, "enabled")
      expect((await ruleStatus())?.reddit).toBe("partial")
      failDynamicUpdate = true
      await writeSetting("reddit", true, "redirectOnlyInIncognito")
      expect(await ruleStatus()).toMatchObject({ reddit: "error", youtube: "error" })
      failDynamicUpdate = false
      rejectRegex = undefined
      expect(await ruleStatus()).toMatchObject({ reddit: "incognito", youtube: "active" })
    } finally {
      failDynamicUpdate = false
      rejectRegex = undefined
      console.warn = warn
      console.error = error
      await writeSetting("reddit", false, "enabled")
      await writeSetting("reddit", false, "redirectOnlyInIncognito")
      await ruleStatus()
    }
  })

  test("checks built-in rules for every service, frontend and redirect mode", async () => {
    const config = await (await import("../src/assets/javascripts/utils.ts")).default.getConfig()
    const defaults = await services.getDefaults()
    for (const [service, definition] of Object.entries(config.services)) {
      const singleService = { ...config, services: { [service]: definition } }
      for (const [frontend, metadata] of Object.entries(definition.frontends)) {
        const modes = definition.embeddable ? (["main_frame", "sub_frame", "both"] as const) : (["main_frame"] as const)
        for (const redirectType of modes) {
          const options: Settings = {
            ...defaults,
            [service]: { ...definition.options, frontend, redirectType, enabled: true, unsupportedUrls: "block" },
          }
          if (metadata.instanceList) options[frontend] = ["https://redirect.example"]
          const drafts = [...rules.navigationRules(singleService, options), ...rules.imageRules(singleService, options)]
          let coverage = false
          const rejected: string[] = []
          await rules.supportedRules(drafts, (owner, rule, accepted) => {
            if (!accepted) rejected.push(rule.condition.regexFilter ?? "")
            else if (owner === service && (rule.action.type === "redirect" || rule.action.type === "block"))
              coverage = true
          })
          expect({ service, frontend, redirectType, coverage, rejected }).toEqual({
            service,
            frontend,
            redirectType,
            coverage: true,
            rejected: [],
          })
        }
      }
    }
  })

  test("rewrites YouTube links and embeds with the original transformations", async () => {
    await changeOptions(options => {
      options.invidious = ["https://invidious.example"]
    })
    expect(await route(source)).toEqual({ url: "https://invidious.example/watch?v=example" })
    await changeOptions(options => {
      serviceSettings(options, "youtube").redirectType = "both"
    })
    expect(await route("https://www.youtube-nocookie.com/embed/example?si=secret", { frameId: 5 })).toEqual({
      url: "https://invidious.example/embed/example?autoplay=0",
    })
  })

  test("handles a fragmentless extension path when the browser receipt arrives after the message", async () => {
    const video = "https://www.youtube.com/watch?v=browser-event&si=tracking"
    expect(await route(video, { messageFirst: true })).toEqual({
      url: "https://invidious.example/watch?v=browser-event",
    })
    const installed = await dynamic.get()
    const capture = installed.find(
      rule =>
        rule.action.redirect?.extensionPath &&
        rule.condition.regexFilter &&
        new RegExp(rule.condition.regexFilter).test(video)
    )
    expect(capture?.action.redirect).toEqual({ extensionPath: "/pages/background/redirect.html" })
  })

  test("retains both YouTube and virtual routes when Chromium rejects a large regex batch", async () => {
    const config = await (await import("../src/assets/javascripts/utils.ts")).default.getConfig()
    const options = savedOptions()
    const candidates = rules.navigationRules(config, options)
    const mainFrameRoute = (url: string) => (rule: (typeof candidates)[number]) =>
      rule.action.redirect?.extensionPath &&
      rule.condition.resourceTypes?.some(type => type === "main_frame") &&
      rule.condition.regexFilter &&
      new RegExp(rule.condition.regexFilter).test(url)
    regexBudget = 150
    try {
      expect(candidates.some(rule => (rule.condition.regexFilter?.length ?? 0) >= regexBudget)).toBe(true)
      const compiled = await rules.supportedRules(candidates)
      expect(compiled.some(mainFrameRoute(source))).toBe(true)
      expect(compiled.some(mainFrameRoute("https://search.libredirect.invalid/?q=privacy"))).toBe(true)
    } finally {
      regexBudget = 2000
    }
  })

  test("guards the first private navigation before per-tab rules are installed", async () => {
    await changeOptions(options => {
      serviceSettings(options, "youtube").redirectOnlyInIncognito = true
    })
    expect((await ruleStatus())?.youtube).toBe("incognito")
    const ruleMatches = ({ condition }: Rule) =>
      condition.resourceTypes?.some(type => type === "main_frame") &&
      !!condition.regexFilter &&
      new RegExp(condition.regexFilter).test(source)
    const firstPrivateTab = 9
    expect((await dynamic.get()).find(ruleMatches)?.action.redirect).toEqual({
      extensionPath: "/pages/background/redirect.html",
    })
    expect((await session.get()).some(rule => rule.condition.tabIds?.includes(firstPrivateTab))).toBe(false)
    expect(await route(source, { incognito: true, requestTabId: firstPrivateTab })).toEqual({
      url: "https://invidious.example/watch?v=example",
    })
    const regular = (await session.get()).find(rule => ruleMatches(rule) && rule.condition.tabIds?.includes(tabId))
    expect(regular?.action.type).toBe("allow")
    expect(regular?.priority).toBeGreaterThan(rules.priority.guardedNavigation)
    const newRegularTab = 10
    extensionEvents.created.emit({ id: newRegularTab, incognito: false })
    await until(async () =>
      (await session.get()).some(rule => ruleMatches(rule) && !!rule.condition.tabIds?.includes(newRegularTab))
    )
    expect(await route(source)).toEqual({ url: source })
    const resume = (await session.get()).find(rule => rule.priority === rules.priority.resume)
    expect(resume?.condition.urlFilter).toBe(`|${source.split("#")[0]}|`)
    extensionEvents.committed.emit({ tabId, frameId: 0, url: source })
    await until(async () => !(await session.get()).some(rule => rule.priority === rules.priority.resume))
    await changeOptions(options => {
      serviceSettings(options, "youtube").redirectOnlyInIncognito = false
    })
    await ruleStatus()
    expect((await session.get()).some(rule => rule.priority === rules.priority.regular)).toBe(false)
  })

  test("honors exceptions, tab bypass, and explicit redirect from the popup", async () => {
    await changeOptions(options => {
      options.exceptions.regex = ["youtube\\.com/watch"]
    })
    expect(await route(source)).toEqual({ url: source })
    expect(
      (await session.get()).find(rule => rule.priority === rules.priority.bypass)?.condition.resourceTypes
    ).toContain("main_frame")
    await changeOptions(options => {
      options.exceptions.regex = []
    })
    const result = await new Promise<NavigationReply>(resolve =>
      extensionEvents.message.emit(
        { message: "redirect", tabId, expectedUrl: source },
        { id, url: `${extension}/pages/popup/index.html` },
        resolve
      )
    )
    expect(result.ready).toBe(true)
    expect(
      (await session.get()).every(
        rule => rule.priority === rules.priority.forced || rule.priority === rules.priority.forced + 1
      )
    ).toBe(true)
    expect(await route(source)).toEqual({ url: "https://invidious.example/watch?v=example" })
    extensionEvents.removed.emit(tabId)
    await until(async () => (await session.get()).length === 0)
  })

  test("rejects a direct router visit without a browser-observed redirect", async () => {
    expect(await route(source, { receipt: false })).toEqual({})
  })

  test("keeps the route local for disabled search and supports async maps", async () => {
    const { url } = await route("https://search.libredirect.invalid/?q=privacy")
    expect(new URL(url ?? "").searchParams.get("message")).toBe("disabled")
    const map = new URL("https://www.google.com/maps/dir/?api=1&origin=London&destination=Westminster")
    const result = await services.redirectAsync(map, "main_frame", null, null, false, true)
    expect(new URL(result ?? "").searchParams.get("route")).toBe("51.50,-0.12;51.50,-0.12")
  })

  test("retains the artist when rewriting Bandcamp release links", async () => {
    const url = new URL("https://artist.bandcamp.com/album/release")
    const result = await services.redirectAsync(url, "main_frame", null, null, false, true)
    expect(result).toBe("https://tent.sny.sh/release.php?artist=artist&type=album&name=release")
  })

  test("uses the saved scheme for exact URL exceptions", async () => {
    const options = structuredClone(savedOptions())
    const http = "http://www.youtube.com/watch?v=example"
    const https = http.replace("http:", "https:")
    const fragment = `${https}#t=1m`
    options.exceptions.url = [http, fragment]
    for (const url of [http, https, fragment]) {
      expect(services.isException(url, options)).toBe(url !== https)
    }
    const exact = rules.exceptionRules(options)
    expect(exact).toHaveLength(2)
    expect(
      exact.every(rule => rule.condition.urlFilter === `|${http}|` && rule.condition.isUrlFilterCaseSensitive)
    ).toBe(true)
    const literalMeta = "https://example.net/?q=*|^"
    const { regexFilter, urlFilter } = rules.exactUrlFilter(literalMeta)
    expect(urlFilter).toBeUndefined()
    const regex = new RegExp(regexFilter ?? "^$")
    expect(regex.test(literalMeta)).toBe(true)
    expect(regex.test(literalMeta.replace("*", "wrong"))).toBe(false)
  })

  test("uses literal rules for large exact lists and rejects oversized regex imports before saving", async () => {
    const { readSettings } = await import("../src/assets/javascripts/settings.ts")
    const initial = await readSettings()
    if (!initial) throw new Error("No saved settings")
    const urls = Array.from({ length: 550 }, (_, index) => `https://example.net/path/${index}`)
    const exact = { ...initial, exceptions: { url: urls, regex: [] } }
    expect(rules.exceptionRules(exact).every(rule => !!rule.condition.urlFilter && !rule.condition.regexFilter)).toBe(
      true
    )
    expect(await optionsRequest({ message: "validateRuleBudget", settings: exact })).toEqual({ valid: true })

    const patterns = urls.map((_, index) => `/path/${index}/[a-z]+$`)
    const before = await dynamic.get()
    async function validate(settings: Settings) {
      const result = await optionsRequest({ message: "validateRuleBudget", settings })
      if (!result.valid) throw new Error(result.error)
    }
    const result = await services.processUpdate({ exceptions: { regex: patterns } }, validate).then(
      () => "saved",
      error => (error instanceof Error ? error.message : String(error))
    )
    expect(result).toContain("regular-expression rules")
    expect(await readSettings()).toEqual(initial)
    expect(await dynamic.get()).toEqual(before)
  })

  test("bounds concurrent Chromium regex validation for large rule sets", async () => {
    const original = mockChrome.declarativeNetRequest.isRegexSupported
    let checking = 0
    let peak = 0
    mockChrome.declarativeNetRequest.isRegexSupported = async options => {
      checking++
      peak = Math.max(peak, checking)
      try {
        await Bun.sleep(1)
        return await original(options)
      } finally {
        checking--
      }
    }
    try {
      const settings = {
        ...savedOptions(),
        exceptions: { url: [], regex: Array.from({ length: 96 }, (_, index) => `^https://example\\.com/${index}$`) },
      }
      const drafts = rules.exceptionRules(settings)
      expect(await rules.supportedRules(drafts)).toEqual(drafts)
      expect(peak).toBeGreaterThan(1)
      expect(peak).toBeLessThanOrEqual(32)
    } finally {
      mockChrome.declarativeNetRequest.isRegexSupported = original
    }
  })

  test("uses both literal coordinates in Maps directions without calling a geocoder", async () => {
    const previousFetch = globalThis.fetch
    let lookups = 0
    globalThis.fetch = Object.assign(
      async () => {
        lookups++
        return Response.json([])
      },
      { preconnect: previousFetch.preconnect }
    )
    try {
      const url = new URL(
        "https://www.google.com/maps/dir/?api=1&origin=47.6062%2C-122.3321&destination=47.6205%2C-122.3493"
      )
      const result = await services.redirectAsync(url, "main_frame", null, null, false, true)
      expect(new URL(result ?? "").searchParams.get("route")).toBe("47.6062,-122.3321;47.6205,-122.3493")
      expect(lookups).toBe(0)
    } finally {
      globalThis.fetch = previousFetch
    }
  })

  test("computes popup actions from its existing settings snapshot", async () => {
    const config = await (await import("../src/assets/javascripts/utils.ts")).default.getConfig()
    const options = { ...savedOptions(), redlib: ["https://first.example", "https://second.example"] }
    const previousReads = reads.settings
    expect(services.tabActions(new URL("https://first.example/r/privacy"), options, config)).toEqual({
      canSwitch: true,
      original: "https://reddit.com/r/privacy",
      selection: { service: "reddit", frontend: "redlib" },
    })
    expect(reads.settings).toBe(previousReads)
  })

  test("uses direct clipboard writes and closes the fallback after queued copies", async () => {
    const copied: string[] = []
    const command = (path: string) =>
      extensionEvents.command.emit("copyRaw", {
        id: tabId,
        url: `https://safereddit.com/r/${path}`,
        incognito: false,
      })
    try {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
          clipboard: {
            writeText: async (text: string) => {
              copied.push(text)
            },
          },
        },
      })
      command("direct")
      await until(async () => copied.length === 1)
      expect(copied).toEqual(["https://reddit.com/r/direct"])
      expect(clipboard.opened).toBe(0)

      Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} })
      const first = Promise.withResolvers<{ copied: boolean }>()
      clipboard.reply = first.promise
      const previousReads = reads.settings
      command("first")
      command("second")
      await until(async () => reads.settings >= previousReads + 2 && clipboard.writes.length === 1)
      expect(clipboard.closed).toBe(0)
      first.resolve({ copied: true })
      await until(async () => clipboard.closed === 1)
      expect(clipboard.writes).toEqual(["https://reddit.com/r/first", "https://reddit.com/r/second"])
      expect(clipboard.opened).toBe(1)
      expect(clipboard.open).toBe(false)
    } finally {
      if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator)
      else Reflect.deleteProperty(globalThis, "navigator")
    }
  })

  test("switches and reverses path-based instances without matching sibling paths", async () => {
    const source = new URL("https://frontend.example/base/r/privacy?sort=new#top")
    const sibling = new URL("https://frontend.example/basement/r/privacy")
    const original = savedOptions().redlib
    const first = "https://frontend.example/base"
    const second = "https://alternative.example/mirror"
    try {
      await changeOptions(options => {
        options.redlib = [first, second]
      })
      expect(await services.computeServiceFrontend(source)).toEqual({ service: "reddit", frontend: "redlib" })
      expect(await services.computeServiceFrontend(sibling)).toBeUndefined()
      expect(await services.reverse(source)).toBe("https://reddit.com/r/privacy?sort=new")
      expect(await services.reverse(sibling)).toBeUndefined()
      const plan = { frontend: "redlib", current: first, candidates: [second], suffix: "/r/privacy?sort=new#top" }
      expect(await services.switchInstance(source)).toEqual(plan)
      await changeOptions(options => {
        options.redlib = [second]
      })
      expect(await services.switchInstance(source, { service: "reddit", previousInstance: first })).toEqual(plan)
    } finally {
      await changeOptions(options => {
        options.redlib = original
      })
    }
  })

  test("shares non-repeating rotation between popup and keyboard on an unselected frontend", async () => {
    const instances = [1, 2, 3, 4].map(index => `https://libreddit${index}.example/mirror`)
    const suffix = "/r/privacy?sort=new#top"
    let current = instances[0] + suffix
    const tabsGet = mockChrome.tabs.get
    const update = mockChrome.tabs.update
    const previous = savedOptions().libreddit
    const key = "instanceRotation/regular/libreddit"
    const popupSwitch = (expectedUrl: string) =>
      new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit(
          { message: "switchInstance", tabId, expectedUrl },
          { url: `${extension}/pages/popup/index.html`, id },
          resolve
        )
      )

    try {
      await changeOptions(options => {
        options.libreddit = instances
      })
      mockChrome.tabs.get = async id => ({ id, url: current, incognito: false })
      mockChrome.tabs.update = async (id, details) => {
        await update(id, details)
        if (details.url) current = details.url
      }
      expect(serviceSettings(savedOptions(), "reddit").frontend).toBe("redlib")
      const seen = new Set([current])
      expect((await popupSwitch(current)).ready).toBe(true)
      expect(seen.has(current)).toBe(false)
      seen.add(current)

      const beforeCommand = current
      extensionEvents.command.emit("switchInstance", { id: tabId, url: current, incognito: false })
      await until(async () => current !== beforeCommand)
      expect(seen.has(current)).toBe(false)
      seen.add(current)

      expect((await popupSwitch(current)).ready).toBe(true)
      expect(seen.has(current)).toBe(false)
      seen.add(current)
      expect([...seen].sort()).toEqual(instances.map(instance => instance + suffix).sort())

      expect((await popupSwitch(instances.find(instance => instance + suffix !== current)! + suffix)).ready).toBe(false)
      const last = current
      expect((await popupSwitch(current)).ready).toBe(true)
      expect(current).not.toBe(last)
      expect(seen.has(current)).toBe(true)
      expect(sessionStorage[key]).toMatchObject({
        visited: [last.slice(0, -suffix.length), current.slice(0, -suffix.length)],
      })
    } finally {
      mockChrome.tabs.get = tabsGet
      mockChrome.tabs.update = update
      delete sessionStorage[key]
      await changeOptions(options => {
        options.libreddit = previous
      })
    }
  })

  test("rewrites Lens and Tenor and preserves SafeTwitch originals", async () => {
    const config = await (await import("../src/assets/javascripts/utils.ts")).default.getConfig()
    const options = structuredClone(savedOptions())
    const redirect = (url: string) =>
      services.redirect(new URL(url), "main_frame", null, null, false, true, options, config)
    options.rens = ["https://lens.example/instance"]
    expect(await redirect("https://lens.google.com/uploadbyurl?url=https%3A%2F%2Fexample.com%2Fimage.jpg")).toBe(
      "https://lens.example/instance"
    )

    const tenor = serviceSettings(options, "tenor")
    tenor.enabled = true
    options.soprano = ["https://soprano.example"]
    options.mezzo = ["https://mezzo.example"]
    for (const host of ["media.tenor.com", "media1.tenor.com"]) {
      const url = `https://${host}/m/test.gif?size=small`
      tenor.frontend = "soprano"
      expect(await redirect(url)).toBe(`https://soprano.example/proxy?url=${encodeURIComponent(url)}`)
      expect(rules.imageRules(config, options).some(rule => rule.condition.regexFilter?.includes("tenor"))).toBe(false)
      tenor.frontend = "mezzo"
      const image = rules
        .imageRules(config, options)
        .find(rule => rule.condition.regexFilter && new RegExp(rule.condition.regexFilter).test(url))
      expect(image?.action.redirect?.regexSubstitution).toBe("https://mezzo.example/media/\\1\\2")
      expect(await redirect(url)).toBe(`https://mezzo.example/media/${host}/m/test.gif`)
    }
    expect(await redirect("https://tenor.com/view/test-123?lang=en")).toBe(
      "https://mezzo.example/view/test-123?lang=en"
    )
    expect(await redirect("https://media2.tenor.com/m/test.gif")).toBeUndefined()

    options.safetwitch = ["https://twitch.example"]
    for (const original of [
      "https://twitch.tv/channel",
      "https://twitch.tv/videos/123?t=2m",
      "https://clips.twitch.tv/TestClip",
    ]) {
      const destination = await redirect(original)
      expect(destination).toBeTruthy()
      expect(services.tabActions(new URL(destination!), options, config).original).toBe(original)
    }
  })

  test("accepts scheme-less instance input without accepting other schemes", async () => {
    const { instanceInputUrl } = await import("../src/assets/javascripts/utils.ts")
    expect(instanceInputUrl("  example.com:8443/mirror  ")?.href).toBe("https://example.com:8443/mirror")
    expect(instanceInputUrl("http://localhost:8080/")?.href).toBe("http://localhost:8080/")
    expect(instanceInputUrl("[::1]:8080/mirror")?.href).toBe("https://[::1]:8080/mirror")
    for (const input of ["", "invalid host", "ftp://example.com", "example.com/?query", "user@example.com"]) {
      expect(instanceInputUrl(input)).toBeUndefined()
    }
  })

  test("routes the optional frontends without changing default selections", async () => {
    const config = await (await import("../src/assets/javascripts/utils.ts")).default.getConfig()
    const options = await services.getDefaults()
    const youtube = serviceSettings(options, "youtube")
    const music = serviceSettings(options, "youtubeMusic")
    const reddit = serviceSettings(options, "reddit")
    const redirect = (url: string, type: "main_frame" | "sub_frame" = "main_frame") =>
      services.redirect(new URL(url), type, null, null, false, true, options, config)
    const original = (url: string) => services.tabActions(new URL(url), options, config).original

    expect([youtube.frontend, music.frontend, reddit.frontend]).toEqual(["invidious", "hyperpipe", "redlib"])
    expect(serviceSettings(options, "spanishDict").enabled).toBe(false)

    youtube.frontend = "vivid"
    youtube.redirectType = "both"
    options.vivid = ["https://vivid.example"]
    expect(await redirect("https://youtu.be/Example1234?si=tracker")).toBe(
      "https://vivid.example/#/watch?v=Example1234"
    )
    expect(await redirect("https://www.youtube-nocookie.com/embed/Example1234", "sub_frame")).toBe(
      "https://vivid.example/#/embed/Example1234"
    )
    expect(original("https://vivid.example/#/watch?v=Example1234")).toBe("https://youtube.com/watch?v=Example1234")

    youtube.frontend = "typetype"
    music.frontend = "typetypeMusic"
    options.typetype = ["https://type.example"]
    options.typetypeMusic = ["https://music-type.example"]
    expect(await redirect("https://www.youtube.com/results?search_query=private+search")).toBe(
      "https://type.example/search?q=private+search"
    )
    expect(await redirect("https://www.youtube.com/@creator/videos")).toBe("https://type.example/channel/@creator")
    expect(await redirect("https://music.youtube.com/watch?v=Example1234")).toBe(
      "https://music-type.example/watch?v=Example1234"
    )
    expect(await redirect("https://www.youtube-nocookie.com/embed/Example1234", "sub_frame")).toBeUndefined()
    expect(original("https://type.example/search?q=private+search")).toBe(
      "https://youtube.com/results?search_query=private+search"
    )

    reddit.enabled = true
    reddit.frontend = "kddit"
    options.kddit = ["https://kddit.example"]
    const media = "https://preview.redd.it/post.png?width=640"
    expect(await redirect("https://redd.it/test")).toBe("https://kddit.example/comments/test")
    expect(await redirect(media)).toBe(`https://kddit.example/proxy/${media}`)
    expect(original(`https://kddit.example/proxy/${media}`)).toBe(media)
    expect(original("https://kddit.example/proxy/https://unrelated.example/post.png")).toBeUndefined()
    expect(
      rules
        .imageRules(config, options)
        .some(
          rule =>
            rule.condition.regexFilter &&
            new RegExp(rule.condition.regexFilter).test(media) &&
            rule.action.redirect?.regexSubstitution === "https://kddit.example/proxy/\\0"
        )
    ).toBe(true)

    options.sdict = ["https://sdict.example"]
    expect(await redirect("https://www.spanishdict.com/examples/hola")).toBe(
      "https://sdict.example/translate/hola#examples"
    )
    expect(await redirect("https://spanishdict.com/conjugate/hablar")).toBeUndefined()
    expect(original("https://sdict.example/translate/hola#examples")).toBe("https://www.spanishdict.com/examples/hola")
  })

  test("adds new frontend defaults to an existing profile on reload", async () => {
    const current = structuredClone(savedOptions())
    const older: Settings = { ...current, theme: "dark" }
    for (const key of ["vivid", "typetype", "typetypeMusic", "spanishDict", "sdict", "kddit"]) delete older[key]
    try {
      await mockChrome.storage.local.set({ options: older })
      extensionEvents.installed.emit({ reason: "update", previousVersion: mockChrome.runtime.getManifest().version })
      await until(async () => Object.hasOwn(savedOptions(), "spanishDict"))
      expect(savedOptions().theme).toBe("dark")
      expect(savedOptions().vivid).toEqual(["https://vivid.errexe.xyz"])
      expect(serviceSettings(savedOptions(), "spanishDict").enabled).toBe(false)
    } finally {
      await mockChrome.storage.local.set({ options: current })
    }
  })

  test("removes extra search parameters while preserving repeated queries", async () => {
    const plain = new URL("https://search.libredirect.invalid/?q=two%20words")
    const tracked = new URL("https://search.libredirect.invalid/?q=two%20words&tracking=1&q=second")
    const args = ["main_frame", null, null, false, true] as const
    expect(await services.redirectAsync(plain, ...args)).toBe("https://nyc1.sx.ggtyler.dev/?q=two%20words")
    expect(await services.redirectAsync(tracked, ...args)).toBe("https://nyc1.sx.ggtyler.dev/?q=two+words&q=second")
  })

  test("skips Chrome rule and storage calls for warm navigation and a theme-only edit", async () => {
    await new Promise<void>(resolve => setImmediate(resolve))
    const previousReads = { ...reads }
    const previousWrites = { ...writes }
    await changeOptions(options => {
      options.theme = "dark"
    })
    expect(await route(source)).toEqual({ url: "https://invidious.example/watch?v=example" })
    extensionEvents.committed.emit({ tabId, frameId: 0, url: "https://example.com/" })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(reads).toEqual(previousReads)
    expect(writes).toEqual(previousWrites)
  })

  test("pings each sampled instance once per round without changing the candidate list", async () => {
    const utils = (await import("../src/assets/javascripts/utils.ts")).default
    const candidates = Object.freeze(Array.from({ length: 6 }, (_, index) => `https://instance${index}.example`))
    const pings = new Map<string, number>()
    const previousFetch = globalThis.fetch
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const host = new URL(input instanceof Request ? input.url : String(input)).origin
        pings.set(host, (pings.get(host) ?? 0) + 1)
        return new Response()
      },
      { preconnect: previousFetch.preconnect }
    )
    try {
      const fastest = await utils.autoPickInstance(candidates, new URL(`${candidates[0]}/watch`))
      if (!fastest) throw new Error("No instance was selected")
      expect(candidates.slice(1)).toContain(fastest)
      expect(pings.has(candidates[0])).toBe(false)
      expect([...pings.values()]).toEqual([3, 3, 3, 3, 3])
    } finally {
      globalThis.fetch = previousFetch
    }
  })

  test("selects only healthy instances and returns no instance when all probes fail", async () => {
    const utils = (await import("../src/assets/javascripts/utils.ts")).default
    const healthy = "https://healthy.example"
    const broken = "https://broken.example"
    const previousFetch = globalThis.fetch
    try {
      globalThis.fetch = Object.assign(
        async (input: string | URL | Request) =>
          new Response(null, {
            status: String(input).startsWith(healthy) ? 200 : 503,
          }),
        { preconnect: previousFetch.preconnect }
      )
      expect(await utils.autoPickInstance([broken, healthy])).toBe(healthy)
      expect(await utils.autoPickInstance([broken, "https://also-broken.example"])).toBeUndefined()
    } finally {
      globalThis.fetch = previousFetch
    }
  })

  test("plans popup actions without resolving addresses or contacting an instance", async () => {
    const maps = new URL("https://www.google.com/maps/dir/?api=1&origin=Station&destination=Park")
    const config = await (await import("../src/assets/javascripts/utils.ts")).default.getConfig()
    expect(serviceSettings(savedOptions(), "maps").enabled).toBe(false)
    const previous = globalThis.fetch
    const attempts: string[] = []
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        attempts.push(String(input))
        throw new Error("Unexpected network request")
      },
      { preconnect: previous.preconnect }
    )
    try {
      expect(services.canRedirect(maps, savedOptions(), config)).toBe(true)
      expect(attempts).toEqual([])
    } finally {
      globalThis.fetch = previous
    }
  })

  test("updates independent settings keys and keeps old flat settings imports readable", async () => {
    const { readSettings, replaceSettings, writeSetting } = await import("../src/assets/javascripts/settings.ts")
    const initial = await readSettings()
    if (!initial) throw new Error("No settings")
    await Promise.all([
      writeSetting("fetchInstances", "codeberg"),
      writeSetting("youtube", false, "enabled"),
      writeSetting("youtube", "both", "redirectType"),
    ])
    const latest = await readSettings()
    expect(latest?.fetchInstances).toBe("codeberg")
    expect(latest && serviceSettings(latest, "youtube")).toMatchObject({ enabled: false, redirectType: "both" })
    await replaceSettings(initial)
    expect(await readSettings()).toEqual(initial)
  })

  test("validates imported settings before committing them", async () => {
    const { readSettings, replaceSettings } = await import("../src/assets/javascripts/settings.ts")
    const initial = await readSettings()
    if (!initial) throw new Error("No saved settings")
    for (const imported of [
      { youtube: { frontend: "invidious", enabled: "false" } },
      { youtube: { redirectType: "invalid" } },
      { youtube: { frontend: "unknown" } },
      { invidious: ["not a URL"] },
      { invidious: ["file:///tmp/instance"] },
      { exceptions: { regex: ["["] } },
      {},
    ]) {
      expect(
        await services.processUpdate(imported).then(
          () => "saved",
          () => "rejected"
        )
      ).toBe("rejected")
      expect(await readSettings()).toEqual(initial)
    }
    try {
      await services.processUpdate({
        version: "3.5.1",
        theme: "dark",
        youtube: { enabled: false, frontend: "invidious" },
        invidious: ["https://video.example/base/", "https://video.example/base"],
      })
      expect(await readSettings()).toMatchObject({
        theme: "dark",
        youtube: { enabled: false, frontend: "invidious" },
        invidious: ["https://video.example/base"],
      })
    } finally {
      await replaceSettings(initial)
    }
  })

  test("shares forced rules across tabs and only removes the closed tab", async () => {
    const popup = { id, url: `${extension}/pages/popup/index.html` }
    const force = (tabId: number) =>
      new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit({ message: "redirect", tabId, expectedUrl: source }, popup, resolve)
      )
    expect((await force(2)).ready).toBe(true)
    const count = (await session.get()).length
    expect(count).toBeGreaterThan(0)
    expect((await force(3)).ready).toBe(true)
    expect(await session.get()).toHaveLength(count)
    expect((await session.get()).every(rule => rule.condition.tabIds?.join(",") === "2,3")).toBe(true)
    extensionEvents.removed.emit(2)
    await until(async () => (await session.get()).every(rule => rule.condition.tabIds?.join(",") === "3"))
    extensionEvents.removed.emit(3)
    await until(async () => (await session.get()).length === 0)
  })

  test("keeps image, outbound-link and private-only exclusions aligned", async () => {
    const config = await (await import("../src/assets/javascripts/utils.ts")).default.getConfig()
    const options = structuredClone(savedOptions())
    const youtube = serviceSettings(options, "youtube")
    youtube.frontend = "piped"
    youtube.redirectType = "both"
    const thumbnail = new URL("https://i.ytimg.com/vi/sample/default.jpg")
    expect(services.regexArray("youtube", thumbnail, config, options, "piped")).toBe(false)
    expect(
      rules
        .imageRules(config, options)
        .some(rule => rule.condition.regexFilter && new RegExp(rule.condition.regexFilter).test(thumbnail.href))
    ).toBe(false)
    const pinterest = serviceSettings(options, "pinterest")
    pinterest.enabled = true
    pinterest.unsupportedUrls = "block"
    const apiImage = new URL("https://api.pinterest.com/example.png")
    expect(services.regexArray("pinterest", apiImage, config, options)).toBe(false)
    const matching = rules
      .imageRules(config, options)
      .filter(rule => rule.condition.regexFilter && new RegExp(rule.condition.regexFilter).test(apiImage.href))
    expect(matching).toHaveLength(1)
    expect(matching[0].condition.excludedRequestDomains).toContain("api.pinterest.com")
    const external = new URL("https://www.youtube.com/redirect?q=https%3A%2F%2Fexample.org%2F")
    expect(await services.redirect(external, "main_frame", null, null, false, true, options, config)).toBeUndefined()
    expect(
      rules
        .navigationRules(config, options)
        .some(
          rule =>
            rule.action.type === "allow" &&
            rule.condition.regexFilter &&
            new RegExp(rule.condition.regexFilter).test(external.href)
        )
    ).toBe(true)
    expect(services.regexArray("chatGpt", new URL("https://chatgpt.com.example/"), config, options)).toBe(false)
    youtube.redirectOnlyInIncognito = true
    const matchesVideo = (rule: { condition: { regexFilter?: string } }) =>
      rule.condition.regexFilter && new RegExp(rule.condition.regexFilter).test(source)
    expect(rules.navigationRules(config, options).some(matchesVideo)).toBe(false)
    expect(rules.navigationRules(config, options, { privateOnly: true }).some(matchesVideo)).toBe(true)
  })

  test("sends eligible fixed redirects directly to their frontend", async () => {
    const config = await (await import("../src/assets/javascripts/utils.ts")).default.getConfig()
    const options = structuredClone(savedOptions())
    serviceSettings(options, "chatGpt").enabled = true
    const url = new URL("https://chatgpt.com/")
    const destination = await services.redirect(url, "main_frame", null, null, false, false, options, config)
    expect(destination).toBe("https://duckduckgo.com/?q=DuckDuckGo+AI+Chat&ia=chat&duckai=1")
    const direct = rules.navigationRules(config, options).find(rule => rule.action.redirect?.url === destination)
    expect(direct?.condition.regexFilter).toBeDefined()
    expect(new RegExp(direct?.condition.regexFilter ?? "^$").test(url.href)).toBe(true)
  })

  test("recognizes 𝕏 and legacy Twitter links and reverses to x.com", async () => {
    const config = await (await import("../src/assets/javascripts/utils.ts")).default.getConfig()
    const options = structuredClone(savedOptions())
    const service = serviceSettings(options, "twitter")
    service.enabled = true
    options[service.frontend] = ["https://frontend.example"]
    expect(config.services.twitter.name).toBe("𝕏")

    for (const host of ["x.com", "twitter.com"]) {
      const url = new URL(`https://${host}/example/status/123`)
      expect(await services.redirect(url, "main_frame", null, null, false, false, options, config)).toBe(
        "https://frontend.example/example/status/123#m"
      )
    }
    const frontend = new URL("https://frontend.example/example/status/123")
    expect(services.tabActions(frontend, options, config).original).toBe("https://x.com/example/status/123")
  })

  test("updates image rules when settings change", async () => {
    const options = structuredClone(savedOptions())
    serviceSettings(options, "imgur").enabled = true
    serviceSettings(options, "imgur").redirectType = "both"
    await mockChrome.storage.local.set({ options })
    await until(async () =>
      (await dynamic.get()).some(
        rule =>
          rule.condition.resourceTypes?.some(type => type === "image") &&
          rule.condition.regexFilter &&
          new RegExp(rule.condition.regexFilter).test("https://i.imgur.com/example.jpg") &&
          rule.action.redirect?.regexSubstitution === "https://rimgo.vern.cc\\1"
      )
    )
  })

  test("merges many settings patches with one baseline copy and preserves patch order", async () => {
    const { applySettingsChanges } = await import("../src/assets/javascripts/settings.ts")
    let baselineCopies = 0
    const base = new Proxy(savedOptions(), {
      ownKeys(target) {
        baselineCopies++
        return Reflect.ownKeys(target)
      },
    })
    const replacement = { ...serviceSettings(base, "youtube"), frontend: "invidious" }
    const changes = {
      "settings/youtube/frontend": { newValue: "piped" },
      "settings/youtube": { newValue: replacement },
      "settings/youtube/redirectType": { newValue: "sub_frame" },
      ...Object.fromEntries(
        Array.from({ length: 128 }, (_, index) => [`settings/profile${index}/enabled`, { newValue: true }])
      ),
    }
    const updated = applySettingsChanges(base, changes)
    expect(baselineCopies).toBe(1)
    expect(updated.youtube).toMatchObject({ frontend: "invidious", redirectType: "sub_frame" })
    expect(updated.profile127).toEqual({ enabled: true })
    expect(replacement.redirectType).not.toBe("sub_frame")
    expect(base.profile127).toBeUndefined()
  })

  test("reports installed rules in a separate incognito worker without rebuilding them", async () => {
    const { writeSetting } = await import("../src/assets/javascripts/settings.ts")
    await writeSetting("reddit", true, "enabled")
    await writeSetting("reddit", true, "redirectOnlyInIncognito")
    const installed = await ruleStatus()
    expect(installed).toMatchObject({ youtube: "active", reddit: "incognito" })
    expect(local[ruleStatusKey]).toEqual(installed)

    const privateMessage = event<[NavigationMessage, MockSender, (response: NavigationReply) => void]>()
    const regularChrome = globalThis.chrome
    globalThis.chrome = {
      ...mockChrome,
      extension: { inIncognitoContext: true },
      runtime: { ...mockChrome.runtime, onInstalled: event(), onStartup: event(), onMessage: privateMessage },
      storage: { ...mockChrome.storage, onChanged: event() },
      tabs: { ...mockChrome.tabs, onCreated: event(), onRemoved: event() },
      webRequest: { onBeforeRedirect: event() },
      webNavigation: { ...mockChrome.webNavigation, onCommitted: event(), onErrorOccurred: event() },
      contextMenus: undefined,
      commands: undefined,
      omnibox: undefined,
    } as unknown as typeof globalThis.chrome
    try {
      const worker = await Bun.build({
        entrypoints: [new URL("../src/pages/background/background.ts", import.meta.url).pathname],
        format: "esm",
        target: "browser",
        minify: true,
      })
      if (!worker.success) throw new AggregateError(worker.logs, "Could not build the incognito worker")
      const script = Buffer.from(await worker.outputs[0].text()).toString("base64")
      await import(`data:text/javascript;base64,${script}`)
      const previousWrites = { ...writes }
      const reply = await new Promise<NavigationReply>(resolve =>
        privateMessage.emit({ message: "getRuleStatus" }, { id, url: `${extension}/pages/options/index.html` }, resolve)
      )
      expect(reply.status).toEqual(installed)
      expect(writes).toEqual(previousWrites)
    } finally {
      globalThis.chrome = regularChrome
      await writeSetting("reddit", false, "enabled")
      await writeSetting("reddit", false, "redirectOnlyInIncognito")
      await ruleStatus()
    }
  })
})

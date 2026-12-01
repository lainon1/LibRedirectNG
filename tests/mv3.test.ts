import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import config from "../src/config.json"
import { replaceSettings as replaceTestSettings } from "../src/assets/javascripts/settings.ts"
import { priorityInstance, ruleStatusKey, serviceSettings } from "../src/assets/javascripts/types.ts"
import type { NavigationMessage, NavigationResponse, RuleStatuses, Settings } from "../src/assets/javascripts/types.ts"

type Rule = chrome.declarativeNetRequest.Rule
type NavigationReply = NavigationResponse & {
  ready?: boolean
  status?: RuleStatuses
  revision?: string
  valid?: boolean
  error?: string
}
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
  navigationTarget: event<[{ tabId: number; sourceTabId: number; sourceFrameId: number; url: string }]>(),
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
    getURL: (path: string) => new URL(path, `${extension}/`).href,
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
    onCreatedNavigationTarget: extensionEvents.navigationTarget,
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
      get: async (request: string | string[] | null) => {
        reads.settings++
        const keys = request === null ? Object.keys(local) : Array.isArray(request) ? request : [request]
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
      remove: async (keys: string[]) => {
        const changes = Object.fromEntries(keys.map(key => [key, { oldValue: local[key] }]))
        for (const key of keys) delete local[key]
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

async function startIsolatedWorker(incognito: boolean, declarativeNetRequest = mockChrome.declarativeNetRequest) {
  const created = event<[{ id: number; incognito: boolean }]>()
  const message = event<[NavigationMessage, MockSender, (response: NavigationReply) => void]>()
  const previous = globalThis.chrome
  globalThis.chrome = {
    ...mockChrome,
    declarativeNetRequest,
    extension: { inIncognitoContext: incognito },
    runtime: { ...mockChrome.runtime, onInstalled: event(), onStartup: event(), onMessage: message },
    storage: { ...mockChrome.storage, onChanged: event() },
    tabs: { ...mockChrome.tabs, onCreated: created, onRemoved: event() },
    webRequest: { onBeforeRedirect: event() },
    webNavigation: {
      ...mockChrome.webNavigation,
      onCreatedNavigationTarget: event(),
      onCommitted: event(),
      onErrorOccurred: event(),
    },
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
    if (!worker.success) throw new AggregateError(worker.logs, "Could not build the isolated worker")
    const script = Buffer.from(`${await worker.outputs[0].text()}\n// ${crypto.randomUUID()}`).toString("base64")
    await import(`data:text/javascript;base64,${script}`)
  } finally {
    globalThis.chrome = previous
  }
  const getStatus = () =>
    new Promise<NavigationReply>(resolve =>
      message.emit({ message: "getRuleStatus" }, { id, url: `${extension}/pages/options/index.html` }, resolve)
    )
  return { created, getStatus }
}

let services: typeof import("../src/assets/javascripts/services.ts").default
let rules: typeof import("../src/pages/background/rules.ts")
let installedDefaults: Settings
let navigationProfile: Settings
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
  installedDefaults = structuredClone(savedOptions())
  navigationProfile = {
    ...installedDefaults,
    youtube: { ...serviceSettings(installedDefaults, "youtube"), redirectType: "both" },
    invidious: ["https://invidious.example"],
  }
})
afterAll(() => {
  globalThis.fetch = realFetch
  if (originalChrome) Object.defineProperty(globalThis, "chrome", originalChrome)
  else Reflect.deleteProperty(globalThis, "chrome")
})

describe("MV3 navigation", () => {
  beforeEach(async () => {
    const tabs = new Set((await session.get()).flatMap(rule => rule.condition.tabIds ?? []))
    for (const id of tabs) extensionEvents.removed.emit(id)
    await replaceTestSettings(navigationProfile)
    await ruleStatus()
  })

  test("installs matching rules and reports a missing upstream default instance", async () => {
    await replaceTestSettings(installedDefaults)
    await ruleStatus()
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
    const set = mockChrome.storage.local.set
    let statusWrites = 0
    mockChrome.storage.local.set = async values => {
      if (Object.hasOwn(values, ruleStatusKey)) statusWrites++
      await set(values)
    }
    try {
      console.warn = () => {}
      console.error = () => {}
      rejectRegex = regex => regex.includes("(?:www|old|np|new|amp)")
      await writeSetting("reddit", true, "enabled")
      expect((await ruleStatus())?.reddit).toBe("partial")
      failDynamicUpdate = true
      await writeSetting("reddit", true, "redirectOnlyInIncognito")
      expect(await ruleStatus()).toMatchObject({ reddit: "error", youtube: "error" })
      const failedWrites = statusWrites
      expect(await ruleStatus()).toMatchObject({ reddit: "error", youtube: "error" })
      expect(statusWrites).toBe(failedWrites)
      failDynamicUpdate = false
      rejectRegex = undefined
      expect(await ruleStatus()).toMatchObject({ reddit: "incognito", youtube: "active" })
    } finally {
      failDynamicUpdate = false
      rejectRegex = undefined
      console.warn = warn
      console.error = error
      mockChrome.storage.local.set = set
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
          if (frontend === "customDesktopApp")
            serviceSettings(options, service).desktopProtocol = "player://open?url={url}"
          if (metadata.instanceList) options[frontend] = ["https://redirect.example"]
          const drafts = [
            ...rules.navigationRules(singleService, options),
            ...rules.imageRules(singleService, options),
            ...rules.widgetScriptRules(singleService, options),
          ]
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
    expect(await route(source)).toEqual({ url: "https://invidious.example/watch?v=example" })
    expect(await route("https://www.youtube-nocookie.com/embed/example?si=secret", { frameId: 5 })).toEqual({
      url: "https://invidious.example/embed/example?autoplay=0",
    })
    expect(await route("https://youtu.be/abcdefghijk/")).toEqual({
      url: "https://invidious.example/watch?v=abcdefghijk",
    })
    expect(await route("https://www.youtube-nocookie.com/embed/example?autoplay=1", { frameId: 6 })).toEqual({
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

  test("restores tab-scoped rules after a worker restart and removes legacy forced rules", async () => {
    await changeOptions(options => {
      serviceSettings(options, "youtube").redirectOnlyInIncognito = true
    })
    expect((await ruleStatus())?.youtube).toBe("incognito")
    const newTab = 384
    const legacy = 80000
    const restartedSession = ruleStore()
    await restartedSession.update({
      addRules: [
        ...(await session.get()),
        {
          id: legacy,
          priority: 20,
          action: { type: rules.RuleActionType.ALLOW },
          condition: { urlFilter: "*", tabIds: [tabId] },
        },
      ],
    })
    const worker = await startIsolatedWorker(false, {
      ...mockChrome.declarativeNetRequest,
      getSessionRules: restartedSession.get,
      updateSessionRules: restartedSession.update,
    })
    const previousDynamicWrites = writes.dynamic
    worker.created.emit({ id: newTab, incognito: false })
    await until(async () =>
      (await restartedSession.get()).some(
        rule => rule.priority === rules.priority.regular && rule.condition.tabIds?.includes(newTab)
      )
    )
    expect((await restartedSession.get()).some(rule => rule.id === legacy)).toBe(false)
    expect(writes.dynamic).toBe(previousDynamicWrites)
  })

  test("keeps exceptions scoped to the matched navigation and allows explicit redirects", async () => {
    await changeOptions(options => {
      options.exceptions.regex = ["youtube\\.com/watch\\?v=example"]
    })
    expect(await route(source)).toEqual({ url: source })
    expect(
      (await session.get()).find(rule => rule.priority === rules.priority.resume)?.condition.resourceTypes
    ).toContain("main_frame")
    extensionEvents.committed.emit({ tabId, frameId: 0, url: source })
    await until(async () => !(await session.get()).some(rule => rule.priority === rules.priority.resume))
    expect((await session.get()).some(rule => rule.priority === rules.priority.bypass)).toBe(false)
    expect(await route("https://www.youtube.com/watch?v=another")).toEqual({
      url: "https://invidious.example/watch?v=another",
    })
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
    expect(await session.get()).toHaveLength(0)
    expect(navigations.at(-1)).toMatchObject({ id: tabId, url: "https://invidious.example/watch?v=example" })
    expect(await route(source)).toEqual({ url: "https://invidious.example/watch?v=example" })
    extensionEvents.removed.emit(tabId)
    await until(async () => (await session.get()).length === 0)
  })

  test("carries a matching opener exception into the child tab's first navigation", async () => {
    const opener = "https://www.youtube.com/"
    const child = 239
    const originalGetFrame = mockChrome.webNavigation.getFrame
    const initial = structuredClone(savedOptions())
    mockChrome.webNavigation.getFrame = async () => ({ url: opener })
    try {
      await changeOptions(options => {
        options.exceptions.url = [opener]
      })
      extensionEvents.navigationTarget.emit({ tabId: child, sourceTabId: tabId, sourceFrameId: 0, url: source })
      expect(await route(source, { requestTabId: child })).toEqual({ url: source })
      extensionEvents.committed.emit({ tabId: child, frameId: 0, url: source })
      await until(async () => !(await session.get()).some(rule => rule.condition.tabIds?.includes(child)))
      expect(await route(source, { requestTabId: child })).toEqual({
        url: "https://invidious.example/watch?v=example",
      })
    } finally {
      mockChrome.webNavigation.getFrame = originalGetFrame
      extensionEvents.removed.emit(child)
      await mockChrome.storage.local.set({ options: initial })
      await ruleStatus()
    }
  })

  test("requires a click to open YouTube embeds or a configured desktop handler", async () => {
    const initial = structuredClone(savedOptions())
    const video = "https://www.youtube.com/watch?v=abcdefghijk&si=track"
    try {
      await changeOptions(options => {
        const youtube = serviceSettings(options, "youtube")
        youtube.enabled = true
        youtube.frontend = "customDesktopApp"
        youtube.desktopProtocol = "player://open?url={url}"
        youtube.redirectType = "both"
        youtube.openEmbedsInFreeTube = true
      })
      const web = "https://www.youtube.com/watch?v=abcdefghijk"
      expect(await route(video)).toEqual({
        url: `player://open?url=${encodeURIComponent(web)}`,
        requireClick: true,
      })
      expect(await route("https://www.youtube-nocookie.com/embed/abcdefghijk", { frameId: 14 })).toEqual({
        url: `freetube:${web}`,
        requireClick: true,
      })
      await changeOptions(options => {
        const youtube = serviceSettings(options, "youtube")
        youtube.frontend = "mpv"
      })
      expect(await route(video)).toEqual({ url: `mpv://${encodeURIComponent(web)}`, requireClick: true })
      const { customDesktopProtocol } = await import("../src/assets/javascripts/desktop-apps.ts")
      expect(customDesktopProtocol("https://example.com/?url={url}")).toBeUndefined()
      expect(customDesktopProtocol("player://open?url={url}&again={url}")).toBeUndefined()
      const config = await (await import("../src/assets/javascripts/utils.ts")).default.getConfig()
      const options = savedOptions()
      expect(
        services.regexArray("youtube", new URL("https://www.youtube.com/feed/history"), config, options, "mpv")
      ).toBe(false)
      expect(services.regexArray("youtube", new URL("https://youtu.be/abcdefghijk"), config, options, "mpv")).toBe(true)
    } finally {
      await mockChrome.storage.local.set({ options: initial })
      await ruleStatus()
    }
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
    for (const [path, params] of [
      ["album/release", "type=album&name=release"],
      ["album/release/", "type=album&name=release"],
      ["track/a%26b/", "type=track&name=a%26b"],
    ]) {
      const url = new URL(`https://artist.bandcamp.com/${path}`)
      const result = await services.redirectAsync(url, "main_frame", null, null, false, true)
      expect(result).toBe(`https://tent.sny.sh/release.php?artist=artist&${params}`)
    }
  })

  test("redirects file-sharing entry points to a configurable Patchy instance", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    const sendFiles = serviceSettings(options, "sendFiles")
    sendFiles.enabled = true
    sendFiles.frontend = "patchy"
    const redirect = (href: string) =>
      services.redirect(new URL(href), "main_frame", null, null, false, false, options, bundledConfig)

    for (const url of ["https://send.libredirect.invalid/", "https://send.firefox.com/", "https://sendfiles.online/"]) {
      expect(await redirect(url)).toBe("https://patchy.moe")
    }
    expect(await redirect("https://send.firefox.com/download/123")).toBeUndefined()
    expect(await redirect("https://patchy.moe/")).toBeUndefined()
    options.patchy = ["https://files.example"]
    expect(await redirect("https://sendfiles.online/")).toBe("https://files.example")
  })

  test("serves bundled 𝕏 widget code while sending its iframe to the configured instance", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    const twitter = serviceSettings(options, "twitter")
    twitter.enabled = true
    twitter.redirectType = "both"
    const script = (rule: { condition: chrome.declarativeNetRequest.RuleCondition }) =>
      rule.condition.resourceTypes?.includes(rules.ResourceType.SCRIPT)
    const target = "https://nitter.example/base"
    for (const frontend of ["nitter", "shitter"]) {
      twitter.frontend = frontend
      options[frontend] = ["http://insecure.example", target, "https://second.example"]
      const ruleset = rules.dynamicRuleDrafts(bundledConfig, options)
      const rule = ruleset.find(script)
      expect(rule?.condition.requestMethods).toEqual(["get"])
      expect(rule?.condition.resourceTypes).toEqual(["script"])
      expect(rule?.action.redirect).toEqual({ extensionPath: "/pages/background/twitter-widgets.js" })
      const pattern = new RegExp(rule?.condition.regexFilter ?? "^$")
      for (const host of ["platform.x.com", "platform.twitter.com"]) {
        expect(pattern.test(`https://${host}/widgets.js?v=1`)).toBe(true)
        expect(pattern.test(`https://${host}/another.js`)).toBe(false)
        expect(pattern.test(`https://${host}.example/widgets.js`)).toBe(false)
        expect(
          await services.redirect(
            new URL(`https://${host}/embed/Tweet.html?id=123&ref_src=tracking`),
            "sub_frame",
            null,
            new URL("https://publisher.example/"),
            false,
            false,
            options,
            bundledConfig
          )
        ).toBe(`${target}/embed/Tweet.html?id=123`)
      }
    }

    const widgetRules = () => rules.widgetScriptRules(bundledConfig, options)
    twitter.redirectType = "sub_frame"
    expect(widgetRules()[0]?.condition.excludedInitiatorDomains).toContain("twitter.com")
    twitter.redirectType = "main_frame"
    expect(widgetRules()).toHaveLength(0)
    twitter.redirectType = "both"
    twitter.enabled = false
    expect(widgetRules()).toHaveLength(0)
    twitter.enabled = true
    twitter.redirectOnlyInIncognito = true
    expect(rules.dynamicRuleDrafts(bundledConfig, options).some(script)).toBe(false)
    expect(rules.widgetScriptRules(bundledConfig, options, { privateOnly: true })).toHaveLength(1)
    options.exceptions.url.push("https://platform.x.com/widgets.js")
    expect(rules.exceptionRules(options).find(script)?.action.type).toBe("allow")
  })

  test("uses the default instance for fresh navigations and updates the installed media rules", async () => {
    const { writeSetting } = await import("../src/assets/javascripts/settings.ts")
    const first = "https://redlib-first.example/mirror"
    const preferred = "https://redlib-default.example/base"
    const reddit = "https://www.reddit.com/r/privacy"
    const pinnedUrl = `${preferred}/r/privacy`
    const imageRule = async () =>
      (await dynamic.get()).find(
        ({ condition }) =>
          condition.resourceTypes?.includes(rules.ResourceType.IMAGE) &&
          condition.regexFilter &&
          new RegExp(condition.regexFilter).test("https://i.redd.it/photo.png")
      )
    await changeOptions(options => {
      Object.assign(serviceSettings(options, "reddit"), { enabled: true, frontend: "redlib", redirectType: "both" })
      options.redlib = [first, preferred]
      options.priorityInstances = { redlib: preferred }
    })
    const before = await optionsRequest({ message: "getRuleStatus" })
    expect(before.status?.reddit).toBe("active")
    expect((await imageRule())?.action.redirect?.regexSubstitution).toBe(`${preferred}/img\\1`)
    expect(await route(reddit)).toEqual({ url: pinnedUrl })

    const tabsGet = mockChrome.tabs.get
    try {
      mockChrome.tabs.get = async id => ({ id, url: pinnedUrl, incognito: false })
      const switched = await new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit(
          { message: "switchInstance", tabId, expectedUrl: pinnedUrl },
          { url: `${extension}/pages/popup/index.html`, id },
          resolve
        )
      )
      expect(switched.ready).toBe(true)
      expect(navigations.at(-1)?.url).toBe(`${first}/r/privacy`)
      expect(await route(reddit)).toEqual({ url: pinnedUrl })
    } finally {
      mockChrome.tabs.get = tabsGet
      delete sessionStorage["instanceRotation/regular/redlib"]
    }

    await writeSetting("priorityInstances", first, "redlib")
    const after = await optionsRequest({ message: "getRuleStatus" })
    expect(after.revision).not.toBe(before.revision)
    expect((await imageRule())?.action.redirect?.regexSubstitution).toBe(`${first}/img\\1`)
    expect(await route(reddit)).toEqual({ url: `${first}/r/privacy` })
  })

  test("uses eligible media destinations when a default cannot serve a request", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    const twitter = serviceSettings(options, "twitter")
    Object.assign(twitter, { enabled: true, frontend: "nitter", redirectType: "both" })
    const https = "https://nitter.example"
    const http = "http://nitter-default.example"
    const preferred = "https://nitter-default.example/base"
    options.nitter = [https, http, preferred]
    options.priorityInstances = { nitter: preferred }
    const embed = new URL("https://platform.x.com/embed/Tweet.html?id=123")
    const embedDestination = () =>
      services.redirect(
        embed,
        "sub_frame",
        null,
        new URL("https://publisher.example"),
        false,
        false,
        options,
        bundledConfig
      )
    expect(await embedDestination()).toBe(`${preferred}/embed/Tweet.html?id=123`)
    expect(rules.widgetScriptRules(bundledConfig, options)[0]?.condition.excludedInitiatorDomains).toContain(
      "nitter-default.example"
    )
    options.priorityInstances.nitter = http
    expect(await embedDestination()).toBe(`${https}/embed/Tweet.html?id=123`)
    expect(rules.widgetScriptRules(bundledConfig, options)[0]?.condition.excludedInitiatorDomains).toContain(
      "nitter.example"
    )
    options.nitter = [http]
    expect(await embedDestination()).toBeUndefined()
    expect(rules.widgetScriptRules(bundledConfig, options)).toHaveLength(0)

    Object.assign(serviceSettings(options, "youtube"), { enabled: true, frontend: "invidious", redirectType: "both" })
    const preferredVideo = "https://invidious-default.example/base"
    options.invidious = ["https://invidious.example", preferredVideo]
    options.priorityInstances.invidious = preferredVideo
    const thumbnail = rules.imageRules(bundledConfig, options).find(({ condition }) => {
      const filter = condition.regexFilter
      return filter && new RegExp(filter).test("https://i.ytimg.com/vi/example/0.jpg?si=tracking")
    })
    expect(thumbnail?.action.redirect?.transform?.host).toBe("invidious.example")
  })

  test("clears the default when the saved instance is removed", async () => {
    const { editSettingList, readSettings } = await import("../src/assets/javascripts/settings.ts")
    const instance = "https://redlib-default.example"
    await changeOptions(options => {
      options.redlib = [instance]
      options.priorityInstances = { redlib: instance }
    })
    await editSettingList("redlib", () => [])
    expect((await readSettings())?.priorityInstances?.redlib).toBeNull()
    await editSettingList("redlib", current => [...current, instance])
    const restored = await readSettings()
    expect(restored?.redlib).toEqual([instance])
    if (!restored) throw new Error("Settings have not loaded")
    expect(priorityInstance(restored, "redlib")).toBeUndefined()
  })

  test("removing the old default keeps a concurrently saved default for another instance", async () => {
    const { editSettingList, readSettings, writeSetting } = await import("../src/assets/javascripts/settings.ts")
    const old = "https://old-default.example"
    const next = "https://new-default.example"
    await changeOptions(options => {
      options.redlib = [old, next]
      options.priorityInstances = { redlib: old }
    })
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const removal = editSettingList(
      "redlib",
      current => current.filter(instance => instance !== old),
      undefined,
      async () => {
        started.resolve()
        await resume.promise
      }
    )
    try {
      await started.promise
      await writeSetting("priorityInstances", next, "redlib")
    } finally {
      resume.resolve()
      await removal
    }
    const saved = await readSettings()
    expect(saved?.redlib).toEqual([next])
    expect(saved?.priorityInstances?.redlib).toBe(next)
  })

  test("two overlapping re-adds of the same instance share its new membership", async () => {
    const { editSettingList, readSettings, writeSetting } = await import("../src/assets/javascripts/settings.ts")
    const instance = "https://default.example"
    await changeOptions(options => {
      options.redlib = [instance]
      options.priorityInstances = { redlib: instance }
    })
    await editSettingList("redlib", () => [])
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const slow = editSettingList(
      "redlib",
      () => [instance],
      undefined,
      async () => {
        started.resolve()
        await resume.promise
      }
    )
    try {
      await started.promise
      await editSettingList("redlib", () => [instance])
      expect((await readSettings())?.priorityInstances?.redlib).toBeNull()
      await writeSetting("priorityInstances", instance, "redlib")
    } finally {
      resume.resolve()
      await slow
    }
    expect((await readSettings())?.priorityInstances?.redlib).toBe(instance)
  })

  test("uses the saved scheme for exact URL exceptions", async () => {
    const options = structuredClone(savedOptions())
    const http = "http://www.youtube.com/watch?v=example"
    const https = "https://www.youtube.com/watch?v=example"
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
    expect(regex.test("https://example.net/?q=wrong|^")).toBe(false)
  })

  test("retries through the instance the message page verified even with another saved default", async () => {
    const probed = "https://probed.example"
    const other = "https://other.example"
    await changeOptions(options => {
      options.invidious = [other, probed]
      options.priorityInstances = { invidious: other }
    })
    const retry = (instance: string, frontend = "invidious") =>
      new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit(
          { message: "retryNavigation", url: source, picked: { frontend, instance } },
          { id, url: `${extension}/pages/messages/index.html` },
          resolve
        )
      )
    expect(await retry(probed)).toEqual({ url: `${probed}/watch?v=example` })
    expect(await retry("https://unsaved.example")).toEqual({})
    expect(await retry(probed, "piped")).toEqual({})
    expect(await route(source)).toEqual({ url: `${other}/watch?v=example` })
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

  test("leaves incomplete map coordinates and unresolved routes on the original site", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    const maps = serviceSettings(options, "maps")
    maps.enabled = true
    const redirect = (href: string) =>
      services.redirect(new URL(href), "main_frame", null, null, false, false, options, bundledConfig)
    maps.frontend = "geo"
    for (const url of ["https://maps.google.com/?ll=51.5", "https://maps.google.com/?q=99,200"]) {
      expect(await redirect(url)).toBeNull()
    }
    maps.frontend = "osm"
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
      expect(await redirect("https://www.google.com/maps/dir/?origin=London&destination=Westminster")).toBeUndefined()
      expect(lookups).toBe(1)
    } finally {
      globalThis.fetch = previousFetch
    }
  })

  test("consumes the resumed iframe allowance when the server redirects its request", async () => {
    const original = "https://www.youtube.com/embed/example?list=*"
    const sibling = "https://www.youtube-nocookie.com/embed/sibling"
    const redirected = "https://publisher.example/embed/fallback"
    const allowances = async () => (await session.get()).filter(rule => rule.priority === rules.priority.resume)
    const matches = (rule: Rule, url: string) =>
      rule.condition.regexFilter
        ? new RegExp(rule.condition.regexFilter).test(url)
        : rule.condition.urlFilter === `|${url}|`
    await changeOptions(options => {
      options.invidious = []
    })

    expect(await route(original, { frameId: 7 })).toEqual({ url: original })
    expect(await route(sibling, { frameId: 8 })).toEqual({ url: sibling })
    expect((await allowances()).some(rule => matches(rule, original))).toBe(true)
    expect((await allowances()).some(rule => matches(rule, sibling))).toBe(true)

    extensionEvents.beforeRedirect.emit({ tabId, frameId: 7, parentFrameId: 0, url: original, redirectUrl: redirected })
    extensionEvents.committed.emit({ tabId, frameId: 7, url: redirected })
    await until(async () => !(await allowances()).some(rule => matches(rule, original)))
    expect((await allowances()).some(rule => matches(rule, sibling))).toBe(true)

    extensionEvents.committed.emit({ tabId, frameId: 8, url: sibling })
    await until(async () => !(await allowances()).length)
  })

  test("resumes a link back to the original once and keeps redirects enabled for the tab", async () => {
    const previous = savedOptions().invidious
    try {
      await changeOptions(options => {
        options.invidious = ["https://invidious.example"]
      })
      const { url } = await route(source, { initiator: "https://invidious.example" })
      expect(url).toBe(source)
      expect((await session.get()).some(rule => rule.priority === rules.priority.bypass)).toBe(false)
      extensionEvents.committed.emit({ tabId, frameId: 0, url: source })
      await until(async () => !(await session.get()).some(rule => rule.priority === rules.priority.resume))
      expect(await route(source)).toEqual({ url: "https://invidious.example/watch?v=example" })
    } finally {
      await changeOptions(options => {
        options.invidious = previous
      })
    }
  })

  test("keeps latitude first for the same map centre in both frontends", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    const maps = serviceSettings(options, "maps")
    maps.enabled = true
    for (const suffix of ["?center=51.5072,-0.1276&zoom=12", "/@51.5072,-0.1276,12z"]) {
      const source = new URL("https://www.google.com/maps" + suffix)
      maps.frontend = "osm"
      const osm = await services.redirect(source, "main_frame", null, null, false, false, options, bundledConfig)
      expect(new URL(osm ?? "").hash).toBe("#map=12/51.5072/-0.1276")
      maps.frontend = "geo"
      expect(await services.redirect(source, "main_frame", null, null, false, false, options, bundledConfig)).toBe(
        "geo:51.5072,-0.1276?z=12"
      )
    }
  })

  test("resolves Geo consent continuations through parsed Maps URLs and valid coordinates", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    const maps = serviceSettings(options, "maps")
    maps.enabled = true
    maps.frontend = "geo"
    const resolve = (continuation: string) => {
      const url = new URL("https://consent.google.com/m")
      url.searchParams.set("continue", continuation)
      return services.redirect(url, "main_frame", null, null, false, false, options, bundledConfig)
    }
    expect(await resolve("https://maps.google.com/?q=51.5072%2C-0.1276%20%28London%29")).toBe(
      "geo:51.5072,-0.1276?z=15"
    )
    expect(await resolve("https://maps.google.com/?ll=99,0")).toBeNull()
    expect(await resolve("https://maps.google.com.example/?q=51.5072,-0.1276")).toBeNull()
    expect(await resolve("https://maps.google.com%/")).toBeNull()
  })

  test("redirects Apple Maps frames, pins, searches and supported directions", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    const maps = serviceSettings(options, "maps")
    maps.enabled = true
    const redirect = (path: string) =>
      services.redirect(
        new URL(`https://maps.apple.com${path}`),
        "main_frame",
        null,
        null,
        false,
        false,
        options,
        bundledConfig
      )

    expect(new URL((await redirect("/frame?center=51.5,-0.12")) ?? "").hash).toBe("#map=17/51.5/-0.12")
    expect(new URL((await redirect("/search?query=Science+Museum")) ?? "").searchParams.get("query")).toBe(
      "Science Museum"
    )
    const directions = new URL(
      (await redirect("/directions?source=51.5,-0.12&destination=51.51,-0.13&mode=walking")) ?? ""
    )
    expect(directions.searchParams.get("route")).toBe("51.5,-0.12;51.51,-0.13")
    expect(directions.searchParams.get("engine")).toBe("fossgis_osrm_foot")
    expect(await redirect("/place?place-id=unknown")).toBeUndefined()
    expect(await redirect("/directions?destination=51.51,-0.13&waypoint=51.5,-0.12")).toBeUndefined()

    maps.frontend = "geo"
    expect(await redirect("/place?coordinate=51.5,-0.12&name=Pin")).toBe("geo:51.5,-0.12?z=17")
    expect(await redirect("/?ll=51.5,-0.12&z=13")).toBe("geo:51.5,-0.12?z=13")
  })

  test("uses OpenStreetMap's embed endpoint for Apple Maps frames", async () => {
    await changeOptions(options => {
      Object.assign(serviceSettings(options, "maps"), { enabled: true, redirectType: "both", frontend: "osm" })
    })
    await ruleStatus()
    const previousFetch = globalThis.fetch
    const requests: string[] = []
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        requests.push(new URL(input instanceof Request ? input.url : input).searchParams.get("q") ?? "")
        return Response.json([{ lat: "51.5", lon: "-0.12", boundingbox: ["51.49", "51.51", "-0.13", "-0.11"] }])
      },
      { preconnect: previousFetch.preconnect }
    )
    const openFrame = async (query: string) =>
      new URL((await route(`https://maps.apple.com/frame?${query}`, { frameId: 8 })).url ?? "")
    try {
      const centre = await openFrame("center=51.5,-0.12&z=13&q=London")
      expect(centre.origin).toBe("https://www.openstreetmap.org")
      expect(centre.pathname).toBe("/export/embed.html")
      expect(centre.searchParams.get("layer")).toBe("mapnik")
      expect(centre.searchParams.has("marker")).toBe(false)
      const bounds = (centre.searchParams.get("bbox") ?? "").split(",").map(Number)
      expect(bounds[0]).toBeLessThan(-0.12)
      expect(bounds[1]).toBeLessThan(51.5)
      expect(bounds[2]).toBeGreaterThan(-0.12)
      expect(bounds[3]).toBeGreaterThan(51.5)
      const pin = await openFrame("coordinate=51.5,-0.12&name=Pin")
      expect(pin.searchParams.get("marker")).toBe("51.5,-0.12")
      expect(requests).toEqual([])
      const address = await openFrame("address=Science+Museum")
      expect(address.searchParams.get("marker")).toBe("51.5,-0.12")
      expect(address.searchParams.get("bbox")).toBe("-0.13,51.49,-0.11,51.51")
      expect(requests).toEqual(["Science Museum"])
    } finally {
      globalThis.fetch = previousFetch
    }
  })

  test("opens map coordinates in Cartes.app and Wikimapia and passes through searches", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    const maps = serviceSettings(options, "maps")
    maps.enabled = true
    const redirect = (href: string) =>
      services.redirect(new URL(href), "main_frame", null, null, false, false, options, bundledConfig)

    maps.frontend = "cartes"
    expect(await redirect("https://www.google.com/maps/@48.85,2.35,12z")).toBe("https://cartes.app/#12/48.85/2.35")
    maps.frontend = "wikimapia"
    expect(await redirect("https://maps.apple.com/?ll=48.85,2.35&z=12")).toBe(
      "https://wikimapia.org/#lat=48.85&lon=2.35&z=12&m=w"
    )
    expect(await redirect("https://maps.apple.com/search?query=Eiffel+Tower&center=48.85,2.35")).toBeUndefined()
  })

  test("maps LibreTranslate parameter names and preserves the text value", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    const translate = serviceSettings(options, "translate")
    translate.enabled = true
    translate.frontend = "libreTranslate"
    const source = new URL("https://translate.google.com/?text=sl%20tl%20text&sl=en&tl=sv")
    const result = await services.redirect(source, "main_frame", null, null, false, false, options, bundledConfig)
    expect(Object.fromEntries(new URL(result ?? "").searchParams)).toEqual({
      q: "sl tl text",
      source: "en",
      target: "sv",
    })
  })

  test("the message page can enable and retry a redirect through the background", async () => {
    const { readSettings, writeSetting } = await import("../src/assets/javascripts/settings.ts")
    const initial = await readSettings()
    if (!initial) throw new Error("No settings")
    const request: NavigationMessage = {
      message: "retryNavigation",
      url: "https://www.google.com/maps?center=51.5072,-0.1276&zoom=12",
      enable: true,
    }
    try {
      await writeSetting("maps", false, "enabled")
      const reply = await new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit(request, { id, url: `${extension}/pages/messages/index.html` }, resolve)
      )
      expect(new URL(reply.url ?? "").hash).toBe("#map=12/51.5072/-0.1276")
      const updated = await readSettings()
      expect(updated && serviceSettings(updated, "maps").enabled).toBe(true)
    } finally {
      await writeSetting("maps", serviceSettings(initial, "maps").enabled, "enabled")
      await ruleStatus()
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
    const { editSettingList, readSettings, replaceSettings } = await import("../src/assets/javascripts/settings.ts")
    const initial = await readSettings()
    if (!initial) throw new Error("No settings")
    const first = "https://frontend.example/base"
    const second = "https://alternative.example/mirror"
    try {
      await replaceSettings({ ...initial, redlib: [first, second] })
      expect(await services.computeServiceFrontend(source)).toEqual({ service: "reddit", frontend: "redlib" })
      expect(await services.computeServiceFrontend(sibling)).toBeUndefined()
      expect(await services.reverse(source)).toBe("https://reddit.com/r/privacy?sort=new")
      expect(await services.reverse(sibling)).toBeUndefined()
      const plan = { frontend: "redlib", current: first, candidates: [second], suffix: "/r/privacy?sort=new#top" }
      expect(await services.switchInstance(source)).toEqual(plan)
      expect(await services.switchInstance(sibling, { service: "reddit" })).toBeUndefined()
      expect(
        await services.switchInstance(new URL("https://other.example/?q=private"), { service: "reddit" })
      ).toBeUndefined()
      await editSettingList("redlib", instances => instances.filter(instance => instance !== first))
      expect(await services.switchInstance(source, { service: "reddit", previousInstance: first })).toEqual(plan)
      expect(await services.switchInstance(source)).toEqual(plan)
      expect(await services.switchInstance(sibling)).toBeUndefined()
      await services.processUpdate()
      expect(await services.switchInstance(source)).toEqual(plan)
    } finally {
      await replaceSettings(initial)
      await ruleStatus()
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

  test("switches to the probed instance and removes the old instance only after navigation succeeds", async () => {
    const { readSettings } = await import("../src/assets/javascripts/settings.ts")
    const current = "https://current.example/base"
    const preferred = "https://probed.example/mirror"
    const untested = "https://untested.example"
    const suffix = "/r/privacy/?sort=new"
    const originalGet = mockChrome.tabs.get
    const originalUpdate = mockChrome.tabs.update
    const logError = console.error
    const send = (preferredInstance?: string) =>
      new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit(
          {
            message: "switchInstance",
            tabId,
            expectedUrl: current + suffix,
            service: "reddit",
            frontend: "redlib",
            preferredInstance,
            removeCurrent: true,
          },
          { id, url: `${extension}/pages/popup/index.html` },
          resolve
        )
      )
    try {
      await changeOptions(options => {
        options.redlib = [current, untested, preferred]
        options.priorityInstances = { redlib: current }
      })
      mockChrome.tabs.get = async id => ({ id, url: current + suffix, incognito: false })
      expect((await send("https://unconfigured.example")).ready).toBe(false)
      mockChrome.tabs.update = async () => {
        throw new Error("Navigation failed")
      }
      console.error = () => {}
      expect((await send()).ready).toBeUndefined()
      expect((await send(preferred)).ready).toBeUndefined()
      expect((await readSettings())?.redlib).toContain(current)
      expect((await readSettings())?.priorityInstances?.redlib).toBe(current)
      mockChrome.tabs.update = originalUpdate
      expect((await send(preferred)).ready).toBe(true)
      expect(navigations.at(-1)).toEqual({ id: tabId, url: preferred + suffix })
      expect((await readSettings())?.redlib).toEqual([untested, preferred])
      await replaceTestSettings({
        ...navigationProfile,
        redlib: [current, untested],
        priorityInstances: { redlib: current },
      })
      expect((await send()).ready).toBe(true)
      expect(navigations.at(-1)).toEqual({ id: tabId, url: untested + suffix })
      expect((await readSettings())?.redlib).toEqual([untested])
      expect((await readSettings())?.priorityInstances?.redlib).toBeNull()
    } finally {
      mockChrome.tabs.get = originalGet
      mockChrome.tabs.update = originalUpdate
      console.error = logError
      delete sessionStorage["instanceRotation/regular/redlib"]
    }
  })

  test("routes SoundCloud embeds and exact map pins without resolving arbitrary URLs", async () => {
    const config = await (await import("../src/assets/javascripts/utils.ts")).default.getConfig()
    const options = structuredClone(savedOptions())
    const redirect = (url: string, type: "main_frame" | "sub_frame" = "main_frame") =>
      services.redirect(new URL(url), type, null, null, false, true, options, config)
    const soundcloud = serviceSettings(options, "soundcloud")
    soundcloud.frontend = "soundcloak"
    soundcloud.redirectType = "both"
    options.soundcloak = ["https://soundcloak.example/base"]
    const widget = new URL("https://w.soundcloud.com/player/")
    widget.searchParams.set("url", "https://api.soundcloud.com/tracks/123?tracking=1")
    const result = await redirect(widget.href, "sub_frame")
    expect(result).toBe("https://soundcloak.example/base/w/player?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F123")
    expect(services.tabActions(new URL(result!), options, config).original).toBe(
      "https://w.soundcloud.com/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F123"
    )
    widget.searchParams.set("url", "https://api.soundcloud.com.example/tracks/123")
    expect(await redirect(widget.href, "sub_frame")).toBeUndefined()
    soundcloud.frontend = "tuboSoundcloud"
    expect(await redirect(widget.href, "sub_frame")).toBeUndefined()
    options.tuboSoundcloud = ["https://tubo.example/base"]
    expect(await redirect("https://soundcloud.com/")).toBe("https://tubo.example/base/kiosk?serviceId=1")

    serviceSettings(options, "maps").frontend = "osm"
    options.osm = ["https://osm.example"]
    expect(await redirect("https://www.google.com/maps/place/Park/@51.5,-0.13,14z/data=!3d51.501!4d-0.124")).toBe(
      "https://osm.example/?mlat=51.501&mlon=-0.124#map=14/51.501/-0.124"
    )
  })

  test("adds opt-in frontends and preserves unsupported or unresolved links", async () => {
    const config = await (await import("../src/assets/javascripts/utils.ts")).default.getConfig()
    const options = structuredClone(savedOptions())
    const redirect = (url: string) =>
      services.redirect(new URL(url), "main_frame", null, null, false, true, options, config)
    const reddit = serviceSettings(options, "reddit")
    reddit.frontend = "downdoot"
    reddit.enabled = true
    options.downdoot = ["https://downdoot.example"]
    expect(await redirect("https://old.reddit.com/r/privacy/")).toBe("https://downdoot.example/r/privacy/")
    expect(await redirect("https://old.reddit.com/r/privacy/commentstats")).toBeUndefined()
    expect(await redirect("https://redd.it/commentstats")).toBe("https://downdoot.example/comments/commentstats")
    const allow = rules
      .navigationRules(config, options)
      .find(rule => rule.action.type === "allow" && rule.condition.regexFilter?.includes("commentstats"))
    expect(allow?.condition.requestDomains).toContain("reddit.com")
    serviceSettings(options, "youtubeMusic").frontend = "vividMusic"
    options.vividMusic = ["https://vivid.example"]
    expect(await redirect("https://music.youtube.com/watch?v=abcdefghijk&si=tracker")).toBe(
      "https://vivid.example/#/watch?v=abcdefghijk"
    )
    serviceSettings(options, "bilibili").frontend = "mikuInvidiousApicalshark"
    options.mikuInvidiousApicalshark = ["https://miku.example"]
    expect(await redirect("https://www.bilibili.com/video/BV123")).toBe("https://miku.example/video/BV123")
    serviceSettings(options, "twitter").frontend = "teapot"
    options.teapot = ["https://teapot.example"]
    expect(await redirect("https://t.co/short")).toBeUndefined()
    expect(await redirect("https://x.com/example/status/123?s=20")).toBe("https://teapot.example/example/status/123")
    expect(await redirect("https://x.com/settings")).toBeUndefined()
    expect(await redirect("https://pbs.twimg.com/media/example.jpg")).toBeUndefined()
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
      const soprano = rules.imageRules(config, options).find(rule => {
        const filter = rule.condition.regexFilter
        return filter && new RegExp(filter).test(`https://${host}/m/test.gif`)
      })
      expect(soprano?.action.redirect?.regexSubstitution).toBe("https://soprano.example/proxy?url=\\0")
      expect(new RegExp(soprano!.condition.regexFilter!).test(url)).toBe(false)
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

  test("migrates retired frontend selections on reload and when importing a backup", async () => {
    const old = structuredClone(savedOptions())
    const reddit = serviceSettings(old, "reddit")
    reddit.frontend = "troddit"
    reddit.enabled = true
    serviceSettings(old, "ultimateGuitar").frontend = "ultimateTab"
    await replaceTestSettings(old)
    extensionEvents.installed.emit({ reason: "update", previousVersion: mockChrome.runtime.getManifest().version })
    await until(async () => serviceSettings(savedOptions(), "reddit").frontend === "ryomi")
    await ruleStatus()

    const input = "https://www.reddit.com/r/privacy/comments/test/example/?sort=new"
    const destination = "https://ryomi.app/r/privacy/comments/test/example/?sort=new"
    expect(await route(input)).toEqual({ url: destination })
    expect(await services.reverse(new URL(destination))).toBe(
      "https://reddit.com/r/privacy/comments/test/example/?sort=new"
    )
    expect(serviceSettings(savedOptions(), "ultimateGuitar").frontend).toBe("freetar")

    await services.processUpdate({ reddit, ultimateGuitar: serviceSettings(old, "ultimateGuitar") })
    expect(serviceSettings(savedOptions(), "reddit").frontend).toBe("ryomi")
    expect(serviceSettings(savedOptions(), "ultimateGuitar").frontend).toBe("freetar")
  })

  test("removes extra search parameters while preserving repeated queries", async () => {
    const plain = new URL("https://search.libredirect.invalid/?q=two%20words")
    const tracked = new URL("https://search.libredirect.invalid/?q=two%20words&tracking=1&q=second")
    const args = ["main_frame", null, null, false, true] as const
    expect(await services.redirectAsync(plain, ...args)).toBe("https://nyc1.sx.ggtyler.dev/?q=two%20words")
    expect(await services.redirectAsync(tracked, ...args)).toBe("https://nyc1.sx.ggtyler.dev/?q=two+words&q=second")
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    serviceSettings(options, "search").frontend = "librey"
    options.librey = ["https://search.example"]
    expect(await services.redirect(tracked, ...args, options, bundledConfig)).toBe(
      "https://search.example/search.php?q=two+words&q=second"
    )
  })

  test("keeps custom instance paths intact and deduplicates equivalent public URLs", async () => {
    const { default: utils, instanceInputUrl } = await import("../src/assets/javascripts/utils.ts")
    const url = instanceInputUrl("davilarek.github.io/TekstoLibre/")
    if (!url) throw new Error("Instance URL could not be parsed")
    expect(utils.protocolHost(url)).toBe("https://davilarek.github.io/TekstoLibre")
    expect(utils.protocolHost(new URL("https://reader@frontend.example/base/"))).toBe(
      "https://reader@frontend.example/base"
    )
    const previousFetch = globalThis.fetch
    const previousCaches = Object.getOwnPropertyDescriptor(globalThis, "caches")
    const entries = new Map<string, Response>()
    let fetches = 0
    let unavailable = false
    let newInstance = false
    Object.defineProperty(globalThis, "caches", {
      configurable: true,
      value: {
        async open() {
          return {
            async match(key: string) {
              return entries.get(key)?.clone()
            },
            async put(key: string, response: Response) {
              entries.set(key, response.clone())
            },
          }
        },
      },
    })
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        fetches++
        if (unavailable) return new Response(null, { status: 503 })
        if (String(input).endsWith("/blacklist.json")) {
          return Response.json({ anubis: ["https://davilarek.github.io/Other/"] })
        }
        return Response.json({
          tekstoLibre: {
            clearnet: [
              "https://davilarek.github.io/TekstoLibre/",
              "https://DAVILAREK.github.io:443/TekstoLibre",
              "https://davilarek.github.io/Other",
              "ftp://davilarek.github.io/TekstoLibre",
              "http://instance.ygg",
              "http://instance.loki",
              ...(newInstance ? ["https://new.example"] : []),
            ],
            ygg: ["http://instance.ygg/"],
          },
        })
      },
      { preconnect: previousFetch.preconnect }
    )
    try {
      const github = await utils.getInstanceDirectory("github")
      expect(github?.list).toEqual({
        tekstoLibre: {
          clearnet: ["https://davilarek.github.io/TekstoLibre", "https://davilarek.github.io/Other"],
          ygg: ["http://instance.ygg"],
        },
      })
      expect(github?.blacklist).toEqual({ anubis: ["https://davilarek.github.io/Other"] })
      expect(fetches).toBe(2)
      expect(await utils.getInstanceDirectory("github")).toEqual(github)
      expect(await utils.getInstanceDirectory("disable")).toBeUndefined()
      expect(fetches).toBe(2)
      unavailable = true
      expect(await utils.getInstanceDirectory("codeberg")).toBeUndefined()
      expect(await utils.getInstanceDirectory("github", { refresh: true })).toBeUndefined()
      expect(await utils.getInstanceDirectory("github")).toEqual(github)
      expect(fetches).toBe(6)
      unavailable = false
      newInstance = true
      const refreshed = await utils.getInstanceDirectory("github", { refresh: true })
      if (!refreshed) throw new Error("The directory could not be refreshed")
      expect(refreshed.list.tekstoLibre.clearnet).toContain("https://new.example")
      expect(await utils.getInstanceDirectory("github")).toEqual(refreshed)
      expect(fetches).toBe(8)
      const [cacheKey] = entries.keys()
      const stale = { ...refreshed, updatedAt: 1 }
      entries.set(cacheKey, Response.json(stale))
      unavailable = true
      expect(await utils.getInstanceDirectory("github")).toEqual(stale)
      expect(fetches).toBe(10)
      unavailable = false
      expect((await utils.getInstanceDirectory("github"))?.updatedAt).toBeGreaterThan(1)
      expect(fetches).toBe(12)
    } finally {
      globalThis.fetch = previousFetch
      if (previousCaches) Object.defineProperty(globalThis, "caches", previousCaches)
      else Reflect.deleteProperty(globalThis, "caches")
    }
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

  test("checks beyond five failures, skips the current and selected instances and preserves the candidate list", async () => {
    const utils = (await import("../src/assets/javascripts/utils.ts")).default
    const candidates = Object.freeze(Array.from({ length: 8 }, (_, index) => `https://instance${index}.example`))
    const tried = new Set<string>()
    const previousFetch = globalThis.fetch
    const previousRandom = Math.random
    const previousCaches = Object.getOwnPropertyDescriptor(globalThis, "caches")
    Math.random = () => 0
    Object.defineProperty(globalThis, "caches", {
      configurable: true,
      value: {
        async open() {
          return {
            match: async () => Response.json({ list: { nitter: { clearnet: candidates } }, updatedAt: Date.now() }),
          }
        },
      },
    })
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const host = new URL(input instanceof Request ? input.url : String(input)).origin
        tried.add(host)
        return new Response(null, { status: host === candidates[7] ? 200 : 404 })
      },
      { preconnect: previousFetch.preconnect }
    )
    try {
      expect(
        await utils.pickPublicInstance("github", "nitter", {
          current: new URL(`${candidates[0]}/watch`),
          excluded: [candidates[1]],
        })
      ).toEqual({ instance: candidates[7] })
      expect([...tried]).toEqual(candidates.slice(2))
      expect(await utils.pickPublicInstance("disable", "nitter")).toEqual({ error: "publicInstancesDisabled" })
      expect(await utils.pickPublicInstance("github", "unlisted")).toEqual({ error: "noPublicInstances" })
      expect(await utils.pickPublicInstance("github", "nitter", { excluded: candidates })).toEqual({
        error: "autoPickNoAlternatives",
      })
      expect(candidates[0]).toBe("https://instance0.example")
    } finally {
      globalThis.fetch = previousFetch
      Math.random = previousRandom
      if (previousCaches) Object.defineProperty(globalThis, "caches", previousCaches)
      else Reflect.deleteProperty(globalThis, "caches")
    }
  })

  test("selects only healthy instances and returns no instance when all probes fail", async () => {
    const utils = (await import("../src/assets/javascripts/utils.ts")).default
    const healthy = "https://healthy.example"
    const broken = "https://broken.example"
    const previousFetch = globalThis.fetch
    try {
      globalThis.fetch = Object.assign(
        async (input: string | URL | Request) => {
          const url = new URL(input instanceof Request ? input.url : input)
          return new Response(null, { status: url.origin === healthy ? 200 : 503 })
        },
        { preconnect: previousFetch.preconnect }
      )
      expect(await utils.autoPickInstance([broken, healthy])).toEqual({ instance: healthy })
      expect(await utils.autoPickInstance([broken, "https://also-broken.example"])).toEqual({ error: "autoPickFailed" })
    } finally {
      globalThis.fetch = previousFetch
    }
  })

  test("accepts canonical redirects and transient failures without contacting redirected origins", async () => {
    const utils = (await import("../src/assets/javascripts/utils.ts")).default
    const previousFetch = globalThis.fetch
    let requests: string[] = []
    const modes = new Set<RequestInit["redirect"]>()
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input)
        requests.push(url.href)
        modes.add(init?.redirect)
        if (url.search) return new Response(null, { status: 403 })
        switch (url.hostname) {
          case "anubis.example":
            return new Response(null, { headers: { "X-Anubis-Action": "CHALLENGE" } })
          case "anubis-html.example":
            return new Response('<script id="anubis_challenge" type="application/json">{}</script>', {
              headers: { "content-type": "text/html; charset=utf-8" },
            })
          case "cloudflare.example":
            return new Response(null, { status: 403, headers: { "cf-mitigated": "challenge" } })
          case "moved.example":
            return new Response(null, { status: 302, headers: { location: "https://other.example/" } })
          case "readable.example":
            return url.pathname === "/"
              ? new Response(null, { status: 302, headers: { location: "/home" } })
              : new Response()
          case "opaque.example":
            return url.pathname === "/base"
              ? Object.defineProperty(new Response(null, { status: 302 }), "type", { value: "opaqueredirect" })
              : new Response()
          case "transient.example":
            if (requests.length === 1) return new Response(null, { status: 503 })
            return new Response()
          default:
            throw new Error("Unexpected probe")
        }
      },
      { preconnect: previousFetch.preconnect }
    )
    try {
      expect(await utils.ping("https://anubis.example")).toEqual({ kind: "challenge", provider: "anubis" })
      expect(await utils.ping("https://anubis-html.example")).toEqual({ kind: "challenge", provider: "anubis" })
      expect(await utils.ping("https://cloudflare.example")).toEqual({ kind: "challenge", provider: "cloudflare" })
      requests = []
      expect(await utils.ping("https://moved.example")).toEqual({ kind: "redirect" })
      expect(requests).toEqual(["https://moved.example/"])
      requests = []
      expect((await utils.ping("https://readable.example")).kind).toBe("ok")
      expect(requests).toEqual(["https://readable.example/", "https://readable.example/home"])
      requests = []
      expect((await utils.ping("https://opaque.example/base")).kind).toBe("ok")
      expect(requests).toEqual(["https://opaque.example/base", "https://opaque.example/base/"])
      requests = []
      expect((await utils.ping("https://transient.example")).kind).toBe("ok")
      expect(requests).toHaveLength(2)
      expect([...modes]).toEqual(["manual"])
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

  test("a settings write that overlaps reset cannot restore an old override", async () => {
    const { readSettingsSnapshot, replaceSettings, writeSetting, applySettingsSnapshot } = await import(
      "../src/assets/javascripts/settings.ts"
    )
    const initial = await readSettingsSnapshot()
    if (!initial) throw new Error("No settings")
    const baseline = {
      ...initial.settings,
      twitter: { ...serviceSettings(initial.settings, "twitter"), enabled: false },
    }
    await replaceSettings(baseline)
    const storage = mockChrome.storage.local
    const set = storage.set
    const reachedWrite = Promise.withResolvers<void>()
    const completeWrite = Promise.withResolvers<void>()
    storage.set = async values => {
      if (Object.entries(values).some(([key, value]) => key.endsWith("/twitter/enabled") && value === true)) {
        reachedWrite.resolve()
        await completeWrite.promise
      }
      await set(values)
    }
    const delayed = writeSetting("twitter", true, "enabled")
    try {
      await reachedWrite.promise
      await replaceSettings(baseline)
      await writeSetting("twitter", false, "enabled")
      completeWrite.resolve()
      await delayed
      const current = await readSettingsSnapshot()
      if (!current) throw new Error("No settings after reset")
      expect(serviceSettings(current.settings, "twitter").enabled).toBe(false)

      // Some browser storage implementations omit an unchanged baseline from
      // the change event even when the generation has changed.
      const previouslyEnabled = {
        ...current,
        settings: { ...baseline, twitter: { ...serviceSettings(baseline, "twitter"), enabled: true } },
      }
      const reset = applySettingsSnapshot(previouslyEnabled, { settingsGeneration: { newValue: "replacement" } })
      expect(serviceSettings(reset.settings, "twitter").enabled).toBe(false)
    } finally {
      completeWrite.resolve()
      await delayed
      storage.set = set
      await replaceSettings(initial.settings)
      await ruleStatus()
    }
  })

  test("publishes the settings revision only after installing its rules", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const { ruleRevision } = await import("../src/assets/javascripts/targets.ts")
    const { readSettings, writeSetting } = await import("../src/assets/javascripts/settings.ts")
    const previous = await optionsRequest({ message: "getRuleStatus" })
    const dnr = mockChrome.declarativeNetRequest
    const update = dnr.updateDynamicRules
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    dnr.updateDynamicRules = async change => {
      started.resolve()
      await finish.promise
      await update(change)
    }
    try {
      await writeSetting("reddit", true, "enabled")
      await started.promise
      const settings = await readSettings()
      if (!settings) throw new Error("No settings")
      const expected = ruleRevision(bundledConfig, settings)
      expect(expected).not.toBe(previous.revision)
      expect(local[ruleStatusKey]).toMatchObject({ revision: previous.revision })
      finish.resolve()
      const installed = await optionsRequest({ message: "getRuleStatus" })
      expect(installed.revision).toBe(expected)
      expect(installed.status?.reddit).toBe("active")
    } finally {
      finish.resolve()
      dnr.updateDynamicRules = update
      await writeSetting("reddit", false, "enabled")
      await ruleStatus()
    }
  })

  test("merges overlapping instance additions and restores the merged list from storage", async () => {
    const { editSettingList, readSettings, replaceSettings } = await import("../src/assets/javascripts/settings.ts")
    const initial = await readSettings()
    if (!initial) throw new Error("No saved settings")
    try {
      await replaceSettings({ ...initial, patchy: ["https://patchy.moe"] })
      const started = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const first = editSettingList(
        "patchy",
        current => [...current, "https://first.example"],
        undefined,
        async () => {
          started.resolve()
          await resume.promise
        }
      )
      await started.promise
      try {
        await editSettingList("patchy", current => [...current, "https://second.example"])
      } finally {
        resume.resolve()
        await first
      }
      await editSettingList("patchy", current => current.filter(value => value !== "https://patchy.moe"))
      expect(new Set((await readSettings())?.patchy as string[])).toEqual(
        new Set(["https://first.example", "https://second.example"])
      )
      await editSettingList("exceptions", current => [...current, "https://example.com/private"], "url")
      expect((await readSettings())?.exceptions.url).toContain("https://example.com/private")
    } finally {
      await replaceSettings(initial)
      await ruleStatus()
    }
  })

  test("validates imported settings before committing them", async () => {
    const { readSettings, replaceSettings } = await import("../src/assets/javascripts/settings.ts")
    const initial = await readSettings()
    if (!initial) throw new Error("No saved settings")
    for (const imported of [
      { youtube: { frontend: "invidious", enabled: "false" } },
      { youtube: { redirectType: "invalid" } },
      { youtube: { frontend: "unknown" } },
      { youtubeMusic: { embedFrontend: "freetubeMusic" } },
      { priorityInstances: [] },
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
        tekstoLibre: ["https://davilarek.github.io/TekstoLibr", "https://music.example/TekstoLibr"],
        priorityInstances: {
          invidious: "https://video.example/base/",
          nitter: "https://unsaved.example",
          unknownFrontend: "https://unsaved.example",
        },
      })
      expect(await readSettings()).toMatchObject({
        theme: "dark",
        youtube: { enabled: false, frontend: "invidious" },
        invidious: ["https://video.example/base"],
        tekstoLibre: ["https://davilarek.github.io/TekstoLibre", "https://music.example/TekstoLibr"],
        priorityInstances: { invidious: "https://video.example/base" },
      })
      expect((await readSettings())?.priorityInstances).toEqual({ invidious: "https://video.example/base" })
    } finally {
      await replaceSettings(initial)
    }
  })

  test("keeps YouTube Music embed settings on import and opens the desktop app only for full pages", async () => {
    const { readSettings, replaceSettings } = await import("../src/assets/javascripts/settings.ts")
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const initial = await readSettings()
    if (!initial) throw new Error("No settings")
    const embed = "https://music-frontend.example"
    const url = new URL("https://music.youtube.com/watch?v=example")
    try {
      await services.processUpdate({
        youtubeMusic: {
          enabled: true,
          frontend: "freetubeMusic",
          redirectType: "both",
          embedFrontend: "invidiousMusic",
        },
        invidiousMusic: [embed],
      })
      const options = await readSettings()
      if (!options) throw new Error("Import did not save settings")
      const music = serviceSettings(options, "youtubeMusic")
      expect(music.redirectType).toBe("both")
      expect(music.embedFrontend).toBe("invidiousMusic")
      expect(await services.redirect(url, "main_frame", null, null, false, false, options, bundledConfig)).toBe(
        "freetube://" + url.href
      )
      for (const embedFrontend of ["invidiousMusic", undefined]) {
        music.embedFrontend = embedFrontend
        expect(await services.redirect(url, "sub_frame", null, null, false, false, options, bundledConfig)).toBe(
          embed + "/watch?v=example"
        )
      }
      music.redirectType = "main_frame"
      expect(
        await services.redirect(url, "sub_frame", null, null, false, false, options, bundledConfig)
      ).toBeUndefined()
    } finally {
      await replaceSettings(initial)
      await ruleStatus()
    }
  })

  test("redirects a selected URL once and keeps disabled and private-only services scoped", async () => {
    await changeOptions(options => {
      serviceSettings(options, "youtube").enabled = false
      const reddit = serviceSettings(options, "reddit")
      reddit.enabled = true
      reddit.redirectOnlyInIncognito = true
      options.redlib = ["https://redlib.example"]
    })
    const popup = { id, url: `${extension}/pages/popup/index.html` }
    const result = await new Promise<NavigationReply>(resolve =>
      extensionEvents.message.emit({ message: "redirect", tabId, expectedUrl: source }, popup, resolve)
    )
    expect(result.ready).toBe(true)
    expect(navigations.at(-1)).toMatchObject({ id: tabId, url: "https://invidious.example/watch?v=example" })
    expect(await route(source)).toEqual({ url: source })
    const reddit = "https://www.reddit.com/r/privacy/"
    expect(await route(reddit)).toEqual({ url: reddit })
    expect(await route(reddit, { incognito: true, requestTabId: 43 })).toEqual({
      url: "https://redlib.example/r/privacy/",
    })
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

  test("uses URL host boundaries and encodes Materialious path parameters", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const { domainMatches } = await import("../src/assets/javascripts/targets.ts")
    const options = await services.getDefaults()
    serviceSettings(options, "youtube").frontend = "materialious"
    options.materialious = ["https://video.example"]
    expect(domainMatches("youtube.com", "youtube.com")).toBe(true)
    expect(domainMatches("www.youtube.com", "youtube.com")).toBe(true)
    expect(domainMatches("notyoutube.com", "youtube.com")).toBe(false)
    expect(domainMatches("youtube.com.example", "youtube.com")).toBe(false)
    const redirect = (url: string) =>
      services.redirect(new URL(url), "main_frame", null, null, false, false, options, bundledConfig)
    expect(await redirect("https://www.youtube.com/live/example")).toBe("https://video.example/watch/example")
    expect(await redirect("https://www.youtu.be/example")).toBe("https://video.example/watch/example")
    expect(await redirect("https://www.youtube.com/results?search_query=music%2Fnews%3F")).toBe(
      "https://video.example/search/music%2Fnews%3F"
    )
  })

  test("allows an iframe destination with a host distinct from the no-instance origin", async () => {
    const { readSettings, replaceSettings } = await import("../src/assets/javascripts/settings.ts")
    const initial = await readSettings()
    if (!initial) throw new Error("No settings")
    const instance = "https://no-instance.libredirect.invalid.example"
    const options = {
      ...initial,
      youtube: { ...serviceSettings(initial, "youtube"), enabled: true, frontend: "invidious", redirectType: "both" },
      invidious: [instance],
    }
    try {
      await replaceSettings(options)
      const result = await route("https://www.youtube.com/embed/example", { frameId: 1 })
      expect(new URL(result.url ?? "").origin).toBe(instance)
    } finally {
      await replaceSettings(initial)
      await ruleStatus()
    }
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

  test("routes public 𝕏 profiles and posts to TwitterViewer.net", async () => {
    const config = await (await import("../src/assets/javascripts/utils.ts")).default.getConfig()
    const options = structuredClone(savedOptions())
    const service = serviceSettings(options, "twitter")
    service.enabled = true
    service.frontend = "twitterViewer"
    const drafts = rules.navigationRules(config, options)
    const direct = drafts.find(rule => rule.action.redirect?.transform?.host === "twitterviewer.net")
    expect(direct?.condition).toMatchObject({
      resourceTypes: ["main_frame"],
      excludedInitiatorDomains: ["twitterviewer.net"],
    })
    expect(direct?.action.redirect?.transform?.queryTransform?.removeParams).toEqual(["ref_src", "ref_url", "s", "t"])
    expect(
      rules
        .navigationRules(config, { ...options, exceptions: { url: ["https://x.com/NASA"], regex: [] } })
        .some(rule => rule.action.redirect?.transform?.host === "twitterviewer.net")
    ).toBe(false)
    expect(
      rules
        .navigationRules(config, { ...options, redirectOnlyInIncognito: true }, { privateOnly: true })
        .some(rule => rule.action.redirect?.transform?.host === "twitterviewer.net")
    ).toBe(false)

    for (const [source, path] of [
      ["https://mobile.twitter.com/NASA", "/NASA"],
      ["https://x.com/NASA/status/123?s=20&t=tracker&lang=sv#details", "/NASA/status/123?lang=sv#details"],
    ]) {
      const url = new URL(source)
      const destination = `https://twitterviewer.net${path}`
      expect(await services.redirect(url, "main_frame", null, null, false, false, options, config)).toBe(destination)
      expect(await services.redirect(url, "sub_frame", null, null, false, false, options, config)).toBeUndefined()
      expect(
        await services.redirect(url, "main_frame", new URL(destination), null, false, false, options, config)
      ).toBeNull()
      expect(
        drafts.some(
          rule => rule.action.redirect?.extensionPath && new RegExp(rule.condition.regexFilter ?? "^$").test(url.href)
        )
      ).toBe(true)
      const actions = services.tabActions(new URL(destination), options, config)
      expect(actions.original).toBe(`https://x.com${path}`)
      expect(actions.canSwitch).toBe(false)
    }

    for (const source of [
      "https://x.com/",
      "https://x.com/home",
      "https://x.com/search?q=NASA",
      "https://x.com/i/flow/login",
      "https://t.co/example",
      "https://pbs.twimg.com/media/example.jpg",
      "https://platform.x.com/embed/Tweet.html",
    ]) {
      const url = new URL(source)
      expect(await services.redirect(url, "main_frame", null, null, false, false, options, config)).toBeUndefined()
      const matching = drafts.filter(rule => new RegExp(rule.condition.regexFilter ?? "^$").test(url.href))
      if (url.pathname === "/home" || url.pathname === "/search") {
        expect(matching.some(rule => rule.action.type === rules.RuleActionType.ALLOW)).toBe(true)
      } else {
        expect(matching).toEqual([])
      }
    }
    expect(
      services.tabActions(new URL("https://twitterviewer.net/twitter-profile-viewer"), options, config).original
    ).toBeUndefined()
  })

  test("falls back to the router when a direct redirect exclusion is rejected", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    const twitter = serviceSettings(options, "twitter")
    twitter.enabled = true
    twitter.frontend = "twitterViewer"
    const rulesToCheck = rules.navigationRules(bundledConfig, options)
    const direct = rulesToCheck.find(rule => rule.action.redirect?.transform?.host === "twitterviewer.net")
    const home = new URL("https://x.com/home")
    const exclusion = rulesToCheck.find(
      rule =>
        rule.action.type === rules.RuleActionType.ALLOW &&
        new RegExp(rule.condition.regexFilter ?? "^$").test(home.href)
    )
    if (!direct || !exclusion) throw new Error("Expected a direct rule and its URL exclusion")
    const warn = console.warn
    try {
      console.warn = () => {}
      rejectRegex = regex => regex === exclusion.condition.regexFilter
      const supported = await rules.supportedRules(rulesToCheck)
      expect(supported).not.toContain(direct)
      const post = "https://x.com/example/status/123"
      expect(
        supported.some(
          rule => rule.action.redirect?.extensionPath && new RegExp(rule.condition.regexFilter ?? "^$").test(post)
        )
      ).toBe(true)
      expect(
        await services.redirect(home, "main_frame", null, null, false, false, options, bundledConfig)
      ).toBeUndefined()
    } finally {
      rejectRegex = undefined
      console.warn = warn
    }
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
    expect(local[ruleStatusKey]).toMatchObject({ status: installed })

    try {
      const worker = await startIsolatedWorker(true)
      const previousWrites = { ...writes }
      expect((await worker.getStatus()).status).toEqual(installed)
      expect(writes).toEqual(previousWrites)
    } finally {
      await writeSetting("reddit", false, "enabled")
      await writeSetting("reddit", false, "redirectOnlyInIncognito")
      await ruleStatus()
    }
  })

  test("reports partial rules in Incognito after private media installation fails and clears it on retry", async () => {
    await changeOptions(options => {
      Object.assign(serviceSettings(options, "reddit"), {
        enabled: true,
        redirectOnlyInIncognito: true,
        frontend: "redlib",
        redirectType: "both",
      })
      options.redlib = ["https://redlib.example"]
    })
    expect((await ruleStatus())?.reddit).toBe("incognito")
    const tabId = 42
    const update = mockChrome.declarativeNetRequest.updateSessionRules
    let fail = true
    const worker = await startIsolatedWorker(true, {
      ...mockChrome.declarativeNetRequest,
      updateSessionRules: async change => {
        if (fail) throw new Error("Simulated private image rules rejection")
        await update(change)
      },
    })
    const log = console.error
    try {
      console.error = () => {}
      worker.created.emit({ id: tabId, incognito: true })
      expect((await worker.getStatus()).status?.reddit).toBe("partial")
      expect((await ruleStatus())?.reddit).toBe("partial")
      fail = false
      worker.created.emit({ id: tabId, incognito: true })
      expect((await worker.getStatus()).status?.reddit).toBe("incognito")
    } finally {
      console.error = log
      const privateRules = (await session.get()).filter(rule => rule.condition.tabIds?.includes(tabId))
      await session.update({ removeRuleIds: privateRules.map(rule => rule.id) })
    }
  })
})

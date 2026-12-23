import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from "bun:test"
import config from "../src/config.json"
import { replaceSettings as replaceTestSettings } from "../src/assets/javascripts/settings.ts"
import { priorityInstance, ruleStatusKey, serviceSettings } from "../src/assets/javascripts/types.ts"
import type {
  NavigationMessage,
  NavigationResponse,
  RedirectAvailability,
  RuleStatuses,
  Settings,
} from "../src/assets/javascripts/types.ts"

type Rule = chrome.declarativeNetRequest.Rule
type NavigationReply = NavigationResponse &
  Partial<RedirectAvailability> & {
    status?: RuleStatuses
    revision?: string
    navigationOnly?: string[]
    navigationOnlyUrls?: string[]
    unavailableUrls?: string[]
    valid?: boolean
    error?: string
    previousInstance?: string
  }
type MockSender = {
  id: string
  url: string
  frameId?: number
  documentId?: string
  tab?: { id: number; incognito: boolean }
}
type FrameNavigation = { tabId: number; frameId: number; url: string; documentId?: string }
type RequestRedirect = FrameNavigation & { redirectUrl: string; parentFrameId: number; initiator?: string }

const id = "abcdefghijklmnopabcdefghijklmnop"
const extension = `chrome-extension://${id}`
const routerUrl = `${extension}/pages/background/redirect.html`
const tabId = 1

function event<Args extends unknown[] = []>() {
  let handler: ((...args: Args) => unknown) | undefined
  return {
    addListener(listener: (...args: Args) => unknown) {
      handler = listener
    },
    removeListener(listener: (...args: Args) => unknown) {
      if (handler === listener) handler = undefined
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
  failed: event<[FrameNavigation]>(),
  message: event<[NavigationMessage, MockSender, (response: NavigationReply) => void]>(),
  menu: event<
    [{ menuItemId: string; linkUrl?: string; pageUrl?: string }, { id: number; url: string; incognito: boolean }]
  >(),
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
    getContexts: async (_filter: chrome.runtime.ContextFilter): Promise<Partial<chrome.runtime.ExtensionContext>[]> =>
      clipboard.open ? [{}] : [],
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
    onErrorOccurred: extensionEvents.failed,
    getFrame: async (_frame: {
      tabId: number
      frameId: number
    }): Promise<{ url: string; documentId?: string } | null> => ({ url: "https://parent.example/" }),
    getAllFrames: async (_tab: { tabId: number }): Promise<{ frameId: number; url: string }[] | null> => null,
  },
  contextMenus: {
    onClicked: extensionEvents.menu,
    removeAll: async () => {},
    create(_properties: chrome.contextMenus.CreateProperties, callback?: () => void) {
      callback?.()
    },
  },
  commands: { onCommand: extensionEvents.command },
  storage: {
    session: {
      get: async (keys: string | string[]) =>
        Object.fromEntries([keys].flat().map(key => [key, structuredClone(sessionStorage[key])])),
      set: async (values: Record<string, unknown>) => {
        Object.assign(sessionStorage, structuredClone(values))
      },
      remove: async (keys: string | string[]) => {
        for (const key of [keys].flat()) delete sessionStorage[key]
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
    parentFrameId = 0,
    initiator,
    incognito = false,
    receipt = true,
    messageFirst = false,
    requestTabId = tabId,
    routerFragment = "",
  }: {
    frameId?: number
    parentFrameId?: number
    initiator?: string
    incognito?: boolean
    receipt?: boolean
    messageFirst?: boolean
    requestTabId?: number
    routerFragment?: string
  } = {}
) {
  const observe = () =>
    extensionEvents.beforeRedirect.emit({
      url,
      redirectUrl: routerUrl,
      initiator,
      frameId,
      tabId: requestTabId,
      parentFrameId,
    })
  if (receipt && !messageFirst) observe()
  const response = new Promise<NavigationReply>(resolve =>
    extensionEvents.message.emit(
      { message: "resolveNavigation" },
      { url: routerUrl + routerFragment, id, frameId, tab: { id: requestTabId, incognito } },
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
  const removed = event<[number]>()
  const startup = event()
  const message = event<[NavigationMessage, MockSender, (response: NavigationReply) => void]>()
  const beforeRedirect = event<[RequestRedirect]>()
  const failed = event<[FrameNavigation]>()
  const previous = globalThis.chrome
  globalThis.chrome = {
    ...mockChrome,
    declarativeNetRequest,
    extension: { inIncognitoContext: incognito },
    runtime: { ...mockChrome.runtime, onInstalled: event(), onStartup: startup, onMessage: message },
    storage: { ...mockChrome.storage, onChanged: event() },
    tabs: { ...mockChrome.tabs, onCreated: created, onRemoved: removed },
    webRequest: { onBeforeRedirect: beforeRedirect },
    webNavigation: {
      ...mockChrome.webNavigation,
      onCreatedNavigationTarget: event(),
      onCommitted: event(),
      onErrorOccurred: failed,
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
  return { created, removed, startup, getStatus, beforeRedirect, failed, message }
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

  test("starts a cold worker without network requests when public directories are disabled", async () => {
    const previousFetch = globalThis.fetch
    const requests: string[] = []
    try {
      await changeOptions(options => {
        options.fetchInstances = "disable"
      })
      globalThis.fetch = Object.assign(
        async (input: string | URL | Request) => {
          requests.push(input instanceof Request ? input.url : String(input))
          throw new Error("Unexpected fetch during startup")
        },
        { preconnect: previousFetch.preconnect }
      )
      const worker = await startIsolatedWorker(false)
      worker.startup.emit()
      expect((await worker.getStatus()).status?.youtube).toBe("active")
      expect(requests).toEqual([])
    } finally {
      globalThis.fetch = previousFetch
    }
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

  test("opens the original page once from a live no-instance notice", async () => {
    await replaceTestSettings({ ...installedDefaults, fetchInstances: "disable" })
    await ruleStatus()
    const targetTab = 6420
    const notice = (await route(source, { requestTabId: targetTab })).url
    if (!notice) throw new Error("Expected no-instance notice")
    expect(notice).toContain("message=no_instance")
    const documentId = "current-no-instance-notice"
    const getFrame = mockChrome.webNavigation.getFrame
    const getContexts = mockChrome.runtime.getContexts
    let frame: { url: string; documentId: string } = { url: notice, documentId: "different-document" }
    mockChrome.webNavigation.getFrame = async details =>
      details.tabId === targetTab ? (frame.url === notice ? null : frame) : getFrame(details)
    mockChrome.runtime.getContexts = async filter =>
      filter.tabIds?.includes(targetTab) && filter.frameIds?.includes(0) && frame.url === notice
        ? [{ tabId: targetTab, frameId: 0, documentUrl: frame.url, documentId: frame.documentId }]
        : getContexts(filter)
    const openOriginal = () =>
      new Promise<NavigationReply>(resolve => {
        if (
          !extensionEvents.message.emit(
            { message: "openOriginalFromNotice" },
            { id, url: notice, documentId, frameId: 0, tab: { id: targetTab, incognito: false } },
            resolve
          )
        )
          resolve({})
      })
    const allowances = async () => (await session.get()).filter(rule => rule.condition.tabIds?.includes(targetTab))
    try {
      expect(await openOriginal()).toEqual({})
      expect(await allowances()).toEqual([])
      frame = { url: notice, documentId }
      expect(await openOriginal()).toEqual({ url: source })
      expect((await allowances()).map(rule => rule.condition.urlFilter)).toContain(`|${source.split("#")[0]}|`)
      frame = { url: source, documentId: "original-document" }
      extensionEvents.committed.emit({ tabId: targetTab, frameId: 0, ...frame })
      await until(async () => !(await allowances()).length)
    } finally {
      mockChrome.webNavigation.getFrame = getFrame
      mockChrome.runtime.getContexts = getContexts
      extensionEvents.removed.emit(targetTab)
    }
  })

  test("finishes a popup redirect after instance setup while automatic redirects are disabled", async () => {
    const { getSettingsGeneration, readSettings, writeSetting } = await import("../src/assets/javascripts/settings.ts")
    await replaceTestSettings({ ...installedDefaults, fetchInstances: "github" })
    await writeSetting("youtube", false, "enabled")
    await ruleStatus()
    const reply = await new Promise<NavigationReply>(resolve =>
      extensionEvents.message.emit(
        { message: "redirect", tabId, expectedUrl: source },
        { id, url: `${extension}/pages/popup/index.html` },
        resolve
      )
    )
    expect(reply.ready).toBe(true)
    const notice = navigations.at(-1)?.url
    if (!notice) throw new Error("Expected a no-instance notice")
    expect(new URL(notice).searchParams.get("message")).toBe("no_instance")
    const retry = (request: Extract<NavigationMessage, { message: "retryNavigation" }>) =>
      new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit(request, { id, url: notice, tab: { id: tabId, incognito: false } }, resolve)
      )
    expect(await retry({ message: "retryNavigation", url: source })).toEqual({})
    const instance = "https://probed.example"
    const destination = `${instance}/watch?v=example`
    const manualInstance = "https://saved-in-settings.example"
    expect(
      (await optionsRequest({ message: "editInstances", frontend: "invidious", add: [manualInstance], remove: [] }))
        .valid
    ).toBe(true)
    expect(await retry({ message: "retryNavigation", url: source })).toEqual({
      url: `${manualInstance}/watch?v=example`,
    })
    expect(
      (await optionsRequest({ message: "editInstances", frontend: "invidious", add: [], remove: [manualInstance] }))
        .valid
    ).toBe(true)
    const generation = await getSettingsGeneration()
    expect(
      await retry({
        message: "retryNavigation",
        url: source,
        picked: { frontend: "invidious", instance, context: { generation, source: "github" } },
      })
    ).toEqual({ url: destination })
    expect(await retry({ message: "retryNavigation", url: source })).toEqual({ url: destination })
    const saved = await readSettings()
    expect(saved?.invidious).toEqual([instance])
    if (!saved) throw new Error("Expected saved settings")
    expect(serviceSettings(saved, "youtube").enabled).toBe(false)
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

  test("reports scoped rule failures without marking healthy regular rules as failed", async () => {
    const update = mockChrome.declarativeNetRequest.updateSessionRules
    mockChrome.declarativeNetRequest.updateSessionRules = async () => {
      throw new Error("Simulated session rule failure")
    }
    try {
      await changeOptions(options => {
        Object.assign(serviceSettings(options, "reddit"), { enabled: true, redirectOnlyInIncognito: true })
        options.redlib = ["https://redlib.example"]
      })
      expect(await ruleStatus()).toMatchObject({ youtube: "active", reddit: "partial" })
      expect(await route(source)).toEqual({ url: "https://invidious.example/watch?v=example" })
      mockChrome.declarativeNetRequest.updateSessionRules = update
      extensionEvents.created.emit({ id: tabId, incognito: false })
      await until(async () =>
        (await session.get()).some(
          rule => rule.priority === rules.priority.regular && rule.condition.tabIds?.includes(tabId)
        )
      )
    } finally {
      mockChrome.declarativeNetRequest.updateSessionRules = update
      expect(await ruleStatus()).toMatchObject({ youtube: "active", reddit: "incognito" })
    }
  })

  test("retries a persisted installation failure when Settings wakes a new worker", async () => {
    const error = console.error
    try {
      console.error = () => {}
      failDynamicUpdate = true
      await changeOptions(options => {
        serviceSettings(options, "reddit").enabled = true
      })
      expect(await ruleStatus()).toMatchObject({ youtube: "error", reddit: "error" })
      expect(local[ruleStatusKey]).toMatchObject({ retryRequired: true })
      failDynamicUpdate = false

      const worker = await startIsolatedWorker(false)
      expect((await worker.getStatus()).status).toMatchObject({ youtube: "active", reddit: "active" })
      expect(local[ruleStatusKey]).not.toHaveProperty("retryRequired")
    } finally {
      failDynamicUpdate = false
      console.error = error
    }
  })

  test("reports a service setting as discarded when reset supersedes its write", async () => {
    const { readSettings, replaceSettings } = await import("../src/assets/javascripts/settings.ts")
    const set = mockChrome.storage.local.set
    const writing = Promise.withResolvers<void>()
    const proceed = Promise.withResolvers<void>()
    mockChrome.storage.local.set = async values => {
      if (Object.keys(values).some(key => key.endsWith("/reddit/enabled"))) {
        writing.resolve()
        await proceed.promise
      }
      await set(values)
    }
    const save = optionsRequest({ message: "saveRuleSetting", section: "reddit", field: "enabled", value: true })
    try {
      await writing.promise
      await replaceSettings(await services.getDefaults())
      proceed.resolve()
      expect((await save).valid).toBe(false)
      expect(serviceSettings((await readSettings())!, "reddit").enabled).toBe(false)
      expect(Object.keys(local).some(key => key.endsWith("/reddit/enabled"))).toBe(false)
    } finally {
      proceed.resolve()
      await save
      mockChrome.storage.local.set = set
    }
  })

  test.each([true, false])(
    "installs saved redirect changes after a temporary browser error (enabled: %s)",
    async enabled => {
      const instance = "https://single-redlib.example"
      await changeOptions(options => {
        Object.assign(serviceSettings(options, "reddit"), { enabled: !enabled, frontend: "redlib" })
        options.redlib = [instance]
      })
      await ruleStatus()
      const hasDirectRule = async () =>
        (await dynamic.get()).some(rule => rule.action.redirect?.transform?.host === "single-redlib.example")
      expect(await hasDirectRule()).toBe(!enabled)

      const dnr = mockChrome.declarativeNetRequest
      const update = dnr.updateDynamicRules
      let attempts = 0
      dnr.updateDynamicRules = async change => {
        if (++attempts === 1) throw new Error("Browser temporarily unavailable")
        await update(change)
      }
      try {
        const saved = await optionsRequest({
          message: "saveRuleSetting",
          section: "reddit",
          field: "enabled",
          value: enabled,
        })
        expect(saved.valid).toBe(true)
        await until(async () => (await hasDirectRule()) === enabled)
        expect(attempts).toBe(2)
      } finally {
        dnr.updateDynamicRules = update
        await ruleStatus()
      }
    }
  )

  test("reports current rules and retries publication after a status write fails", async () => {
    const previousStatus = await optionsRequest({ message: "getRuleStatus" })
    const set = mockChrome.storage.local.set
    const log = console.error
    let storageAvailable = false
    mockChrome.storage.local.set = async values => {
      if (!storageAvailable && Object.hasOwn(values, ruleStatusKey)) throw new Error("Status storage unavailable")
      await set(values)
    }
    try {
      console.error = () => {}
      expect(
        (await optionsRequest({ message: "saveRuleSetting", section: "reddit", field: "enabled", value: true })).valid
      ).toBe(true)
      const installed = await optionsRequest({ message: "getRuleStatus" })
      expect(installed.revision).not.toBe(previousStatus.revision)
      expect(installed.status?.reddit).toBe("active")
      expect(local[ruleStatusKey]).toEqual(previousStatus)

      const dynamicWrites = writes.dynamic
      storageAvailable = true
      await until(async () => (local[ruleStatusKey] as NavigationReply)?.revision === installed.revision)
      expect(await optionsRequest({ message: "getRuleStatus" })).toEqual(installed)
      expect(local[ruleStatusKey]).toEqual(installed)
      expect(writes.dynamic).toBe(dynamicWrites)
    } finally {
      mockChrome.storage.local.set = set
      console.error = log
    }
  })

  test("reuses validated browser rules when installing the same settings", async () => {
    const dnr = mockChrome.declarativeNetRequest
    const original = dnr.isRegexSupported
    const checked: string[] = []
    dnr.isRegexSupported = async args => {
      checked.push(JSON.stringify([args.regex, !!args.requireCapturing]))
      return original(args)
    }
    try {
      const outcome = await optionsRequest({
        message: "saveRuleSetting",
        section: "reddit",
        field: "enabled",
        value: true,
      })
      expect(outcome.valid).toBe(true)
      expect((await ruleStatus())?.reddit).toBe("active")
      expect(checked.length).toBeGreaterThan(0)
      expect(new Set(checked).size).toBe(checked.length)
    } finally {
      dnr.isRegexSupported = original
    }
  })

  test("checks built-in rules for address-bar search redirects without intercepting embedded requests", async () => {
    const google = "https://www.google.com/search?source=browser&q=two+words"
    const bareGoogle = "https://google.com/search?q=two+words"
    const bing = "https://www.bing.com/search?q=two+words"
    const lens = "https://www.google.com/search?q=two+words&vsrid=example"
    const virtualSearch = "https://search.libredirect.invalid/?q=two+words"
    await changeOptions(options => {
      serviceSettings(options, "search").enabled = true
      options.searxng = ["https://search.example"]
    })

    const setMode = async (value: boolean | string) => {
      const reply = await optionsRequest({
        message: "saveRuleSetting",
        section: "search",
        field: "redirectGoogle",
        value,
      })
      await ruleStatus()
      return reply
    }
    const matchingRules = async (url: string) =>
      (await dynamic.get()).filter(rule => new RegExp(rule.condition.regexFilter ?? "(?!)").test(url))
    const redirects = async (url: string) => (await matchingRules(url)).filter(rule => rule.action.type === "redirect")
    const destination = { url: "https://search.example/?q=two+words" }

    expect((await setMode(true)).valid).toBe(true)
    for (const url of [google, bareGoogle, bing]) {
      const installed = await redirects(url)
      expect(installed).toHaveLength(1)
      expect(installed[0].condition.resourceTypes).toEqual(["main_frame"])
      expect(await route(url)).toEqual(destination)
    }
    expect(await route(google, { frameId: 7 })).toEqual({ url: google })

    expect((await setMode("invalid")).valid).toBe(false)
    expect((await setMode("www")).valid).toBe(true)
    const installed = await redirects(google)
    expect(installed).toHaveLength(1)
    expect(installed[0].condition.resourceTypes).toEqual(["main_frame"])
    expect((await matchingRules(lens)).some(rule => rule.action.type === "allow")).toBe(true)
    expect(await route(google)).toEqual(destination)
    expect(await route(lens)).toEqual({ url: lens })
    expect(await route(virtualSearch)).toEqual(destination)
    for (const url of [
      bareGoogle,
      bing,
      "https://www.google.co.uk/search?q=two+words",
      "https://www.google.com.example/search?q=two+words",
      "https://www.google.com/search?client=example",
      "https://www.google.com/",
      "https://www.google.com/pagead/managed/js/activeview/current/osd.js",
    ]) {
      expect(await redirects(url)).toEqual([])
      expect(await route(url)).toEqual({ url })
    }

    expect((await setMode(false)).valid).toBe(true)
    expect(await redirects(google)).toEqual([])
    expect(await route(virtualSearch)).toEqual(destination)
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

  test("reads the embed's parent only when its redirect depends on it", async () => {
    const targetTab = 6107
    const embed = "https://www.youtube-nocookie.com/embed/example"
    const frontend = "https://invidious.example"
    const getFrame = mockChrome.webNavigation.getFrame
    let parentUrl = "https://www.youtube.com/watch?v=example"
    let parentReads = 0
    mockChrome.webNavigation.getFrame = async frame => {
      if (frame.tabId !== targetTab || frame.frameId !== 0) return getFrame(frame)
      parentReads++
      return { url: parentUrl }
    }
    try {
      const request = { requestTabId: targetTab, frameId: 3 }
      expect(await route(embed, request)).toEqual({ url: frontend + "/embed/example?autoplay=0" })
      expect(parentReads).toBe(0)

      parentUrl = frontend + "/watch?v=example"
      expect(await route(embed, { ...request, initiator: frontend })).toEqual({ url: embed })
      expect(parentReads).toBe(1)

      parentUrl = "https://www.youtube.com/watch?v=example"
      await changeOptions(options => {
        serviceSettings(options, "youtube").redirectType = "sub_frame"
      })
      await ruleStatus()
      expect(await route(embed, request)).toEqual({ url: embed })
      expect(parentReads).toBe(2)
    } finally {
      mockChrome.webNavigation.getFrame = getFrame
      extensionEvents.removed.emit(targetTab)
    }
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

  test("waits for a delayed Reddit redirect after a Google result and shares it with the same router document", async () => {
    const reddit = "https://www.reddit.com/r/privacy/comments/example/?sort=new"
    const google = new URL("https://www.google.com/url")
    google.searchParams.set("q", reddit)
    await changeOptions(options => {
      Object.assign(serviceSettings(options, "reddit"), { enabled: true, frontend: "redlib" })
      options.redlib = ["https://redlib.example"]
    })
    await ruleStatus()
    extensionEvents.beforeRedirect.emit({
      url: google.href,
      redirectUrl: reddit,
      tabId,
      frameId: 0,
      parentFrameId: -1,
    })
    const sender = {
      id,
      url: routerUrl,
      documentId: "google-result-document",
      frameId: 0,
      tab: { id: tabId, incognito: false },
    }
    const request = () =>
      new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit({ message: "resolveNavigation" }, sender, resolve)
      )
    const getFrame = mockChrome.webNavigation.getFrame
    mockChrome.webNavigation.getFrame = async frame =>
      frame.tabId === tabId && frame.frameId === 0 ? { url: routerUrl, documentId: sender.documentId } : getFrame(frame)
    try {
      const first = request()
      const duplicate = request()
      await Bun.sleep(1100)
      extensionEvents.beforeRedirect.emit({
        url: reddit,
        redirectUrl: routerUrl,
        initiator: google.origin,
        tabId,
        frameId: 0,
        parentFrameId: -1,
      })
      const expected = { url: "https://redlib.example/r/privacy/comments/example/?sort=new" }
      expect(await first).toEqual(expected)
      expect(await duplicate).toEqual(expected)
      expect(await request()).toEqual(expected)
    } finally {
      mockChrome.webNavigation.getFrame = getFrame
    }
  })

  test("checks built-in rules for direct Reddit posts with one Redlib instance", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const instance = "https://redlib.example/mirror"
    const reddit = "https://www.reddit.com/r/privacy/comments/example/?sort=new&context=1#reply"
    const destination = instance + "/r/privacy/comments/example/?sort=new&context=1#reply"
    const matching = (source: string, drafts: readonly Pick<Rule, "action" | "condition" | "priority">[]) =>
      drafts.filter(rule => rule.condition.regexFilter && new RegExp(rule.condition.regexFilter).test(source))
    const fastRule = (drafts: readonly Pick<Rule, "action" | "condition" | "priority">[]) =>
      matching(reddit, drafts).find(rule => rule.action.redirect?.regexSubstitution === instance + "\\1")

    await changeOptions(options => {
      Object.assign(serviceSettings(options, "reddit"), { enabled: true, frontend: "redlib" })
      options.redlib = [instance]
    })
    await ruleStatus()
    const installed = await dynamic.get()
    const direct = fastRule(installed)
    expect(direct?.condition).toMatchObject({
      resourceTypes: ["main_frame"],
      requestMethods: ["get"],
      excludedInitiatorDomains: ["redlib.example"],
    })
    const capture = new RegExp(direct!.condition.regexFilter!).exec(reddit)
    expect(direct!.action.redirect!.regexSubstitution!.replace(/\\1/g, () => capture![1])).toBe(destination)
    const fallback = matching(reddit, installed).find(
      rule => rule.action.redirect?.extensionPath === "/pages/background/redirect.html"
    )
    expect(fallback?.priority).toBe(rules.priority.redirect)
    expect(direct?.priority).toBe(rules.priority.redirect + 1)
    expect(await route(reddit, { initiator: "https://www.google.com" })).toEqual({ url: destination })
    expect(await route(reddit, { initiator: instance })).toEqual({ url: reddit })
    expect(matching("https://redd.it/example", installed).some(rule => rule === direct)).toBe(false)

    for (const path of ["/?utm_source=share", "/#popular", "/hot/", "/top/?t=week"]) {
      const original = "https://old.reddit.com" + path
      expect(matching(original, installed).some(rule => rule.action.redirect?.extensionPath)).toBe(true)
      expect(await route(original)).toEqual({ url: instance + path })
    }
    expect(matching("https://old.reddit.com/top-up", installed)).toEqual([])

    const options = structuredClone(savedOptions())
    options.exceptions.url = [reddit]
    expect(fastRule(rules.navigationRules(bundledConfig, options))).toBeUndefined()
    options.exceptions.url = []
    options.redirectOnlyInIncognito = true
    expect(fastRule(rules.navigationRules(bundledConfig, options, { privateOnly: true }))).toBeUndefined()
    options.redirectOnlyInIncognito = false
    options.redlib = [instance, "https://alternate.example"]
    expect(fastRule(rules.navigationRules(bundledConfig, options))).toBeUndefined()
    options.priorityInstances = { redlib: instance }
    const pinnedRules = rules.navigationRules(bundledConfig, options)
    expect(fastRule(pinnedRules)?.condition.excludedInitiatorDomains).toEqual(["redlib.example", "alternate.example"])
    const short = "https://redd.it/example?context=1"
    const substitution = matching(short, pinnedRules).find(candidate => candidate.action.redirect?.regexSubstitution)
    const captureShort = new RegExp(substitution!.condition.regexFilter!).exec(short)
    expect(substitution?.action.redirect?.regexSubstitution?.replace(/\\1/g, () => captureShort![1])).toBe(
      instance + "/comments/example?context=1"
    )
  })

  test("checks built-in rules for Reddit gallery links", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    const reddit = serviceSettings(options, "reddit")
    reddit.enabled = true
    const instance = "https://reddit-frontend.example/mirror"
    const url = "https://www.reddit.com/gallery/1hjerms/?context=1#reply"
    const destination = `${instance}/comments/1hjerms/?context=1#reply`
    const redirect = (href: string) =>
      services.redirect(new URL(href), "main_frame", null, null, false, false, options, bundledConfig)
    const matchingRules = (href: string) =>
      rules
        .navigationRules(bundledConfig, options)
        .filter(rule => rule.condition.regexFilter && new RegExp(rule.condition.regexFilter).test(href))

    for (const frontend of ["redlib", "libreddit", "downdoot", "kddit"]) {
      reddit.frontend = frontend
      options[frontend] = [instance]
      expect(await redirect(url)).toBe(destination)
      const direct = matchingRules(url).find(rule => rule.action.redirect?.regexSubstitution)
      const capture = new RegExp(direct!.condition.regexFilter!).exec(url)
      expect(direct!.action.redirect!.regexSubstitution!.replace(/\\1/g, () => capture![1])).toBe(destination)
      expect(matchingRules("https://www.reddit.com/gallery/1hjerms/extra")).toEqual([])
    }

    reddit.frontend = "eddrit"
    expect(await redirect(url)).toBeUndefined()
    expect(matchingRules(url)).toEqual([])
  })

  test("checks built-in rules for direct YouTube and YouTube Music videos", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    const selected = "http://pinned.example:9090/video"
    options.invidious = ["https://alternate.example", selected]
    options.priorityInstances = { invidious: selected }
    Object.assign(serviceSettings(options, "youtubeMusic"), { enabled: true, frontend: "invidiousMusic" })
    options.invidiousMusic = ["https://music.example"]
    const draftRules = rules.navigationRules(bundledConfig, options)
    const native = (source: string, candidates = draftRules) =>
      candidates.find(
        rule =>
          rule.condition.regexFilter &&
          rule.priority === rules.priority.redirect + 1 &&
          (rule.action.redirect?.transform || rule.action.redirect?.regexSubstitution) &&
          new RegExp(rule.condition.regexFilter).test(source)
      )
    const id = "jNQXAC9IVRw"
    const watch = `https://www.youtube.com/watch?v=${id}&si=tracking&t=30`
    for (const source of [
      watch,
      `https://www.youtube.com/watch?list=PLexample&v=${id}`,
      `https://youtu.be/${id}?si=tracking`,
      `https://youtu.be/${id}?si=tracking&t=20&list=PLexample`,
      `https://m.youtube.com/shorts/${id}?t=20&si=tracking`,
      `https://www.youtube.com/live/${id}`,
      `https://music.youtube.com/watch?v=${id}&si=tracking`,
    ]) {
      const rule = native(source)!
      expect(rule.condition).toMatchObject({ resourceTypes: ["main_frame"], requestMethods: ["get"] })
      const action = rule.action.redirect!
      const regex = new RegExp(rule.condition.regexFilter!)
      const url = new URL(source)
      if (action.transform) {
        const { scheme, host, port, path, fragment, queryTransform } = action.transform
        url.protocol = scheme!
        url.hostname = host!
        url.port = port!
        url.pathname = path!
        url.hash = fragment!
        for (const key of queryTransform?.removeParams ?? []) url.searchParams.delete(key)
      }
      const destination = action.regexSubstitution
        ? url.href.replace(regex, (_, ...matches: string[]) =>
            action.regexSubstitution!.replace(/\\([1-9])/g, (_, group) => matches[Number(group) - 1])
          )
        : url.href
      expect(destination).toBe(
        (await services.redirect(new URL(source), "main_frame", null, null, false, false, options, bundledConfig)) ?? ""
      )
    }
    expect(native(watch)?.condition.excludedInitiatorDomains).toEqual(["pinned.example", "alternate.example"])
    expect(native(`https://youtu.be/${id}?v=unrelated`)).toBeUndefined()
    expect(native(`https://www.youtube.com/watch?v=${id}&%73i=tracking`)).toBeUndefined()
    expect(native("https://www.youtube.com/redirect?v=example")).toBeUndefined()
    options.exceptions.url = ["https://publisher.example/"]
    expect(native(watch, rules.navigationRules(bundledConfig, options))).toBeUndefined()
    options.exceptions.url = []
    options.redirectOnlyInIncognito = true
    expect(native(watch, rules.navigationRules(bundledConfig, options, { privateOnly: true }))).toBeUndefined()
    options.redirectOnlyInIncognito = false
    options.priorityInstances = {}
    expect(native(watch, rules.navigationRules(bundledConfig, options))).toBeUndefined()
  })

  test("checks built-in rules for direct public pages on other services", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    const instance = "https://reader.example"
    for (const [service, frontend, source, suffix] of [
      ["instagram", "kittygram", "https://www.instagram.com/p/clip/?igsh=share", "/p/clip/?igsh=share"],
      ["tiktok", "offtiktok", "https://www.tiktok.com/@creator/video/123", "/@creator/video/123"],
      ["twitch", "safetwitch", "https://www.twitch.tv/videos/123?t=1m", "/videos/123?t=1m"],
      ["twitter", "teapot", "https://x.com/NASA/status/123?s=share&lang=sv", "/NASA/status/123?lang=sv"],
    ]) {
      Object.assign(serviceSettings(options, service), { enabled: true, frontend })
      options[frontend] = [instance]
      const direct = rules
        .navigationRules(bundledConfig, options)
        .find(
          rule =>
            rule.action.redirect?.transform?.host === "reader.example" &&
            rule.condition.regexFilter &&
            new RegExp(rule.condition.regexFilter).test(source)
        )
      expect(direct?.condition).toMatchObject({
        resourceTypes: ["main_frame"],
        requestMethods: ["get"],
        excludedInitiatorDomains: ["reader.example"],
      })
      expect(
        await services.redirect(new URL(source), "main_frame", null, null, false, false, options, bundledConfig)
      ).toBe(instance + suffix)
      serviceSettings(options, service).enabled = false
    }
  })

  test("discards a pending router result when a newer redirect supersedes it in the same frame", async () => {
    await changeOptions(options => {
      serviceSettings(options, "youtube").redirectType = "sub_frame"
    })
    await ruleStatus()
    const frameId = 119
    const targetTab = 6119
    const getFrame = mockChrome.webNavigation.getFrame
    const entered = Promise.withResolvers<void>()
    const proceed = Promise.withResolvers<void>()
    let documentId = "older-document"
    mockChrome.webNavigation.getFrame = async frame => {
      if (frame.tabId !== targetTab) return getFrame(frame)
      if (frame.frameId === frameId) return { url: routerUrl, documentId }
      if (documentId === "older-document") {
        entered.resolve()
        await proceed.promise
      }
      return getFrame(frame)
    }
    const observe = (url: string) =>
      extensionEvents.beforeRedirect.emit({ tabId: targetTab, frameId, parentFrameId: 0, url, redirectUrl: routerUrl })
    const request = (documentId: string) =>
      new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit(
          { message: "resolveNavigation" },
          { url: routerUrl, id, documentId, frameId, tab: { id: targetTab, incognito: false } },
          resolve
        )
      )
    const first = "https://www.youtube-nocookie.com/embed/abcdefghijk"
    const second = "https://www.youtube-nocookie.com/embed/lmnopqrstuv"
    observe(first)
    const older = request("older-document")
    try {
      await entered.promise
      documentId = "newer-document"
      observe(second)
      const expected = { url: "https://invidious.example/embed/lmnopqrstuv?autoplay=0" }
      expect(await request("newer-document")).toEqual(expected)
      proceed.resolve()
      expect(await older).toEqual({})
      expect(await request("older-document")).toEqual({})
      expect(await request("newer-document")).toEqual(expected)
    } finally {
      proceed.resolve()
      await older
      mockChrome.webNavigation.getFrame = getFrame
      extensionEvents.removed.emit(targetTab)
    }
  })

  test("keeps the live router when an earlier web commit arrives after its receipt", async () => {
    const targetTab = 6121
    const documentId = "current-router-document"
    const getFrame = mockChrome.webNavigation.getFrame
    let checks = 0
    mockChrome.webNavigation.getFrame = async frame => {
      if (frame.tabId !== targetTab) return getFrame(frame)
      checks++
      return { url: routerUrl, documentId }
    }
    try {
      extensionEvents.beforeRedirect.emit({
        tabId: targetTab,
        frameId: 0,
        parentFrameId: -1,
        url: source,
        redirectUrl: routerUrl,
      })
      extensionEvents.committed.emit({ tabId: targetTab, frameId: 0, url: "https://previous.example/" })
      const reply = await new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit(
          { message: "resolveNavigation" },
          { url: routerUrl, id, documentId, frameId: 0, tab: { id: targetTab, incognito: false } },
          resolve
        )
      )
      expect(reply).toEqual({ url: "https://invidious.example/watch?v=example" })
      expect(checks).toBe(1)
    } finally {
      mockChrome.webNavigation.getFrame = getFrame
      extensionEvents.removed.emit(targetTab)
    }
  })

  test.each([0, 3])("resolves the Chromium router in frame %s even when webNavigation hides it", async frameId => {
    const targetTab = 6419
    const documentId = crypto.randomUUID()
    const getFrame = mockChrome.webNavigation.getFrame
    const getContexts = mockChrome.runtime.getContexts
    const webFrame = Promise.withResolvers<null>()
    const contextsStarted = Promise.withResolvers<void>()
    mockChrome.webNavigation.getFrame = async frame =>
      frame.tabId === targetTab && frame.frameId === frameId ? webFrame.promise : getFrame(frame)
    mockChrome.runtime.getContexts = async filter => {
      if (!filter.tabIds?.includes(targetTab) || !filter.frameIds?.includes(frameId)) return getContexts(filter)
      contextsStarted.resolve()
      return [{ tabId: targetTab, frameId, documentUrl: routerUrl, documentId }]
    }
    try {
      const original = frameId === 0 ? source : "https://www.youtube-nocookie.com/embed/example?si=tracking"
      extensionEvents.beforeRedirect.emit({
        tabId: targetTab,
        frameId,
        parentFrameId: frameId === 0 ? -1 : 0,
        url: original,
        redirectUrl: routerUrl,
      })
      const pending = new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit(
          { message: "resolveNavigation" },
          { url: routerUrl, id, documentId, frameId, tab: { id: targetTab, incognito: false } },
          resolve
        )
      )
      expect(await Promise.race([contextsStarted.promise.then(() => true), Bun.sleep(500).then(() => false)])).toBe(
        true
      )
      webFrame.resolve(null)
      const path = frameId === 0 ? "/watch?v=example" : "/embed/example?autoplay=0"
      expect(await Promise.race([pending, Bun.sleep(500).then(() => "still waiting")])).toEqual({
        url: "https://invidious.example" + path,
      })
    } finally {
      extensionEvents.removed.emit(targetTab)
      webFrame.resolve(null)
      mockChrome.webNavigation.getFrame = getFrame
      mockChrome.runtime.getContexts = getContexts
    }
  })

  test.each([
    { order: "last", live: "second", documentIds: true },
    { order: "between", live: "second", documentIds: true },
    { order: "first", live: "second", documentIds: true },
    { order: "last", live: "first", documentIds: true },
    { order: "last", live: "second", documentIds: false },
  ] as const)(
    "gives the receipt to the live router when documents overlap (live: $live, receipt: $order, IDs: $documentIds)",
    async ({ order, live, documentIds }) => {
      const targetTab = 6415
      const getFrame = mockChrome.webNavigation.getFrame
      const routers = { first: crypto.randomUUID(), second: crypto.randomUUID() }
      const request = (documentId: string) =>
        new Promise<NavigationReply>(resolve =>
          extensionEvents.message.emit(
            { message: "resolveNavigation", routerId: documentId },
            {
              url: routerUrl,
              id,
              documentId: documentIds ? documentId : undefined,
              frameId: 0,
              tab: { id: targetTab, incognito: false },
            },
            resolve
          )
        )
      const observe = () =>
        extensionEvents.beforeRedirect.emit({
          tabId: targetTab,
          frameId: 0,
          parentFrameId: -1,
          url: source,
          redirectUrl: routerUrl,
        })
      mockChrome.webNavigation.getFrame = async frame =>
        frame.tabId === targetTab
          ? { url: routerUrl, documentId: documentIds ? routers[live] : undefined }
          : getFrame(frame)
      if (order === "first") observe()
      const first = request(routers.first)
      let second: Promise<NavigationReply> | undefined
      try {
        if (order === "between") {
          observe()
          await new Promise<void>(resolve => setImmediate(resolve))
        }
        second = request(routers.second)
        if (order === "last") observe()
        const expected = { url: "https://invidious.example/watch?v=example" }
        expect(await Promise.all([first, second])).toEqual(live === "first" ? [expected, {}] : [{}, expected])
      } finally {
        extensionEvents.removed.emit(targetTab)
        await Promise.allSettled([first, second])
        mockChrome.webNavigation.getFrame = getFrame
      }
    }
  )

  test("cancels a pending redirect receipt waiter when its tab closes", async () => {
    const closedTab = 6120
    let result: NavigationReply | undefined
    const pending = route(source, { requestTabId: closedTab, receipt: false }).then(reply => (result = reply))
    extensionEvents.removed.emit(closedTab)
    await until(async () => result !== undefined)
    expect(await pending).toEqual({})
    expect(await route(source, { requestTabId: closedTab + 1 })).toEqual({
      url: "https://invidious.example/watch?v=example",
    })
    extensionEvents.removed.emit(closedTab + 1)
  })

  test("recovers an observed redirect when the worker's first session-rule read fails", async () => {
    let attempts = 0
    const worker = await startIsolatedWorker(false, {
      ...mockChrome.declarativeNetRequest,
      getSessionRules: async () => {
        if (++attempts === 1) throw new Error("Simulated transient browser API failure")
        return []
      },
    })
    const logError = console.error
    try {
      console.error = () => {}
      worker.beforeRedirect.emit({ tabId, frameId: 0, parentFrameId: -1, url: source, redirectUrl: routerUrl })
      const result = await new Promise<NavigationReply>(resolve =>
        worker.message.emit(
          { message: "resolveNavigation" },
          { url: routerUrl, id, frameId: 0, tab: { id: tabId, incognito: false } },
          resolve
        )
      )
      expect(result).toEqual({ url: "https://invidious.example/watch?v=example" })
      expect(attempts).toBe(2)
    } finally {
      console.error = logError
    }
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
    extensionEvents.failed.emit({ tabId, frameId: 0, url: "https://www.youtube.com/watch?v=unrelated" })
    await ruleStatus()
    await ruleStatus()
    expect((await session.get()).some(rule => rule.priority === rules.priority.resume)).toBe(true)
    extensionEvents.failed.emit({ tabId, frameId: 0, url: source })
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

  test("allows original-site navigation and clears the rule after a canonical redirect", async () => {
    const get = mockChrome.tabs.get
    const frontend = "https://invidious.example/watch?v=example"
    const original = "https://youtube.com/watch?v=example"
    mockChrome.tabs.get = async id => ({ id, url: frontend, incognito: false })
    try {
      const result = await new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit(
          { message: "reverse", tabId, expectedUrl: frontend },
          { id, url: `${extension}/pages/popup/index.html` },
          resolve
        )
      )
      expect(result.ready).toBe(true)
      expect(navigations.at(-1)).toEqual({ id: tabId, url: original })
      const temporary = (await session.get()).filter(rule => rule.condition.tabIds?.includes(tabId))
      expect(temporary).toHaveLength(1)
      expect(temporary[0]).toMatchObject({
        priority: rules.priority.originalNavigation,
        condition: { requestDomains: ["youtube.com"], resourceTypes: ["main_frame"] },
      })
      extensionEvents.failed.emit({ tabId, frameId: 0, url: frontend })
      await ruleStatus()
      await ruleStatus()
      expect(await session.get()).toContainEqual(temporary[0])
      const canonical = "https://www.youtube.com/watch?v=example"
      extensionEvents.beforeRedirect.emit({
        tabId,
        frameId: 0,
        parentFrameId: -1,
        url: original,
        redirectUrl: canonical,
      })
      await Bun.sleep(5)
      expect(await session.get()).toContainEqual(temporary[0])
      extensionEvents.committed.emit({ tabId, frameId: 0, url: canonical })
      await until(async () => !(await session.get()).some(rule => rule.priority === rules.priority.originalNavigation))
    } finally {
      mockChrome.tabs.get = get
    }
  })

  test.each(["web failure", "non-web redirect", "router handoff"])(
    "expires Open Original after a %s",
    async outcome => {
      const targetTab = 6450
      const frontend = "https://invidious.example/watch?v=example"
      const original = "https://youtube.com/watch?v=example"
      const redirected = "https://www.reddit.com/r/privacy/"
      const getTab = mockChrome.tabs.get
      await changeOptions(options => {
        serviceSettings(options, "reddit").enabled = true
        options.redlib = []
      })
      mockChrome.tabs.get = async id => ({ id, url: frontend, incognito: false })
      try {
        const reply = await new Promise<NavigationReply>(resolve =>
          extensionEvents.message.emit(
            { message: "reverse", tabId: targetTab, expectedUrl: frontend },
            { id, url: `${extension}/pages/popup/index.html` },
            resolve
          )
        )
        expect(reply.ready).toBe(true)
        const active = async () => (await session.get()).filter(rule => rule.condition.tabIds?.includes(targetTab))
        extensionEvents.failed.emit({ tabId: targetTab, frameId: 0, url: "https://youtube.com/watch?v=unrelated" })
        await new Promise<void>(resolve => setImmediate(resolve))
        expect(await active()).toHaveLength(1)

        extensionEvents.beforeRedirect.emit({
          tabId: targetTab,
          frameId: 0,
          parentFrameId: -1,
          url: original,
          redirectUrl: outcome === "non-web redirect" ? "data:text/html,done" : redirected,
        })
        if (outcome === "web failure") {
          await new Promise<void>(resolve => setImmediate(resolve))
          expect(await active()).toHaveLength(1)
          const worker = await startIsolatedWorker(false)
          worker.failed.emit({ tabId: targetTab, frameId: 0, url: redirected })
        } else if (outcome === "router handoff") {
          const reply = await route(redirected, { requestTabId: targetTab })
          const notice = new URL(reply.url!)
          expect(notice.pathname).toBe("/pages/messages/index.html")
          expect(notice.searchParams.get("message")).toBe("no_instance")
        }
        await until(async () => !(await active()).length)
        await until(async () => !Object.hasOwn(sessionStorage, `pendingOriginalNavigation/${targetTab}`))
      } finally {
        mockChrome.tabs.get = getTab
        extensionEvents.removed.emit(targetTab)
        await ruleStatus()
      }
    }
  )

  test("keeps Open Original active through delayed commits from the previous document", async () => {
    const targetTab = 6451
    const frontend = "https://invidious.example/watch?v=example"
    const original = "https://youtube.com/watch?v=example"
    const getTab = mockChrome.tabs.get
    const getFrame = mockChrome.webNavigation.getFrame
    let pendingUrl: string | undefined
    let live = { url: frontend, documentId: "current-frontend" }
    mockChrome.tabs.get = async id => ({ id, url: live.url, pendingUrl, incognito: false })
    mockChrome.webNavigation.getFrame = async frame => (frame.tabId === targetTab ? live : getFrame(frame))
    try {
      const result = await new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit(
          { message: "reverse", tabId: targetTab, expectedUrl: frontend },
          { id, url: `${extension}/pages/popup/index.html` },
          resolve
        )
      )
      expect(result.ready).toBe(true)
      const active = async () => (await session.get()).filter(rule => rule.condition.tabIds?.includes(targetTab))
      const commit = (url: string, documentId: string) =>
        extensionEvents.committed.emit({ tabId: targetTab, frameId: 0, url, documentId })

      commit(frontend, "older-document-with-the-same-url")
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(await active()).toHaveLength(1)

      commit(original, "earlier-original-visit")
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(await active()).toHaveLength(1)

      pendingUrl = original
      commit(live.url, live.documentId)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(await active()).toHaveLength(1)

      pendingUrl = undefined
      live = { url: "https://example.org/replacement", documentId: "replacement" }
      commit(live.url, live.documentId)
      await until(async () => !(await active()).length)
    } finally {
      mockChrome.tabs.get = getTab
      mockChrome.webNavigation.getFrame = getFrame
      extensionEvents.removed.emit(targetTab)
      await ruleStatus()
    }
  })

  test("cancels manual actions when a new navigation starts before the tab update", async () => {
    const get = mockChrome.tabs.get
    const popup = { id, url: `${extension}/pages/popup/index.html` }
    try {
      for (const [message, expectedUrl] of [
        ["redirect", source],
        ["reverse", "https://invidious.example/watch?v=example"],
      ] as const) {
        let checks = 0
        const before = navigations.length
        mockChrome.tabs.get = async id => ({
          id,
          incognito: false,
          url: expectedUrl,
          ...(++checks >= 3 ? { pendingUrl: "https://example.org/new-page" } : {}),
        })
        const reply = await new Promise<NavigationReply>(resolve =>
          extensionEvents.message.emit({ message, tabId, expectedUrl }, popup, resolve)
        )
        expect(reply.ready).toBe(false)
        expect(navigations).toHaveLength(before)
        expect((await session.get()).some(rule => rule.priority === rules.priority.originalNavigation)).toBe(false)
      }
    } finally {
      mockChrome.tabs.get = get
    }
  })

  test("does not switch to an instance removed while rotation history is loading", async () => {
    const current = "https://current.example"
    const replacement = "https://replacement.example"
    const expectedUrl = `${current}/r/privacy/?sort=new`
    await changeOptions(options => {
      options.redlib = [current, replacement]
    })
    await ruleStatus()
    const tabsGet = mockChrome.tabs.get
    const readSession = mockChrome.storage.session.get
    const waiting = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    mockChrome.tabs.get = async id => ({ id, url: expectedUrl, incognito: false })
    mockChrome.storage.session.get = async key => {
      waiting.resolve()
      await resume.promise
      return readSession(key)
    }
    const before = navigations.length
    const switchInstance = new Promise<NavigationReply>(resolve =>
      extensionEvents.message.emit(
        { message: "switchInstance", tabId, expectedUrl },
        { id, url: `${extension}/pages/popup/index.html` },
        resolve
      )
    )
    try {
      await waiting.promise
      expect(
        (await optionsRequest({ message: "editInstances", frontend: "redlib", add: [], remove: [replacement] })).valid
      ).toBe(true)
      resume.resolve()
      expect((await switchInstance).ready).toBe(false)
      expect(navigations).toHaveLength(before)
    } finally {
      resume.resolve()
      mockChrome.tabs.get = tabsGet
      mockChrome.storage.session.get = readSession
    }
  })

  test("distinguishes initiating frontends on different paths of the same host", async () => {
    const host = "https://frontends.example"
    const invidious = `${host}/youtube/watch?v=example`
    const reddit = "https://www.reddit.com/r/privacy/"
    const redlib = `${host}/reddit/r/privacy/`
    await changeOptions(options => {
      serviceSettings(options, "reddit").enabled = true
      options.invidious = [`${host}/youtube`]
      options.redlib = [`${host}/reddit`]
    })
    await ruleStatus()

    extensionEvents.committed.emit({ tabId, frameId: 0, url: invidious })
    expect(await route(reddit, { initiator: host })).toEqual({ url: redlib })

    const getFrame = mockChrome.webNavigation.getFrame
    const child = 240
    const coldTab = 241
    const forwarded = 242
    mockChrome.webNavigation.getFrame = async frame => ({
      url: frame.tabId === tabId || frame.tabId === coldTab ? invidious : "about:blank",
    })
    try {
      extensionEvents.navigationTarget.emit({ tabId: child, sourceTabId: tabId, sourceFrameId: 0, url: reddit })
      expect(await route(reddit, { initiator: host, requestTabId: child })).toEqual({ url: redlib })
      expect(await route(reddit, { initiator: host, requestTabId: coldTab })).toEqual({ url: redlib })

      const first = "https://wrapper.example/first"
      const second = "https://wrapper.example/second"
      extensionEvents.navigationTarget.emit({ tabId: forwarded, sourceTabId: tabId, sourceFrameId: 0, url: first })
      for (const [url, redirectUrl] of [
        [first, second],
        [second, reddit],
      ]) {
        extensionEvents.beforeRedirect.emit({
          tabId: forwarded,
          frameId: 0,
          parentFrameId: -1,
          url,
          redirectUrl,
          initiator: host,
        })
      }
      expect(await route(reddit, { initiator: host, requestTabId: forwarded })).toEqual({ url: redlib })
    } finally {
      mockChrome.webNavigation.getFrame = getFrame
      extensionEvents.removed.emit(child)
      extensionEvents.removed.emit(forwarded)
    }

    extensionEvents.committed.emit({ tabId, frameId: 0, url: redlib })
    expect(await route(reddit, { initiator: host })).toEqual({ url: reddit })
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

  test("opens YouTube videos in TubeHaus through its desktop URL handler", async () => {
    const initial = structuredClone(savedOptions())
    try {
      await changeOptions(options => {
        Object.assign(serviceSettings(options, "youtube"), { enabled: true, frontend: "tubehaus" })
      })
      for (const url of [
        "https://www.youtube.com/watch?t=15&si=track&v=abcdefghijk",
        "https://www.youtube.com/shorts/abcdefghijk?t=15&si=track",
        "https://www.youtube.com/live/abcdefghijk?t=15&si=track",
        "https://www.youtu.be/abcdefghijk?t=15&si=track",
      ]) {
        expect(await route(url)).toEqual({ url: "tubehaus://www.youtube.com/watch?t=15&v=abcdefghijk" })
      }
      const malformed = "https://www.youtube.com/watch?v=invalid"
      expect(await route(malformed)).toEqual({ url: malformed })
    } finally {
      await mockChrome.storage.local.set({ options: initial })
      await ruleStatus()
    }
  })

  test("rejects a direct router visit without a browser-observed redirect", async () => {
    const attempt = (routerId: string) =>
      new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit(
          { message: "resolveNavigation", routerId },
          { url: routerUrl, id, frameId: 0, tab: { id: tabId, incognito: false } },
          resolve
        )
      )
    const legitimate = crypto.randomUUID()
    extensionEvents.beforeRedirect.emit({ tabId, frameId: 0, parentFrameId: -1, url: source, redirectUrl: routerUrl })
    expect(await attempt(legitimate)).toEqual({ url: "https://invidious.example/watch?v=example" })
    const direct = crypto.randomUUID()
    jest.useFakeTimers()
    try {
      for (let index = 0; index < 2; index++) {
        const result = attempt(direct)
        jest.advanceTimersByTime(3000)
        expect(await result).toEqual({ retryable: true })
      }
    } finally {
      jest.useRealTimers()
    }
  })

  test("rechecks a router that is not yet visible in the live frame lookup", async () => {
    const targetTab = 6417
    const documentId = "router-awaiting-frame-metadata"
    const getFrame = mockChrome.webNavigation.getFrame
    let checks = 0
    mockChrome.webNavigation.getFrame = async frame => {
      if (frame.tabId !== targetTab) return getFrame(frame)
      return ++checks <= 2 ? { url: "https://previous.example/" } : { url: routerUrl, documentId }
    }
    extensionEvents.beforeRedirect.emit({
      tabId: targetTab,
      frameId: 0,
      parentFrameId: -1,
      url: source,
      redirectUrl: routerUrl,
    })
    const request = new Promise<NavigationReply>(resolve =>
      extensionEvents.message.emit(
        { message: "resolveNavigation" },
        { id, url: routerUrl, documentId, frameId: 0, tab: { id: targetTab, incognito: false } },
        resolve
      )
    )
    try {
      const result = await Promise.race([request, Bun.sleep(500).then(() => "still waiting")])
      expect(result).toEqual({ url: "https://invidious.example/watch?v=example" })
      expect(checks).toBe(3)
    } finally {
      extensionEvents.removed.emit(targetTab)
      await request
      mockChrome.webNavigation.getFrame = getFrame
    }
  })

  test("lets the same router recover a browser redirect received after its first wait", async () => {
    const targetTab = 6414
    const documentId = "slow-browser-redirect"
    const getFrame = mockChrome.webNavigation.getFrame
    mockChrome.webNavigation.getFrame = async frame =>
      frame.tabId === targetTab ? { url: routerUrl, documentId } : getFrame(frame)
    const request = () =>
      new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit(
          { message: "resolveNavigation" },
          { url: routerUrl, id, documentId, frameId: 0, tab: { id: targetTab, incognito: false } },
          resolve
        )
      )
    jest.useFakeTimers()
    try {
      const first = request()
      jest.advanceTimersByTime(3000)
      expect(await first).toEqual({ retryable: true })

      const retry = request()
      extensionEvents.beforeRedirect.emit({
        tabId: targetTab,
        frameId: 0,
        parentFrameId: -1,
        url: source,
        redirectUrl: routerUrl,
      })
      expect(await retry).toEqual({ url: "https://invidious.example/watch?v=example" })
    } finally {
      extensionEvents.removed.emit(targetTab)
      mockChrome.webNavigation.getFrame = getFrame
      jest.useRealTimers()
    }
  })

  test("retries a failed redirect with the receipt retained by the same document", async () => {
    await changeOptions(options => {
      serviceSettings(options, "youtube").enabled = false
    })
    await ruleStatus()
    const update = mockChrome.declarativeNetRequest.updateSessionRules
    let attempts = 0
    mockChrome.declarativeNetRequest.updateSessionRules = async change => {
      if (++attempts === 1) throw new Error("Transient allowance failure")
      await update(change)
    }
    const sender = {
      id,
      url: routerUrl,
      documentId: "retry-document",
      frameId: 0,
      tab: { id: tabId, incognito: false },
    }
    const getFrame = mockChrome.webNavigation.getFrame
    mockChrome.webNavigation.getFrame = async frame =>
      frame.tabId === tabId && frame.frameId === 0 ? { url: routerUrl, documentId: sender.documentId } : getFrame(frame)
    const retry = () =>
      new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit({ message: "resolveNavigation" }, sender, resolve)
      )
    try {
      extensionEvents.beforeRedirect.emit({ tabId, frameId: 0, parentFrameId: -1, url: source, redirectUrl: routerUrl })
      expect(await retry()).toEqual({ retryable: true })
      expect(await Promise.all([retry(), retry()])).toEqual([{ url: source }, { url: source }])
      expect(attempts).toBe(2)
    } finally {
      mockChrome.webNavigation.getFrame = getFrame
      mockChrome.declarativeNetRequest.updateSessionRules = update
    }
  })

  test("retains the receipt if the browser temporarily cannot confirm the live router", async () => {
    await changeOptions(options => {
      serviceSettings(options, "youtube").enabled = false
    })
    await ruleStatus()
    const targetTab = 6416
    const documentId = "router-with-transient-frame-error"
    const sender = { id, url: routerUrl, documentId, frameId: 0, tab: { id: targetTab, incognito: false } }
    const request = () =>
      new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit({ message: "resolveNavigation" }, sender, resolve)
      )
    const update = mockChrome.declarativeNetRequest.updateSessionRules
    const getFrame = mockChrome.webNavigation.getFrame
    const installing = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    let unavailable = false
    mockChrome.webNavigation.getFrame = async frame => {
      if (frame.tabId !== targetTab) return getFrame(frame)
      if (unavailable) {
        unavailable = false
        throw new Error("Frame information is temporarily unavailable")
      }
      return { url: routerUrl, documentId }
    }
    mockChrome.declarativeNetRequest.updateSessionRules = async change => {
      if (change.addRules?.some(rule => rule.condition.tabIds?.includes(targetTab))) {
        installing.resolve()
        await resume.promise
      }
      await update(change)
    }
    extensionEvents.beforeRedirect.emit({
      tabId: targetTab,
      frameId: 0,
      parentFrameId: -1,
      url: source,
      redirectUrl: routerUrl,
    })
    const first = request()
    try {
      await installing.promise
      extensionEvents.committed.emit({ tabId: targetTab, frameId: 0, url: "https://previous.example/" })
      unavailable = true
      resume.resolve()
      expect(await first).toEqual({ retryable: true })
      expect((await session.get()).filter(rule => rule.condition.tabIds?.includes(targetTab))).toEqual([])
      expect(await request()).toEqual({ url: source })
    } finally {
      resume.resolve()
      await first
      extensionEvents.removed.emit(targetTab)
      mockChrome.webNavigation.getFrame = getFrame
      mockChrome.declarativeNetRequest.updateSessionRules = update
    }
  })

  test("removes the one-off allowance when its redirect is superseded during browser rule installation", async () => {
    await changeOptions(options => {
      serviceSettings(options, "youtube").enabled = false
    })
    await ruleStatus()
    const update = mockChrome.declarativeNetRequest.updateSessionRules
    const installing = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const targetTab = 2410
    const nextUrl = "https://www.youtube.com/watch?v=next"
    mockChrome.declarativeNetRequest.updateSessionRules = async change => {
      if (change.addRules?.some(rule => rule.condition.urlFilter === `|${source.split("#")[0]}|`)) {
        installing.resolve()
        await resume.promise
      }
      await update(change)
    }
    const older = route(source, { requestTabId: targetTab })
    try {
      await installing.promise
      extensionEvents.beforeRedirect.emit({
        tabId: targetTab,
        frameId: 0,
        parentFrameId: -1,
        url: nextUrl,
        redirectUrl: routerUrl,
      })
      resume.resolve()
      expect(await older).toEqual({})
      expect(await route(nextUrl, { requestTabId: targetTab, receipt: false })).toEqual({ url: nextUrl })
      const rulesForTab = (await session.get()).filter(rule => rule.condition.tabIds?.includes(targetTab))
      expect(rulesForTab.map(rule => rule.condition.urlFilter)).toEqual([`|${nextUrl}|`])
    } finally {
      resume.resolve()
      await older
      mockChrome.declarativeNetRequest.updateSessionRules = update
      extensionEvents.removed.emit(targetTab)
    }
  })

  test.each([
    { frameId: 0, commitFrame: 0, targetTab: 6411 },
    { frameId: 1, commitFrame: 1, targetTab: 6412 },
    { frameId: 1, commitFrame: 0, targetTab: 6413 },
  ])(
    "drops pending router results for frame $frameId on a replacement commit in frame $commitFrame",
    async ({ frameId, commitFrame, targetTab }) => {
      await changeOptions(options => {
        serviceSettings(options, "youtube").enabled = false
      })
      await ruleStatus()
      const nextUrl = "https://other.example/"
      const update = mockChrome.declarativeNetRequest.updateSessionRules
      const getFrame = mockChrome.webNavigation.getFrame
      const installing = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      mockChrome.webNavigation.getFrame = async frame =>
        frame.tabId === targetTab ? { url: nextUrl } : getFrame(frame)
      mockChrome.declarativeNetRequest.updateSessionRules = async change => {
        if (change.addRules?.some(rule => rule.condition.tabIds?.includes(targetTab))) {
          installing.resolve()
          await resume.promise
        }
        await update(change)
      }
      const routed = route(source, { requestTabId: targetTab, frameId })
      try {
        await installing.promise
        extensionEvents.committed.emit({ tabId: targetTab, frameId: commitFrame, url: nextUrl })
        resume.resolve()
        expect(await routed).toEqual({})
        expect((await session.get()).filter(rule => rule.condition.tabIds?.includes(targetTab))).toEqual([])
      } finally {
        resume.resolve()
        await routed
        mockChrome.webNavigation.getFrame = getFrame
        mockChrome.declarativeNetRequest.updateSessionRules = update
        extensionEvents.removed.emit(targetTab)
      }
    }
  )

  test.each([{ rejectRollback: false }, { rejectRollback: true }])(
    "keeps redirects enabled when a Bypass link fails to open (rollback interrupted: $rejectRollback)",
    async ({ rejectRollback }) => {
      const update = mockChrome.tabs.update
      const updateRules = mockChrome.declarativeNetRequest.updateSessionRules
      const targetTab = 2411
      let attempted = false
      let rejected = false
      mockChrome.tabs.update = async id => {
        if (id !== targetTab) throw new Error("Unexpected tab")
        attempted = true
        throw new Error("Simulated navigation failure")
      }
      mockChrome.declarativeNetRequest.updateSessionRules = async change => {
        if (rejectRollback && attempted && !rejected && change.removeRuleIds?.length) {
          rejected = true
          throw new Error("Transient rule rollback failure")
        }
        await updateRules(change)
      }
      try {
        extensionEvents.menu.emit(
          { menuItemId: "bypassLink", linkUrl: source },
          { id: targetTab, url: source, incognito: false }
        )
        await until(
          async () => attempted && !(await session.get()).some(rule => rule.condition.tabIds?.includes(targetTab))
        )
        expect(rejected).toBe(rejectRollback)
        expect(await route(source, { requestTabId: targetTab })).toEqual({
          url: "https://invidious.example/watch?v=example",
        })
      } finally {
        mockChrome.tabs.update = update
        mockChrome.declarativeNetRequest.updateSessionRules = updateRules
        extensionEvents.removed.emit(targetTab)
      }
    }
  )

  test.each([{ wakeWorker: false }, { wakeWorker: true }])(
    "clears Bypass when its accepted navigation later fails after a server redirect (fresh worker: $wakeWorker)",
    async ({ wakeWorker }) => {
      const targetTab = wakeWorker ? 6418 : 6417
      const destination = source.split("#")[0]
      const redirected = "https://www.youtube.com/watch?v=canonical"
      const active = async () => (await session.get()).filter(rule => rule.condition.tabIds?.includes(targetTab))
      try {
        extensionEvents.menu.emit(
          { menuItemId: "bypassLink", linkUrl: source },
          { id: targetTab, url: source, incognito: false }
        )
        await until(async () => navigations.some(item => item.id === targetTab && item.url === source))
        expect((await active())[0]?.priority).toBe(rules.priority.bypass)

        extensionEvents.failed.emit({ tabId: targetTab, frameId: 0, url: "https://unrelated.example/" })
        await new Promise<void>(resolve => setImmediate(resolve))
        expect((await active())[0]?.priority).toBe(rules.priority.bypass)

        extensionEvents.beforeRedirect.emit({
          tabId: targetTab,
          frameId: 0,
          parentFrameId: -1,
          url: destination,
          redirectUrl: redirected,
        })
        let failed = extensionEvents.failed
        if (wakeWorker) {
          await until(
            async () => (sessionStorage[`pendingBypass/${targetTab}`] as { url?: string })?.url === redirected
          )
          const worker = await startIsolatedWorker(false)
          failed = worker.failed
        }
        failed.emit({ tabId: targetTab, frameId: 0, url: redirected })
        await until(async () => !(await active()).length)
        await until(async () => !Object.hasOwn(sessionStorage, `pendingBypass/${targetTab}`))
        if (!wakeWorker)
          expect(await route(source, { requestTabId: targetTab })).toEqual({
            url: "https://invidious.example/watch?v=example",
          })
      } finally {
        extensionEvents.removed.emit(targetTab)
      }
    }
  )

  test("keeps a committed Bypass active when a later navigation fails", async () => {
    const targetTab = 6419
    const active = async () => (await session.get()).filter(rule => rule.condition.tabIds?.includes(targetTab))
    try {
      extensionEvents.menu.emit(
        { menuItemId: "bypassLink", linkUrl: source },
        { id: targetTab, url: source, incognito: false }
      )
      await until(async () => navigations.some(item => item.id === targetTab && item.url === source))
      extensionEvents.committed.emit({ tabId: targetTab, frameId: 0, url: source })
      await until(async () => !Object.hasOwn(sessionStorage, `pendingBypass/${targetTab}`))

      extensionEvents.failed.emit({ tabId: targetTab, frameId: 0, url: source })
      await new Promise<void>(resolve => setImmediate(resolve))
      expect((await active())[0]?.priority).toBe(rules.priority.bypass)
      expect(await route(source, { requestTabId: targetTab })).toEqual({ url: source })
    } finally {
      extensionEvents.removed.emit(targetTab)
    }
  })

  test("clears a failed Bypass action when the browser cannot restore a previous allowance", async () => {
    const targetTab = 6416
    const update = mockChrome.tabs.update
    const updateRules = mockChrome.declarativeNetRequest.updateSessionRules
    const active = async () => (await session.get()).filter(rule => rule.condition.tabIds?.includes(targetTab))
    await changeOptions(options => {
      serviceSettings(options, "youtube").enabled = false
    })
    await ruleStatus()
    expect(await route(source, { requestTabId: targetTab })).toEqual({ url: source })
    expect((await active())[0]?.priority).toBe(rules.priority.resume)
    await changeOptions(options => {
      serviceSettings(options, "youtube").enabled = true
    })
    await ruleStatus()
    let attempted = false
    let failedRestores = 0
    mockChrome.tabs.update = async () => {
      attempted = true
      throw new Error("Simulated navigation failure")
    }
    mockChrome.declarativeNetRequest.updateSessionRules = async change => {
      if (attempted && change.addRules?.some(rule => rule.priority === rules.priority.resume)) {
        failedRestores++
        throw new Error("Could not restore old allowance")
      }
      await updateRules(change)
    }
    try {
      extensionEvents.menu.emit(
        { menuItemId: "bypassLink", linkUrl: source },
        { id: targetTab, url: source, incognito: false }
      )
      await until(async () => attempted && !(await active()).length)
      expect(failedRestores).toBe(2)
      expect(await route(source, { requestTabId: targetTab })).toEqual({
        url: "https://invidious.example/watch?v=example",
      })
    } finally {
      mockChrome.tabs.update = update
      mockChrome.declarativeNetRequest.updateSessionRules = updateRules
      extensionEvents.removed.emit(targetTab)
    }
  })

  test("link context actions preserve a tab that navigated since the click", async () => {
    const targetTab = 2417
    const pageUrl = "https://publisher.example/article"
    const nextUrl = "https://another.example/article"
    const get = mockChrome.tabs.get
    try {
      const previousNavigations = navigations.length
      let checks = 0
      mockChrome.tabs.get = async id => {
        checks++
        return { id, url: nextUrl, incognito: false }
      }
      extensionEvents.menu.emit(
        { menuItemId: "redirectLink", linkUrl: source, pageUrl },
        { id: targetTab, url: nextUrl, incognito: false }
      )
      await until(async () => checks === 1)
      expect(navigations).toHaveLength(previousNavigations)

      checks = 0
      mockChrome.tabs.get = async id => ({
        id,
        url: pageUrl,
        incognito: false,
        ...(++checks === 2 ? { pendingUrl: nextUrl } : {}),
      })
      extensionEvents.menu.emit(
        { menuItemId: "bypassLink", linkUrl: source, pageUrl },
        { id: targetTab, url: pageUrl, incognito: false }
      )
      await until(async () => checks === 2)
      await ruleStatus()
      expect(navigations).toHaveLength(previousNavigations)
      expect((await session.get()).some(rule => rule.condition.tabIds?.includes(targetTab))).toBe(false)
    } finally {
      mockChrome.tabs.get = get
      extensionEvents.removed.emit(targetTab)
    }
  })

  test("rebuilds menus after the browser reports a creation failure", async () => {
    const { writeSetting } = await import("../src/assets/javascripts/settings.ts")
    const menu = mockChrome.contextMenus
    const create = menu.create
    const removeAll = menu.removeAll
    const log = console.error
    const successful = new Set<string>()
    let fail = true
    let failed = false
    menu.removeAll = async () => {
      successful.clear()
    }
    menu.create = (properties, callback) => {
      queueMicrotask(() => {
        if (fail && properties.id === "settings") {
          failed = true
          Object.assign(mockChrome.runtime, { lastError: { message: "Simulated menu failure" } })
          try {
            callback?.()
          } finally {
            Reflect.deleteProperty(mockChrome.runtime, "lastError")
          }
          return
        }
        successful.add(String(properties.id))
        callback?.()
      })
    }
    try {
      console.error = () => {}
      expect(await writeSetting("linkContextMenu", false)).toBe(true)
      await until(async () => failed && successful.has("redirect"))
      fail = false
      expect(await writeSetting("theme", "dark")).toBe(true)
      await until(async () => successful.has("settings"))
      expect([...successful].sort()).toEqual(["copyRaw", "redirect", "reverse", "settings", "switchInstance"])
    } finally {
      menu.create = create
      menu.removeAll = removeAll
      console.error = log
    }
  })

  test("keeps a resumed main-frame URL allowed through a delayed commit", async () => {
    const targetTab = 6452
    const getTab = mockChrome.tabs.get
    const getFrame = mockChrome.webNavigation.getFrame
    let pendingUrl: string | undefined
    let live = { url: "https://publisher.example/", documentId: "current-publisher" }
    mockChrome.tabs.get = async id => ({ id, url: live.url, pendingUrl, incognito: false })
    mockChrome.webNavigation.getFrame = async frame => (frame.tabId === targetTab ? live : getFrame(frame))
    await changeOptions(options => {
      options.invidious = []
      serviceSettings(options, "youtube").enabled = false
    })
    try {
      expect(await route(source, { requestTabId: targetTab })).toEqual({ url: source })
      const active = async () => (await session.get()).filter(rule => rule.condition.tabIds?.includes(targetTab))
      const initial = await active()
      expect(initial.length).toBeGreaterThan(0)
      const commit = (documentId: string, url = live.url) =>
        extensionEvents.committed.emit({ tabId: targetTab, frameId: 0, url, documentId })

      commit("older-document-with-the-same-url")
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(await active()).toEqual(initial)

      commit("earlier-original-visit", source)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(await active()).toEqual(initial)

      pendingUrl = source
      commit(live.documentId)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(await active()).toEqual(initial)

      pendingUrl = undefined
      live = { url: "https://publisher.example/replacement", documentId: "replacement" }
      commit(live.documentId)
      await until(async () => !(await active()).length)
    } finally {
      mockChrome.tabs.get = getTab
      mockChrome.webNavigation.getFrame = getFrame
      extensionEvents.removed.emit(targetTab)
      await ruleStatus()
    }
  })

  test("retires old allowances when another navigation commits during a failed action", async () => {
    const update = mockChrome.tabs.update
    const getFrame = mockChrome.webNavigation.getFrame
    const updateRules = mockChrome.declarativeNetRequest.updateSessionRules
    await changeOptions(options => {
      serviceSettings(options, "youtube").enabled = false
    })
    await ruleStatus()
    try {
      for (const [targetTab, duringRestore] of [
        [2413, false],
        [2414, true],
      ] as const) {
        const active = () =>
          session.get().then(current => current.filter(rule => rule.condition.tabIds?.includes(targetTab)))
        const commit = () => {
          const replacement = "https://example.org/another-page"
          mockChrome.webNavigation.getFrame = async frame =>
            frame.tabId === targetTab && frame.frameId === 0 ? { url: replacement } : getFrame(frame)
          extensionEvents.committed.emit({ tabId: targetTab, frameId: 0, url: replacement })
        }
        expect(await route(source, { requestTabId: targetTab })).toEqual({ url: source })
        expect((await active())[0]?.priority).toBe(rules.priority.resume)
        let attempted = false
        mockChrome.tabs.update = async () => {
          if (!duringRestore) commit()
          attempted = true
          throw new Error("Simulated navigation failure")
        }
        mockChrome.declarativeNetRequest.updateSessionRules = async change => {
          if (duringRestore && change.addRules?.some(rule => rule.priority === rules.priority.resume)) commit()
          await updateRules(change)
        }
        extensionEvents.menu.emit(
          { menuItemId: "bypassLink", linkUrl: source },
          { id: targetTab, url: source, incognito: false }
        )
        await until(async () => attempted)
        await ruleStatus()
        await ruleStatus()
        expect(await active()).toEqual([])
        mockChrome.declarativeNetRequest.updateSessionRules = updateRules
      }
    } finally {
      mockChrome.tabs.update = update
      mockChrome.webNavigation.getFrame = getFrame
      mockChrome.declarativeNetRequest.updateSessionRules = updateRules
      extensionEvents.removed.emit(2413)
      extensionEvents.removed.emit(2414)
    }
  })

  test("closes failed new-tab actions only while the created tab is still blank", async () => {
    const get = mockChrome.tabs.get
    const update = mockChrome.tabs.update
    const closed: number[] = []
    const created = new Map<number, string>()
    let next = 2415
    Object.assign(mockChrome.tabs, {
      create: async ({ url }: { url: string }) => {
        const id = next++
        created.set(id, url)
        return { id }
      },
      remove: async (id: number) => {
        closed.push(id)
        created.delete(id)
      },
    })
    mockChrome.tabs.get = async id => {
      const url = created.get(id)
      return url ? { id, url, incognito: false } : get(id)
    }
    let failedTab: number | undefined
    mockChrome.tabs.update = async id => {
      if (id === 2416) created.set(id, "https://example.org/new-navigation")
      failedTab = id
      throw new Error("Simulated navigation failure")
    }
    try {
      const open = () =>
        extensionEvents.menu.emit(
          { menuItemId: "bypassLinkInNewTab", linkUrl: source },
          { id: tabId, url: source, incognito: false }
        )
      open()
      await until(async () => closed.includes(2415))
      expect(failedTab).toBe(2415)
      open()
      await until(async () => failedTab === 2416)
      await ruleStatus()
      expect(closed).toEqual([2415])
      expect(created.get(2416)).toBe("https://example.org/new-navigation")
      expect((await session.get()).some(rule => rule.condition.tabIds?.includes(2416))).toBe(false)
    } finally {
      mockChrome.tabs.get = get
      mockChrome.tabs.update = update
      Reflect.deleteProperty(mockChrome.tabs, "create")
      Reflect.deleteProperty(mockChrome.tabs, "remove")
    }
  })

  test("restores a tab bypass when the popup Redirect action fails", async () => {
    const targetTab = 2412
    const update = mockChrome.tabs.update
    try {
      extensionEvents.menu.emit(
        { menuItemId: "bypassLink", linkUrl: source },
        { id: targetTab, url: source, incognito: false }
      )
      await until(async () => navigations.some(navigation => navigation.id === targetTab && navigation.url === source))
      expect(await route(source, { requestTabId: targetTab })).toEqual({ url: source })
      mockChrome.tabs.update = async () => {
        throw new Error("Simulated navigation failure")
      }
      const reply = await new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit(
          { message: "redirect", tabId: targetTab, expectedUrl: source },
          { id, url: `${extension}/pages/popup/index.html` },
          resolve
        )
      )
      expect(reply.ready).not.toBe(true)
      expect(
        (await session.get()).some(
          rule => rule.priority === rules.priority.bypass && rule.condition.tabIds?.includes(targetTab)
        )
      ).toBe(true)
      expect(await route(source, { requestTabId: targetTab })).toEqual({ url: source })
    } finally {
      mockChrome.tabs.update = update
      extensionEvents.removed.emit(targetTab)
    }
  })

  test("routes original Wayback links and leaves converted snapshots to the browser", async () => {
    await changeOptions(options => {
      serviceSettings(options, "waybackMachine").enabled = true
    })
    await ruleStatus()
    const archive = "https://web.archive.org/web"
    const page = "https://example.org/page"
    const original = `${archive}/20200102030405/${page}`
    const history = `${archive}/2020*/${page}`
    const converted = `${archive}/20200102030405if_/${page}`
    const installed = await dynamic.get()
    const intercepted = (href: string) =>
      installed.some(
        rule =>
          rule.action.redirect?.extensionPath === `/${rules.routerPath}` &&
          rule.condition.regexFilter &&
          new RegExp(rule.condition.regexFilter).test(href)
      )
    expect(intercepted(original)).toBe(true)
    expect(intercepted(history)).toBe(true)
    expect(intercepted(converted)).toBe(false)
    expect(await route(original)).toEqual({ url: converted })
    expect(new URL((await route(history)).url ?? "").searchParams.get("q")).toBe(page)
  })

  test("looks up previous instances without reading unrelated storage values or directory entries", async () => {
    const { editSettingList } = await import("../src/assets/javascripts/settings.ts")
    const removed = "https://removed.example/mirror"
    const listed = "https://listed.example/mirror"
    let url = "https://unrelated.example/r/privacy"
    await changeOptions(options => {
      options.fetchInstances = "codeberg"
      options.redlib = [removed, "https://selected.example"]
    })
    await editSettingList("redlib", current => current.filter(instance => instance !== removed))
    await ruleStatus()
    const cache = Object.getOwnPropertyDescriptor(globalThis, "caches")
    const tabsGet = mockChrome.tabs.get
    const localGet = mockChrome.storage.local.get
    const storageReads: (string | string[] | null)[] = []
    let directoryReads = 0
    mockChrome.tabs.get = async id => ({ id, url, incognito: false })
    mockChrome.storage.local.get = async keys => {
      storageReads.push(keys)
      return localGet(keys)
    }
    Object.defineProperty(globalThis, "caches", {
      configurable: true,
      value: {
        open: async () => ({
          match: async () => {
            const response = Response.json(
              { updatedAt: Date.now(), list: { redlib: { clearnet: [listed] } } },
              {
                headers: {
                  "x-libredirect-directory-origins": new URL(listed).origin,
                  "x-libredirect-directory-revision": "test",
                },
              }
            )
            const json = response.json.bind(response)
            response.json = () => {
              directoryReads++
              return json()
            }
            return response
          },
        }),
      },
    })
    const lookup = () =>
      new Promise<NavigationReply | undefined>(resolve =>
        extensionEvents.message.emit(
          { message: "getPreviousInstance", tabId, expectedUrl: url },
          { url: `${extension}/pages/popup/index.html`, id },
          resolve
        )
      )
    try {
      expect(await lookup()).toBeUndefined()
      expect(directoryReads).toBe(0)
      expect(storageReads).toEqual([])
      url = removed + "/r/privacy"
      expect((await lookup())?.previousInstance).toBe(removed)
      expect(storageReads).toHaveLength(1)
      expect(storageReads[0]).toEqual(["settingsGeneration", expect.stringContaining(removed)])
      url = listed + "/r/privacy"
      expect((await lookup())?.previousInstance).toBe(listed)
      expect((await lookup())?.previousInstance).toBe(listed)
      expect(directoryReads).toBe(1)
    } finally {
      mockChrome.tabs.get = tabsGet
      mockChrome.storage.local.get = localGet
      if (cache) Object.defineProperty(globalThis, "caches", cache)
      else Reflect.deleteProperty(globalThis, "caches")
    }
  })

  test("keeps the route local for disabled search", async () => {
    const { url } = await route("https://search.libredirect.invalid/?q=privacy")
    expect(new URL(url ?? "").searchParams.get("message")).toBe("disabled")
  })

  test("routes shared YouTube links through each frontend's watch route", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    const youtube = serviceSettings(options, "youtube")
    const base = "https://video.example/instance"
    const video = "abcdefghijk"
    const shared = `https://youtu.be/${video}?t=21&list=PLexample&si=share`
    const redirect = (url: string) =>
      services.redirect(new URL(url), "main_frame", null, null, false, false, options, bundledConfig)
    for (const frontend of ["piped", "pipedMaterial", "poketube", "cloudtube", "lightTube", "viewtube", "invidious"]) {
      youtube.frontend = frontend
      options[frontend] = [base]
      const destination = new URL((await redirect(shared)) ?? "")
      expect(destination.pathname).toBe("/instance/watch")
      expect(Object.fromEntries(destination.searchParams)).toEqual({ t: "21", list: "PLexample", v: video })
    }
    for (const [frontend, path] of [
      ["invidious", "/watch?t=21&v=" + video],
      ["materialious", "/watch/" + video + "?t=21"],
    ]) {
      youtube.frontend = frontend
      options[frontend] = [base]
      expect(await redirect(`https://www.youtube.com/shorts/${video}?t=21&si=share`)).toBe(base + path)
    }
    youtube.frontend = "ytify"
    options.ytify = [base]
    expect(await redirect(shared)).toBe(`${base}/?s=${video}`)
    expect(await redirect("https://www.youtube.com/watch")).toBeUndefined()
  })

  test("opens shared, live, Shorts, and channel links in Tubo through automatic rules", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const base = "https://tubo.example/instance"
    const video = "abcdefghijk"
    await changeOptions(options => {
      serviceSettings(options, "youtube").frontend = "tuboYoutube"
      options.tuboYoutube = [base]
    })
    expect((await ruleStatus())?.youtube).toBe("active")
    for (const link of [
      `https://youtu.be/${video}/`,
      `https://www.youtube.com/live/${video}`,
      `https://m.youtube.com/shorts/${video}`,
    ]) {
      const { url } = await route(`${link}?t=21&list=PLexample&si=share`)
      const destination = new URL(url ?? "")
      expect(destination.origin + destination.pathname).toBe(`${base}/stream`)
      const original = `https://www.youtube.com/watch?t=21&list=PLexample&v=${video}`
      expect(destination.searchParams.get("url")).toBe(original)
      expect(services.tabActions(destination, savedOptions(), bundledConfig).original).toBe(original)
    }
    for (const link of [
      "https://www.youtube.com/channel/UCUZHFZ9jIKrLroW8LcyJEQQ",
      "https://www.youtube.com/@youtubecreators",
      "https://m.youtube.com/@Handle%EC%A7%81%ED%95%A8",
    ]) {
      const { url } = await route(link + "?si=share")
      const destination = new URL(url ?? "")
      expect(destination.origin + destination.pathname).toBe(`${base}/channel`)
      expect(destination.searchParams.get("url")).toBe(link)
      expect(services.tabActions(destination, savedOptions(), bundledConfig).original).toBe(link)
    }
  })

  test.each(["safetwitch", "twineo"])("routes Twitch clip embeds to the clip in %s", async frontend => {
    const instance = "https://twitch.example/base"
    const slug = "AwkwardHelplessSalamanderSwiftRage"
    const clip = `https://clips.twitch.tv/${slug}`
    const embed = `https://clips.twitch.tv/embed?clip=${slug}&parent=publisher.example&autoplay=false`
    await changeOptions(options => {
      Object.assign(serviceSettings(options, "twitch"), { enabled: true, frontend, redirectType: "both" })
      options[frontend] = [instance]
    })
    expect((await ruleStatus())?.twitch).toBe("active")
    expect(await route(clip)).toEqual({ url: `${instance}/clip/${slug}` })
    expect(await route(embed, { frameId: 2, initiator: "https://publisher.example" })).toEqual({
      url: `${instance}/clip/${slug}?autoplay=false`,
    })
  })

  test("keeps incognito-only searches local when a regular tab retries", async () => {
    const url = "https://search.libredirect.invalid/?q=privacy"
    const frontend = "https://search.example/?q=privacy"
    for (const globalOnly of [false, true]) {
      await changeOptions(options => {
        options.redirectOnlyInIncognito = globalOnly
        Object.assign(serviceSettings(options, "search"), {
          enabled: true,
          redirectOnlyInIncognito: !globalOnly,
          frontend: "searxng",
        })
        options.searxng = ["https://search.example"]
      })
      await ruleStatus()
      const regular = await route(url)
      expect(new URL(regular.url ?? "").searchParams.get("message")).toBe("incognito_only")
      expect(await route(url, { requestTabId: 36, incognito: true })).toEqual({ url: frontend })

      const stalePage = `${extension}/pages/messages/index.html?message=disabled`
      const retry = (incognito: boolean, requestTabId: number) =>
        new Promise<NavigationReply>(resolve =>
          extensionEvents.message.emit(
            { message: "retryNavigation", url, enable: true },
            { id, url: stalePage, tab: { id: requestTabId, incognito } },
            resolve
          )
        )
      expect(await retry(false, tabId)).toEqual(regular)
      expect(await retry(true, 36)).toEqual({ url: frontend })
    }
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
    for (const host of ["bandcamp.com", "www.bandcamp.com"]) {
      const search = new URL(`https://${host}/search?q=caf%C3%A9+and+tea`)
      const rewritten = await services.redirectAsync(search, "main_frame", null, null, false, true)
      expect(rewritten).toBe("https://tent.sny.sh/search.php?query=caf%C3%A9%20and%20tea")
    }
  })

  test("preserves archived query strings and fragments for snapshots and history", async () => {
    const archived = "https://example.com/search?q=caf%C3%A9&sort=old#section"
    const rewrite = (stamp: string) =>
      services.redirectAsync(
        new URL(`https://web.archive.org/web/${stamp}/${archived}`),
        "main_frame",
        null,
        null,
        false,
        true
      )
    expect(await rewrite("20240101000000")).toBe(`https://web.archive.org/web/20240101000000if_/${archived}`)
    const history = new URL((await rewrite("*")) ?? "")
    expect(history.pathname).toBe("/cgi-bin/history.cgi")
    expect(history.searchParams.get("q")).toBe(archived)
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

  test("checks built-in rules for bundled 𝕏 widgets and their iframe routes", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    const twitter = serviceSettings(options, "twitter")
    twitter.enabled = true
    twitter.redirectType = "both"
    const script = (rule: { condition: chrome.declarativeNetRequest.RuleCondition }) =>
      rule.condition.resourceTypes?.includes(rules.ResourceType.SCRIPT)
    const target = "https://nitter.example/base"
    const publisher = new URL("https://publisher.example/")
    for (const frontend of ["nitter", "shitter"]) {
      twitter.frontend = frontend
      options[frontend] = ["http://insecure.example", target, "https://second.example"]
      const ruleset = await rules.supportedRules(rules.dynamicRuleDrafts(bundledConfig, options))
      const rule = ruleset.find(script)
      expect(rule?.condition.requestMethods).toEqual(["get"])
      expect(rule?.condition.resourceTypes).toEqual(["script"])
      expect(rule?.action.redirect).toEqual({ extensionPath: "/pages/background/twitter-widgets.js" })
      const frameRules = ruleset.filter(draft => draft.condition.resourceTypes?.includes("sub_frame"))
      const matchesFrame = (url: string) =>
        frameRules.some(draft => new RegExp(draft.condition.regexFilter ?? "^$").test(url))
      const pattern = new RegExp(rule?.condition.regexFilter ?? "^$")
      for (const host of ["platform.x.com", "platform.twitter.com"]) {
        expect(pattern.test(`https://${host}/widgets.js?v=1`)).toBe(true)
        expect(pattern.test(`https://${host}/another.js`)).toBe(false)
        expect(pattern.test(`https://${host}.example/widgets.js`)).toBe(false)
        for (const path of ["/embed/Tweet.html", "/widgets/tweet"]) {
          const source = `https://${host}${path}?id=123&theme=dark&ref_src=tracking`
          expect(matchesFrame(source)).toBe(true)
          expect(
            await services.redirect(new URL(source), "sub_frame", null, publisher, false, false, options, bundledConfig)
          ).toBe(`${target}/embed/Tweet.html?id=123&theme=dark`)
        }
        expect(matchesFrame(`https://${host}/widgets.js`)).toBe(false)
        expect(matchesFrame(`https://${host}/widgets/follow_button.html`)).toBe(false)
        expect(matchesFrame(`https://${host}/settings`)).toBe(false)
        expect(matchesFrame(`https://${host}.example/widgets/tweet`)).toBe(false)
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

  test("preserves 𝕏 image parameters in native rules and the navigation router", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    const twitter = serviceSettings(options, "twitter")
    Object.assign(twitter, { enabled: true, redirectType: "both" })
    const instance = "https://nitter.example/base"
    const origin = "https://pbs.twimg.com"
    const nativeQueries = ["", "?format=jpg", "?name=900x900", "?format=webp&name=small", "?name=large&format=jpg"]
    const withExtraParams = "?format=jpg&name=large&other=a%20b"
    const video = new URL("https://video.twimg.com/amplify_video/123/index.m3u8")
    const redirect = (url: URL) =>
      services.redirect(url, "main_frame", null, null, false, false, options, bundledConfig)

    for (const frontend of ["nitter", "shitter"]) {
      twitter.frontend = frontend
      options[frontend] = [instance]
      const images = rules.imageRules(bundledConfig, options)
      const matching = (source: URL) =>
        images.find(rule => new RegExp(rule.condition.regexFilter ?? "^$").test(source.href))
      for (const query of [...nativeQueries, withExtraParams]) {
        const source = new URL(`${origin}/media/photo${query}`)
        const destination = await redirect(source)
        expect(destination).toBe(`${instance}/pic/${encodeURIComponent(source.href)}`)
        expect(services.tabActions(new URL(destination!), options, bundledConfig).original).toBe(source.href)
        const rule = matching(source)
        if (query === withExtraParams) {
          expect(rule).toBeUndefined()
          continue
        }
        const captures = new RegExp(rule?.condition.regexFilter ?? "^$").exec(source.href)
        const native = rule?.action.redirect?.regexSubstitution?.replace(
          /\\(\d)/g,
          (_, index) => captures?.[index] ?? ""
        )
        expect(native?.startsWith(instance + "/pic/")).toBe(true)
        expect(decodeURIComponent(native!.slice(instance.length + "/pic/".length))).toBe(source.href)
        expect(services.tabActions(new URL(native!), options, bundledConfig).original).toBe(source.href)
      }
      const tracking = new URL(`${origin}/media/photo?name=large&ref_src=tracking#image`)
      expect(await redirect(tracking)).toBe(
        `${instance}/pic/${encodeURIComponent(origin + "/media/photo?name=large")}#image`
      )
      expect(matching(video)).toBeUndefined()
      expect(await redirect(video)).toBeUndefined()
      expect(matching(new URL("https://pbs.twimg.com.example/media/photo"))).toBeUndefined()
    }
    twitter.disableTwimg = true
    expect(await redirect(new URL(origin + "/media/photo"))).toBeUndefined()
    expect(
      rules
        .imageRules(bundledConfig, options)
        .some(rule => new RegExp(rule.condition.regexFilter ?? "^$").test(origin + "/media/photo"))
    ).toBe(false)
  })

  test("redirects BooruView images through its fixed CDN without a saved instance", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    Object.assign(serviceSettings(options, "gelbooru"), {
      enabled: true,
      frontend: "booruview",
      redirectType: "both",
    })
    options.booruview = []

    const source = "https://img1.gelbooru.com/images/ab/cd/abcd1234.jpg"
    const target = "https://media.booruview.com/ab/cd/abcd1234.webp"
    expect(
      await services.redirect(new URL(source), "main_frame", null, null, false, false, options, bundledConfig)
    ).toBe(target)

    const rule = rules.imageRules(bundledConfig, options).find(candidate => {
      const filter = candidate.condition.regexFilter
      return filter && new RegExp(filter).test(source)
    })
    const substitution = rule?.action.redirect?.regexSubstitution
    const pattern = rule?.condition.regexFilter
    expect(substitution).toBeDefined()
    expect(pattern).toBeDefined()
    expect(source.replace(new RegExp(pattern!), substitution!.replace(/\\(\d)/g, "$$$1"))).toBe(target)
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
    const storageGet = mockChrome.storage.local.get
    const pingKey = "ping-cache/legacy/https://unrelated.example"
    let pingReads = 0
    local[pingKey] = { delay: 42 }
    mockChrome.storage.local.get = async keys => {
      const result = await storageGet(keys)
      if (Object.hasOwn(result, pingKey)) pingReads++
      return result
    }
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
      expect(pingReads).toBe(0)
      expect(await route(reddit)).toEqual({ url: pinnedUrl })
    } finally {
      mockChrome.tabs.get = tabsGet
      mockChrome.storage.local.get = storageGet
      delete local[pingKey]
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
  })

  test.each([false, true])(
    "checks built-in rules for thumbnail redirects to custom paths (private: %s)",
    async privateOnly => {
      const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
      const options = await services.getDefaults()
      Object.assign(serviceSettings(options, "youtube"), {
        enabled: true,
        frontend: "invidious",
        redirectType: "both",
        redirectOnlyInIncognito: privateOnly,
      })
      const root = "https://invidious.example"
      const preferred = "https://preferred.example/mirror"
      const thumbnail = "/vi/example/default.jpg"
      const query = "?sqp=a%20b&rs=2&other=si%3Duntouched"

      for (const instances of [[root, preferred], [preferred], [root]]) {
        options.invidious = instances
        options.priorityInstances = { invidious: preferred }
        const destination = instances.includes(preferred) ? preferred : root
        const drafts = rules.imageRules(bundledConfig, options, { privateOnly })
        const supported = await rules.supportedRules(drafts)
        expect(supported).toEqual(drafts)

        function rewrite(source: string) {
          const steps: string[] = []
          for (let index = 0; index < 3; index++) {
            const rule = supported
              .filter(({ condition }) => condition.regexFilter && new RegExp(condition.regexFilter).test(source))
              .sort((left, right) => (right.priority ?? 1) - (left.priority ?? 1))[0]
            const redirect = rule?.action.redirect
            if (!redirect) break
            if (redirect.transform) {
              const url = new URL(source)
              const { scheme, host, port, queryTransform } = redirect.transform
              if (scheme) url.protocol = scheme
              if (host) url.hostname = host
              if (port !== undefined) url.port = port
              if (queryTransform?.removeParams?.length) {
                url.search = url.search
                  .slice(1)
                  .split("&")
                  .filter(part => !queryTransform.removeParams?.includes(part.split("=", 1)[0]))
                  .join("&")
              }
              source = url.href
            } else if (redirect.regexSubstitution && rule.condition.regexFilter) {
              const captures = new RegExp(rule.condition.regexFilter).exec(source)
              source = redirect.regexSubstitution.replace(/\\(\d)/g, (_, group) => captures?.[group] ?? "")
            }
            steps.push(source)
          }
          return steps
        }

        for (const host of ["https://i.ytimg.com", "https://s.ytimg.com", "https://img.youtube.com"]) {
          expect(rewrite(host + thumbnail + query)).toEqual([destination + thumbnail + query])
          expect(rewrite(`${host}${thumbnail}?si=one&sqp=a%20b&si=two&rs=2&other=si%3Duntouched#picture`)).toEqual([
            ...(destination === preferred ? [host + thumbnail + query + "#picture"] : []),
            destination + thumbnail + query + "#picture",
          ])
          expect(rewrite(`${host}${thumbnail}?si`).at(-1)).toBe(destination + thumbnail)
        }
      }
    }
  )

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

  test("rejects an older pin when the same instance was removed and re-added", async () => {
    const { editSettingList, readSettings } = await import("../src/assets/javascripts/settings.ts")
    const instance = "https://pin.example"
    await changeOptions(options => {
      options.redlib = [instance]
    })
    const set = mockChrome.storage.local.set
    const writing = Promise.withResolvers<void>()
    const proceed = Promise.withResolvers<void>()
    mockChrome.storage.local.set = async values => {
      if (Object.keys(values).some(key => key.endsWith("/priorityInstances/redlib"))) {
        writing.resolve()
        await proceed.promise
      }
      await set(values)
    }
    const saved = optionsRequest({
      message: "saveRuleSetting",
      section: "priorityInstances",
      field: "redlib",
      value: instance,
    })
    try {
      await writing.promise
      await editSettingList("redlib", () => [])
      await editSettingList("redlib", () => [instance])
      proceed.resolve()
      expect((await saved).valid).toBe(false)
      expect((await readSettings())?.priorityInstances?.redlib).toBeNull()
    } finally {
      proceed.resolve()
      await saved
      mockChrome.storage.local.set = set
    }
    expect(
      (
        await optionsRequest({
          message: "saveRuleSetting",
          section: "priorityInstances",
          field: "redlib",
          value: instance,
        })
      ).valid
    ).toBe(true)
    expect((await readSettings())?.priorityInstances?.redlib).toBe(instance)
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

  test("ignores a blank legacy regex and rejects invalid new regex exceptions", async () => {
    await changeOptions(options => {
      options.exceptions.regex = [""]
    })
    for (const value of ["", "["]) {
      expect((await optionsRequest({ message: "addException", field: "regex", value })).error).toBe(
        "invalidExceptionRegex"
      )
    }
    expect(await optionsRequest({ message: "getExceptionCoverage" })).toEqual({
      navigationOnly: [],
      navigationOnlyUrls: [],
      unavailableUrls: [],
    })
    expect(await route(source)).toEqual({ url: "https://invidious.example/watch?v=example" })
  })

  test("identifies regex and exact URL exceptions with page-only browser coverage", async () => {
    const { editSettingList, readSettings } = await import("../src/assets/javascripts/settings.ts")
    const pageOnly = "(?<=https://)i\\.ytimg\\.com/"
    const native = "^https://www\\.youtube\\.com/"
    for (const value of [pageOnly, native]) {
      expect((await optionsRequest({ message: "addException", field: "regex", value })).valid).toBe(true)
    }
    const rejected = "https://i.ytimg.com/vi/example/0.jpg?q=*"
    const literal = "https://example.net/example"
    const fragment = literal + "#section"
    const emptyFragment = literal + "#"
    rejectRegex = regex => regex === rules.exactUrlFilter(rejected).regexFilter
    try {
      expect((await optionsRequest({ message: "addException", field: "url", value: rejected })).error).toBe(
        "mv3RulesError"
      )
      expect((await readSettings())?.exceptions.url).not.toContain(rejected)
      // Existing settings can contain an exception from a browser with a different regex limit.
      await editSettingList("exceptions", current => [...current, rejected], "url")
      for (const value of [literal, fragment, emptyFragment]) {
        expect((await optionsRequest({ message: "addException", field: "url", value })).valid).toBe(true)
      }
      expect(await optionsRequest({ message: "getExceptionCoverage" })).toEqual({
        navigationOnly: [pageOnly],
        navigationOnlyUrls: [fragment, emptyFragment],
        unavailableUrls: [rejected],
      })
      const saved = (await readSettings())!
      expect(services.isException("https://i.ytimg.com/vi/example/0.jpg", saved)).toBe(true)
      expect(services.isException(rejected, saved)).toBe(true)
      const installed = (await dynamic.get()).filter(rule => rule.priority === rules.priority.exception)
      expect(installed.flatMap(rule => rule.condition.regexFilter ?? [])).toEqual([native, native])
    } finally {
      rejectRegex = undefined
    }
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
          { id, url: `${extension}/pages/messages/index.html`, tab: { id: tabId, incognito: false } },
          resolve
        )
      )
    expect(await retry(probed)).toEqual({ url: `${probed}/watch?v=example` })
    expect(await retry("https://unsaved.example")).toEqual({})
    expect(await retry(probed, "piped")).toEqual({})
    expect(await route(source)).toEqual({ url: `${other}/watch?v=example` })
    expect((await optionsRequest({ message: "addException", field: "url", value: source })).valid).toBe(true)
    expect(await retry(probed)).toEqual({ url: source })
  })

  test("saves a message-page Auto Pick only for the current settings and redirect route", async () => {
    const { getSettingsGeneration, readSettings } = await import("../src/assets/javascripts/settings.ts")
    const instance = "https://probed.example"
    const profile = { ...navigationProfile, invidious: [], fetchInstances: "github" }
    const retry = (generation?: string) =>
      new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit(
          {
            message: "retryNavigation",
            url: source,
            picked: { frontend: "invidious", instance, context: { generation, source: "github" } },
          },
          { id, url: `${extension}/pages/messages/index.html`, tab: { id: tabId, incognito: false } },
          resolve
        )
      )

    await replaceTestSettings(profile)
    const previous = await getSettingsGeneration()
    await replaceTestSettings(profile)
    const current = await getSettingsGeneration()
    expect(await retry(previous)).toEqual({})
    expect((await readSettings())?.invidious).toEqual([])

    await changeOptions(options => {
      options.fetchInstances = "codeberg"
    })
    expect(await retry(current)).toEqual({})
    expect((await readSettings())?.invidious).toEqual([])

    await changeOptions(options => {
      options.fetchInstances = "github"
      serviceSettings(options, "youtube").frontend = "piped"
    })
    expect(await retry(current)).toEqual({})
    expect((await readSettings())?.invidious).toEqual([])

    await changeOptions(options => {
      serviceSettings(options, "youtube").frontend = "invidious"
    })
    expect(await retry(current)).toEqual({ url: `${instance}/watch?v=example` })
    expect((await readSettings())?.invidious).toEqual([instance])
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

  test("validates concurrent exception additions against the combined rule budget", async () => {
    const { readSettings } = await import("../src/assets/javascripts/settings.ts")
    const dnr = mockChrome.declarativeNetRequest
    await changeOptions(options => {
      options.exceptions.url = ["https://example.net/"]
    })
    await ruleStatus()
    const activeRegexes = (await dynamic.get()).filter(rule => !!rule.condition.regexFilter).length
    Object.assign(dnr, { MAX_NUMBER_OF_REGEX_RULES: activeRegexes + 2 })
    const add = (value: string) => optionsRequest({ message: "addException", field: "regex", value })
    try {
      const first = "example\\.com/first"
      const second = "example\\.com/second"
      const [accepted, rejected] = await Promise.all([add(first), add(second)])
      expect(accepted.valid).toBe(true)
      expect(rejected.error).toContain("regular-expression rules")
      expect((await readSettings())?.exceptions.regex).toEqual([first])
      expect((await ruleStatus())?.youtube).toBe("active")
    } finally {
      Reflect.deleteProperty(dnr, "MAX_NUMBER_OF_REGEX_RULES")
      await replaceTestSettings(navigationProfile)
      await ruleStatus()
    }
  })

  test("rejects rule-growing enable and frontend edits before changing saved settings", async () => {
    const { readSettings } = await import("../src/assets/javascripts/settings.ts")
    const dnr = mockChrome.declarativeNetRequest
    await changeOptions(options => {
      serviceSettings(options, "youtube").frontend = "piped"
      serviceSettings(options, "reddit").enabled = false
      options.piped = []
    })
    await ruleStatus()
    const installed = await dynamic.get()
    const regexes = installed.filter(rule => rule.condition.regexFilter).length
    Object.assign(dnr, { MAX_NUMBER_OF_REGEX_RULES: regexes })
    try {
      const changes = [
        { section: "reddit", field: "enabled", value: true },
        { section: "youtube", field: "frontend", value: "invidious" },
      ]
      for (const change of changes) {
        const reply = await optionsRequest({ message: "saveRuleSetting", ...change })
        expect(reply.error).toContain("regular-expression rules")
      }
      const saved = (await readSettings())!
      expect(serviceSettings(saved, "reddit").enabled).toBe(false)
      expect(serviceSettings(saved, "youtube").frontend).toBe("piped")
      expect(await dynamic.get()).toEqual(installed)
    } finally {
      Reflect.deleteProperty(dnr, "MAX_NUMBER_OF_REGEX_RULES")
      await replaceTestSettings(navigationProfile)
      await ruleStatus()
    }
  })

  test("validates the first eligible media instance before saving", async () => {
    const { readSettings } = await import("../src/assets/javascripts/settings.ts")
    const dnr = mockChrome.declarativeNetRequest
    await changeOptions(options => {
      options.invidious = []
    })
    await ruleStatus()
    const installed = await dynamic.get()
    const regexes = installed.filter(rule => rule.condition.regexFilter).length
    const instance = "https://invidious.example"
    const add = () => optionsRequest({ message: "editInstances", frontend: "invidious", add: [instance], remove: [] })
    Object.assign(dnr, { MAX_NUMBER_OF_REGEX_RULES: regexes })
    try {
      expect((await add()).error).toContain("regular-expression rules")
      expect((await readSettings())?.invidious).toEqual([])
      expect(await dynamic.get()).toEqual(installed)
      Reflect.deleteProperty(dnr, "MAX_NUMBER_OF_REGEX_RULES")
      expect((await add()).valid).toBe(true)
      expect((await readSettings())?.invidious).toEqual([instance])
      await ruleStatus()
      expect((await dynamic.get()).length).toBeGreaterThan(installed.length)
    } finally {
      Reflect.deleteProperty(dnr, "MAX_NUMBER_OF_REGEX_RULES")
      await replaceTestSettings(navigationProfile)
      await ruleStatus()
    }
  })

  test("rejects excess exceptions when separate workers validate the same starting settings", async () => {
    const { readSettings } = await import("../src/assets/javascripts/settings.ts")
    const dnr = mockChrome.declarativeNetRequest
    await changeOptions(options => {
      options.exceptions.url = ["https://example.net/"]
    })
    await ruleStatus()
    const activeRegexes = (await dynamic.get()).filter(rule => !!rule.condition.regexFilter).length
    Object.assign(dnr, { MAX_NUMBER_OF_REGEX_RULES: activeRegexes + 2 })
    const stored = mockChrome.storage.local.set
    const bothWriting = Promise.withResolvers<void>()
    let stagedEdits = 0
    mockChrome.storage.local.set = async values => {
      if (Object.entries(values).some(([key, value]) => key.startsWith("settings-pending/") && value !== null)) {
        if (++stagedEdits === 2) bothWriting.resolve()
        await bothWriting.promise
      }
      await stored(values)
    }
    try {
      const worker = await startIsolatedWorker(true)
      const regular = "example\\.com/regular"
      const privateOnly = "example\\.com/private"
      const privateChange = new Promise<NavigationReply>(resolve =>
        worker.message.emit(
          { message: "addException", field: "regex", value: privateOnly },
          { id, url: `${extension}/pages/options/index.html` },
          resolve
        )
      )
      const replies = await Promise.all([
        optionsRequest({ message: "addException", field: "regex", value: regular }),
        privateChange,
      ])
      const saved = (await readSettings())?.exceptions.regex
      expect(stagedEdits).toBe(2)
      expect(replies.some(reply => reply.error?.includes("regular-expression rules"))).toBe(true)
      expect(saved).toEqual([regular, privateOnly].filter((_, index) => replies[index].valid))
      expect((await ruleStatus())?.youtube).toBe("active")
    } finally {
      bothWriting.resolve()
      mockChrome.storage.local.set = stored
      Reflect.deleteProperty(dnr, "MAX_NUMBER_OF_REGEX_RULES")
      await replaceTestSettings(navigationProfile)
      await ruleStatus()
    }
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
      for (const params of [
        "avoid=tolls,ferries",
        "origin_place_id=OriginId",
        "destination_place_id=DestinationId",
        "waypoint_place_ids=WaypointId",
        "dir_action=navigate",
      ]) {
        const unsupported = new URL(`${url.href}&${params}`)
        expect(await services.redirectAsync(unsupported, "main_frame", null, null, false, true)).toBeUndefined()
      }
      for (const suffix of ["", "/", "/@47.6,-122.3,11z", "/data=!4m2!4m1!3e0"]) {
        const path = new URL(`https://www.google.com/maps/dir/47.6062,-122.3321/47.6205,-122.3493${suffix}`)
        const destination = await services.redirectAsync(path, "main_frame", null, null, false, true)
        expect(new URL(destination ?? "").searchParams.get("route")).toBe("47.6062,-122.3321;47.6205,-122.3493")
      }
      const multiStop = new URL("https://www.google.com/maps/dir/47.6,-122.3/47.2,-122.4/45.5,-122.6")
      expect(await services.redirectAsync(multiStop, "main_frame", null, null, false, true)).toBeUndefined()
      const transit = new URL(
        "https://www.google.com/maps/dir/?api=1&origin=London&destination=Westminster&travelmode=transit"
      )
      expect(await services.redirectAsync(transit, "main_frame", null, null, false, true)).toBeUndefined()
      expect(lookups).toBe(0)
    } finally {
      globalThis.fetch = previousFetch
    }
  })

  test("keeps travel modes and preserves directions with unsupported saved routing data", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    serviceSettings(options, "maps").enabled = true
    const base = "https://www.google.com/maps/dir/47.07582,15.4638934/47.0933959,15.5535964/@47.08,15.5,12z"
    const redirect = (suffix: string) =>
      services.redirect(new URL(base + suffix), "main_frame", null, null, false, false, options, bundledConfig)

    for (const [suffix, engine] of [
      ["/data=!4m2!4m1!3e0", "fossgis_osrm_car"],
      ["/data=!4m2!4m1!3e1", "fossgis_osrm_bike"],
      ["/data=%214m2%214m1%213e2", "fossgis_osrm_foot"],
      ["?data=%213e2", "fossgis_osrm_foot"],
      [
        "/data=!3m1!4b1!4m10!4m9!1m3!2m2!1d15.4638934!2d47.07582!1m3!2m2!1d15.5535964!2d47.0933959!3e2",
        "fossgis_osrm_foot",
      ],
      [
        "/data=!3m1!4b1!4m14!4m13!1m5!1m1!1sStartId!2m2!1d15.4638934!2d47.07582!1m5!1m1!1sEndId!2m2!1d15.5535964!2d47.0933959!3e1",
        "fossgis_osrm_bike",
      ],
    ]) {
      const destination = new URL((await redirect(suffix))!)
      expect(destination.searchParams.get("engine")).toBe(engine)
      expect(destination.searchParams.get("route")).toBe("47.07582,15.4638934;47.0933959,15.5535964")
    }
    for (const suffix of [
      "/data=!4m2!4m1!3e3",
      "/data=!4m2!4m1!3e9",
      "/data=!4m2",
      "/data=!4m2!4m1!3e2?travelmode=driving",
      "/data=!3m1!1e3!4m2!4m1!3e1",
      "/data=!4m6!4m5!1m3!2m2!1d16!2d47.07582!3e2",
      "/data=!4m14!4m13!1m10!3m4!1m2!1d15.4655985!2d47.0762128!3sViaA!3m4!1m2!1d15.487634!2d47.0775496!3sViaB!1m0!3e1",
    ]) {
      expect(await redirect(suffix)).toBeUndefined()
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
      const directions = "https://www.google.com/maps/dir/?origin=London&destination=Westminster"
      for (const frontend of ["osm", "geo"]) {
        maps.frontend = frontend
        expect(await redirect(directions)).toBeUndefined()
        expect(await redirect(directions)).toBeUndefined()
      }
      expect(await redirect("https://www.google.com/maps/place/Westminster")).toBeUndefined()
      expect(lookups).toBe(0)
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

  test("keeps a shared iframe allowance until both frames finish resuming", async () => {
    const original = "https://www.youtube-nocookie.com/embed/shared"
    const fallback = "https://publisher.example/embed/fallback"
    const allowances = async () =>
      (await session.get()).filter(
        rule => rule.priority === rules.priority.resume && rule.condition.tabIds?.includes(tabId)
      )
    await changeOptions(options => {
      options.invidious = []
    })
    expect(await route(original, { frameId: 7 })).toEqual({ url: original })
    const shared = await allowances()
    expect(shared).toHaveLength(1)
    expect(await route(original, { frameId: 8 })).toEqual({ url: original })
    expect(await allowances()).toEqual(shared)

    extensionEvents.committed.emit({ tabId, frameId: 7, url: original })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(await allowances()).toHaveLength(1)

    extensionEvents.failed.emit({ tabId, frameId: 9, url: original })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(await allowances()).toHaveLength(1)

    extensionEvents.beforeRedirect.emit({ tabId, frameId: 8, parentFrameId: 0, url: original, redirectUrl: fallback })
    await until(async () => !(await allowances()).length)
  })

  test("keeps a shared iframe allowance through a worker restart", async () => {
    const original = "https://www.youtube-nocookie.com/embed/shared"
    const targetTab = 718
    await changeOptions(options => {
      options.invidious = []
    })
    try {
      for (const frameId of [7, 8]) {
        expect(await route(original, { frameId, requestTabId: targetTab })).toEqual({ url: original })
      }
      const shared = (await session.get()).filter(
        rule => rule.priority === rules.priority.resume && rule.condition.tabIds?.includes(targetTab)
      )
      expect(shared).toHaveLength(1)
      const restartedSession = ruleStore()
      await restartedSession.update({ addRules: shared })
      const restart = () =>
        startIsolatedWorker(false, {
          ...mockChrome.declarativeNetRequest,
          getSessionRules: restartedSession.get,
          updateSessionRules: restartedSession.update,
        })
      const worker = await restart()
      worker.failed.emit({ tabId: targetTab, frameId: 7, url: original })
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(await restartedSession.get()).toEqual(shared)

      const afterFailure = await restart()
      afterFailure.failed.emit({ tabId: targetTab, frameId: 8, url: original })
      await until(async () => !(await restartedSession.get()).length)
    } finally {
      extensionEvents.removed.emit(targetTab)
      await ruleStatus()
    }
  })

  test("retires a superseded iframe allowance even if saving its owners is still in progress", async () => {
    const targetTab = 719
    const original = "https://www.youtube-nocookie.com/embed/replaced"
    const replacement = "https://www.youtube-nocookie.com/embed/replacement"
    const writing = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const save = mockChrome.storage.session.set
    await changeOptions(options => {
      options.invidious = []
    })
    mockChrome.storage.session.set = async values => {
      if (Object.hasOwn(values, `resumeOwners/${targetTab}`)) {
        writing.resolve()
        await finish.promise
      }
      await save(values)
    }
    const first = route(original, { frameId: 7, requestTabId: targetTab })
    try {
      await writing.promise
      const second = route(replacement, { frameId: 7, requestTabId: targetTab })
      finish.resolve()
      expect(await first).toEqual({})
      expect(await second).toEqual({ url: replacement })
      const remaining = (await session.get()).filter(rule => rule.condition.tabIds?.includes(targetTab))
      expect(remaining.map(rule => rule.condition.urlFilter)).toEqual([`|${replacement}|`])
    } finally {
      finish.resolve()
      await first
      mockChrome.storage.session.set = save
      extensionEvents.removed.emit(targetTab)
      await ruleStatus()
    }
  })

  test("releases an iframe's allowance when it commits a different page", async () => {
    const original = "https://www.youtube-nocookie.com/embed/replaced"
    const replacement = "https://publisher.example/embed/replacement"
    const getFrame = mockChrome.webNavigation.getFrame
    const allowances = async () =>
      (await session.get()).filter(
        rule => rule.priority === rules.priority.resume && rule.condition.tabIds?.includes(tabId)
      )
    await changeOptions(options => {
      options.invidious = []
    })
    try {
      expect(await route(original, { frameId: 7 })).toEqual({ url: original })
      expect(await route(original, { frameId: 8 })).toEqual({ url: original })
      mockChrome.webNavigation.getFrame = async frame => (frame.frameId === 7 ? { url: replacement } : getFrame(frame))
      extensionEvents.committed.emit({ tabId, frameId: 7, url: replacement })
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(await allowances()).toHaveLength(1)
      extensionEvents.committed.emit({ tabId, frameId: 8, url: original })
      await until(async () => !(await allowances()).length)
    } finally {
      mockChrome.webNavigation.getFrame = getFrame
    }
  })

  test("releases detached iframe allowances only after a live top-level commit", async () => {
    const original = "https://www.youtube-nocookie.com/embed/detached"
    const replacement = "https://publisher.example/new-page"
    const getAllFrames = mockChrome.webNavigation.getAllFrames
    const allowances = async () =>
      (await session.get()).filter(
        rule => rule.priority === rules.priority.resume && rule.condition.tabIds?.includes(tabId)
      )
    await changeOptions(options => {
      options.invidious = []
    })
    try {
      expect(await route(original, { frameId: 7 })).toEqual({ url: original })
      mockChrome.webNavigation.getAllFrames = async () => [{ frameId: 0, url: "https://publisher.example/current" }]
      extensionEvents.committed.emit({ tabId, frameId: 0, url: replacement })
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(await allowances()).toHaveLength(1)

      mockChrome.webNavigation.getAllFrames = async () => [{ frameId: 0, url: replacement }]
      extensionEvents.committed.emit({ tabId, frameId: 0, url: replacement })
      await until(async () => !(await allowances()).length)
    } finally {
      mockChrome.webNavigation.getAllFrames = getAllFrames
    }
  })

  test("resumes exact fragment exceptions with or without a fragment in the request URL", async () => {
    const paths = [
      "https://www.youtube.com/embed/fragment",
      "https://www.youtube-nocookie.com/embed/fragment?list=*",
      "https://www.youtube.com/embed/empty",
    ]
    const originals = [paths[0] + "#chapter", paths[1] + "#chapter", paths[2] + "#"]
    const allowances = async () => (await session.get()).filter(rule => rule.priority === rules.priority.resume)
    const matches = (rule: Rule, url: string) => {
      const { regexFilter, urlFilter } = rule.condition
      if (regexFilter) return new RegExp(regexFilter).test(url)
      return urlFilter?.endsWith("|") ? urlFilter === `|${url}|` : url.startsWith(urlFilter?.slice(1) ?? "|")
    }
    await changeOptions(options => {
      options.exceptions.url = originals
    })
    try {
      for (const [index, original] of originals.entries()) {
        const networkUrl = paths[index]
        const frameId = index + 7
        const result =
          index === 0
            ? await route(original, { frameId })
            : await route(networkUrl, { frameId, routerFragment: original.slice(networkUrl.length) })
        expect(result).toEqual({ url: original })
        const active = await allowances()
        expect(active.some(rule => matches(rule, original))).toBe(true)
        expect(active.some(rule => matches(rule, networkUrl))).toBe(true)
        expect(active.some(rule => matches(rule, networkUrl + "more#chapter"))).toBe(false)
        extensionEvents.committed.emit({ tabId, frameId, url: networkUrl })
        await until(async () => !(await allowances()).length)
      }
    } finally {
      await changeOptions(options => {
        options.exceptions.url = []
      })
    }
  })

  test.each([0, 4])("honors a navigation-only exception on ancestor frame %s", async exceptedFrame => {
    const frames = [
      { frameId: 0, parentFrameId: -1, url: "https://publisher.example/article#section" },
      { frameId: 4, parentFrameId: 0, url: "https://widgets.example/wrapper#section" },
      { frameId: 5, parentFrameId: 4, url: "https://widgets.example/nested" },
      { frameId: 6, parentFrameId: 0, url: "https://widgets.example/sibling" },
    ]
    const original = "https://www.youtube-nocookie.com/embed/abcdefghijk"
    const destination = "https://invidious.example/embed/abcdefghijk?autoplay=0"
    const getFrame = mockChrome.webNavigation.getFrame
    const getAllFrames = mockChrome.webNavigation.getAllFrames
    mockChrome.webNavigation.getFrame = async frame =>
      frames.find(({ frameId }) => frameId === frame.frameId) ?? getFrame(frame)
    mockChrome.webNavigation.getAllFrames = async () => frames
    try {
      const root = exceptedFrame === 0
      const [field, excepted] = root
        ? (["url", frames[0].url] as const)
        : (["regex", "(?<=https://)widgets\\.example/wrapper#section$"] as const)
      await changeOptions(options => {
        options.exceptions[field] = [excepted]
      })
      expect(await optionsRequest({ message: "getExceptionCoverage" })).toMatchObject({
        [root ? "navigationOnlyUrls" : "navigationOnly"]: [excepted],
      })
      expect(await route(original, { frameId: 7, parentFrameId: 5 })).toEqual({ url: original })
      const sibling = original.replace("abcdefghijk", "lmnopqrstuv")
      expect(await route(sibling, { frameId: 8, parentFrameId: 6 })).toEqual({
        url: root ? sibling : destination.replace("abcdefghijk", "lmnopqrstuv"),
      })
    } finally {
      mockChrome.webNavigation.getFrame = getFrame
      mockChrome.webNavigation.getAllFrames = getAllFrames
    }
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
    for (const suffix of ["?center=51.5072,-0.1276&zoom=12", "/@51.5072,-0.1276,12z", "/@51.5072%2C-0.1276%2C12z"]) {
      const source = new URL("https://www.google.com/maps" + suffix)
      maps.frontend = "osm"
      const osm = await services.redirect(source, "main_frame", null, null, false, false, options, bundledConfig)
      expect(new URL(osm ?? "").hash).toBe("#map=12/51.5072/-0.1276")
      maps.frontend = "geo"
      expect(await services.redirect(source, "main_frame", null, null, false, false, options, bundledConfig)).toBe(
        "geo:51.5072,-0.1276?z=12"
      )
    }
    const coordinateSearch = new URL("https://www.google.com/maps/search/?api=1&query=51.5072%2C-0.1276")
    expect(
      await services.redirect(coordinateSearch, "main_frame", null, null, false, false, options, bundledConfig)
    ).toBe("geo:51.5072,-0.1276?z=15")
    const directions = new URL("https://www.google.com/maps/dir/?api=1&origin=51.5,-0.12&destination=51.51,-0.13")
    expect(
      await services.redirect(directions, "main_frame", null, null, false, false, options, bundledConfig)
    ).toBeUndefined()
  })

  test("unwraps Google Maps consent URLs without intercepting other consent links", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    const maps = serviceSettings(options, "maps")
    maps.enabled = true
    maps.frontend = "geo"
    const wrap = (continuation: string) => {
      const url = new URL("https://consent.google.com/m")
      url.searchParams.set("hl", "en")
      url.searchParams.set("continue", continuation)
      return url
    }
    const resolve = (url: URL) => services.redirect(url, "main_frame", null, null, false, false, options, bundledConfig)
    const targets = rules.navigationRules(bundledConfig, options)
    const intercepted = (url: URL) =>
      targets.some(rule => rule.condition.regexFilter && new RegExp(rule.condition.regexFilter).test(url.href))
    const map = wrap("https://maps.google.com/?q=51.5072%2C-0.1276%20%28London%29")
    expect(intercepted(map)).toBe(true)
    expect(await resolve(map)).toBe("geo:51.5072,-0.1276?z=15")
    expect(await resolve(wrap("https://maps.google.com/?ll=99,0"))).toBeNull()
    for (const url of [
      wrap("https://maps.google.com.example/?q=51.5072,-0.1276"),
      wrap("https://maps.google.com%/"),
      wrap("https://www.google.com/search?q=maps.google.com"),
      wrap("https://example.org/map?next=https://maps.google.com/"),
      wrap("https://google.com/mapsdocs"),
    ]) {
      expect(intercepted(url)).toBe(false)
      expect(await resolve(url)).toBeUndefined()
    }
    maps.frontend = "osm"
    const centre = wrap("https://www.google.com/maps?center=51.5072,-0.1276&zoom=12")
    expect(intercepted(centre)).toBe(true)
    expect((await resolve(centre))?.endsWith("#map=12/51.5072/-0.1276")).toBe(true)
    expect(
      await resolve(new URL("https://consent.google.com/m?continue=https://maps.google.co.uk/?ll=51.5,-0.12"))
    ).toBe("https://www.openstreetmap.org/search?query=51.5%2C-0.12")
  })

  test("preserves Google Maps links to specific places, panoramas, and shortlists", async () => {
    await changeOptions(options => {
      Object.assign(serviceSettings(options, "maps"), { enabled: true, frontend: "osm", redirectType: "both" })
    })
    await ruleStatus()
    for (const path of [
      "/search/?api=1&query=starbucks&query_place_id=PlaceId",
      "/@?api=1&map_action=pano&viewpoint=48.85,2.29",
      "/@?api=1&map_action=pano&pano=PanoId",
      "/@?api=1&map_action=shortlist&place_ids=PlaceId",
      "/@?api=1&map_action=map&center=48.85,2.29&basemap=satellite",
      "/@?api=1&map_action=map&center=48.85,2.29&layer=transit",
      "/@42.237882,-8.7146034,3a,75y,255.45h,90.51t/",
      "/@-32.9546526,151.6396797,48499m/data=!3m1!1e3",
      "/place/Newcastle/@-32.9546526,151.6396797/data=%213m1%211e3",
    ]) {
      const url = `https://www.google.com/maps${path}`
      expect(await route(url)).toEqual({ url })
    }
    const embed = "https://www.google.com/maps/embed/v1/streetview?center=51.5,-0.12"
    expect(await route(embed, { frameId: 17 })).toEqual({ url: embed })
    const search = await route("https://www.google.com/maps/search/?api=1&query=starbucks")
    expect(new URL(search.url ?? "").searchParams.get("query")).toBe("starbucks")
    const place = await route("https://www.google.com/maps/place/embed+lab/@48.85,2.35,12z")
    expect(new URL(place.url ?? "").searchParams.get("query")).toBe("embed lab")
  })

  test("offers an instance only for supported map links and rejects saving a pick for an unsupported route", async () => {
    const { getSettingsGeneration, readSettings } = await import("../src/assets/javascripts/settings.ts")
    await changeOptions(options => {
      Object.assign(serviceSettings(options, "maps"), { enabled: true, frontend: "osm" })
      options.osm = []
      options.fetchInstances = "github"
    })
    const directions = "https://www.google.com/maps/dir/?api=1&origin=London&destination=Westminster"
    expect(await route(directions)).toEqual({ url: directions })

    const view = "https://www.google.com/maps/@?api=1&map_action=map&center=48.85,2.29"
    const message = new URL((await route(view)).url ?? "")
    expect(message.searchParams.get("message")).toBe("no_instance")
    expect(message.searchParams.get("url")).toBe(view)

    const generation = await getSettingsGeneration()
    const picked = await new Promise<NavigationReply>(resolve =>
      extensionEvents.message.emit(
        {
          message: "retryNavigation",
          url: directions,
          picked: {
            frontend: "osm",
            instance: "https://osm.example",
            context: { generation, source: "github" },
          },
        },
        { id, url: `${extension}/pages/messages/index.html`, tab: { id: tabId, incognito: false } },
        resolve
      )
    )
    expect(picked).toEqual({})
    expect((await readSettings())?.osm).toEqual([])
  })

  test("honors Maps frame preferences in generated rules and the navigation router", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    const maps = serviceSettings(options, "maps")
    maps.enabled = true
    const embed = new URL("https://www.google.com/maps/embed/v1/view?center=51.5,-0.12&zoom=13")
    const main = new URL("https://www.google.com/maps?center=51.5,-0.12&zoom=13")
    const publisher = new URL("https://publisher.example")
    function routes(url: URL, type: "main_frame" | "sub_frame") {
      return rules
        .navigationRules(bundledConfig, options)
        .some(
          rule =>
            rule.condition.resourceTypes?.some(resource => resource === type) &&
            rule.condition.regexFilter &&
            new RegExp(rule.condition.regexFilter).test(url.href)
        )
    }
    function redirect(url: URL, type: "main_frame" | "sub_frame") {
      return services.redirect(url, type, null, publisher, false, false, options, bundledConfig)
    }

    expect(routes(main, "main_frame")).toBe(true)
    expect(routes(embed, "sub_frame")).toBe(false)
    expect(await redirect(embed, "sub_frame")).toBeUndefined()
    maps.redirectType = "both"
    expect(routes(embed, "sub_frame")).toBe(true)
    expect(new URL((await redirect(embed, "sub_frame")) ?? "").pathname).toBe("/export/embed.html")
    maps.redirectType = "sub_frame"
    expect(routes(main, "main_frame")).toBe(false)
    expect(await redirect(main, "main_frame")).toBeUndefined()
    maps.frontend = "geo"
    maps.redirectType = "both"
    expect(routes(embed, "sub_frame")).toBe(false)
    expect(await redirect(embed, "sub_frame")).toBeUndefined()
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
    const pin = new URL((await redirect("/place?coordinate=51.5,-0.12&name=Pin&z=14")) ?? "")
    expect(pin.hash).toBe("#map=14/51.5/-0.12")
    expect(Object.fromEntries(pin.searchParams)).toEqual({ mlat: "51.5", mlon: "-0.12" })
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

  test("keeps Apple Maps links that require an unsupported view, place, or route", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    const maps = serviceSettings(options, "maps")
    maps.enabled = true
    const redirect = (path: string, type: "main_frame" | "sub_frame" = "main_frame") =>
      services.redirect(
        new URL(`https://maps.apple.com${path}`),
        type,
        null,
        null,
        false,
        false,
        options,
        bundledConfig
      )

    for (const frontend of ["osm", "cartes", "wikimapia", "geo"]) {
      maps.frontend = frontend
      for (const path of [
        "/frame?center=51.5,-0.12&map=satellite",
        "/frame?center=51.5,-0.12&mode=follow",
        "/frame?center=51.5,-0.12&heading=180&pitch=15&distance=10000",
        "/frame?center=51.5,-0.12&distance=10000",
        "/frame?center=51.5,-0.12&span=0.05,0.05",
        "/search?query=Museum&center=51.5,-0.12&span=0.05,0.05",
        "/place?coordinate=51.5,-0.12&place-id=I521E602783BA9605",
        "/?ll=51.5,-0.12&t=k",
      ]) {
        expect(await redirect(path)).toBeUndefined()
      }
    }

    maps.frontend = "osm"
    maps.redirectType = "both"
    expect(await redirect("/frame?center=51.5,-0.12&map=hybrid", "sub_frame")).toBeUndefined()
    for (const key of ["source-place-id", "destination-place-id", "waypoint-place-id", "transit-preferences"]) {
      expect(
        await redirect(`/directions?source=51.5,-0.12&destination=51.51,-0.13&mode=walking&${key}=example`)
      ).toBeUndefined()
    }
    expect(new URL((await redirect("/frame?center=51.5,-0.12&map=explore&mode=none&heading=0&pitch=0"))!).hash).toBe(
      "#map=17/51.5/-0.12"
    )
  })

  test("round-trips Fandom searches without modifying the instance URL", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    const fandom = serviceSettings(options, "fandom")
    fandom.enabled = true
    const original = new URL("https://comics.fandom.com/wiki/Special:Search?query=two+words#results")
    const central = new URL("https://www.fandom.com/wiki/w:c:comics:Special:Search?query=two+words#results")
    for (const frontend of ["breezeWiki", "phantom"]) {
      fandom.frontend = frontend
      const instance = "https://wiki.example/wiki"
      options[frontend] = [instance]
      for (const source of [original, central]) {
        const result = await services.redirect(source, "main_frame", null, null, false, false, options, bundledConfig)
        expect(result).toBe(`${instance}/comics/search?q=two+words#results`)
        expect(services.tabActions(new URL(result!), options, bundledConfig).original).toBe(original.href)
      }
    }
  })

  test("uses OpenStreetMap's embed endpoint for Apple Maps frames", async () => {
    await changeOptions(options => {
      Object.assign(serviceSettings(options, "maps"), { enabled: true, redirectType: "both", frontend: "osm" })
    })
    await ruleStatus()
    const previousFetch = globalThis.fetch
    let requests = 0
    globalThis.fetch = Object.assign(
      async () => {
        requests++
        return Response.json([])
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
      const address = await openFrame("address=Science+Museum")
      expect(address.href).toBe("https://maps.apple.com/frame?address=Science+Museum")
      expect(requests).toBe(0)
    } finally {
      globalThis.fetch = previousFetch
    }
  })

  test("preserves Google Maps embeds whose directions or position cannot be rewritten", async () => {
    await changeOptions(options => {
      Object.assign(serviceSettings(options, "maps"), { enabled: true, redirectType: "both", frontend: "osm" })
    })
    await ruleStatus()
    for (const url of [
      "https://www.google.com/maps/embed/v1/directions?origin=London&destination=Westminster",
      "https://www.google.com/maps/embed/v1/place?q=Westminster",
      "https://www.google.com/maps/embed/v1/view?center=51.5,-0.12&maptype=satellite",
      "https://www.google.com/maps/embed?pb=opaque",
    ]) {
      expect(await route(url, { frameId: 13 })).toEqual({ url })
    }
    const view = await route("https://www.google.com/maps/embed/v1/view?center=51.5,-0.12&zoom=13", { frameId: 14 })
    const map = new URL(view.url ?? "")
    expect(map.origin).toBe("https://www.openstreetmap.org")
    expect(map.pathname).toBe("/export/embed.html")
    expect(map.searchParams.has("bbox")).toBe(true)
    const marker = await route("https://www.google.com/maps/embed?ll=51.5,-0.12", { frameId: 15 })
    const embedded = new URL(marker.url ?? "")
    expect(embedded.searchParams.get("marker")).toBe("51.5,-0.12")
    const bounds = (embedded.searchParams.get("bbox") ?? "").split(",").map(Number)
    expect(bounds[0]).toBeLessThan(-0.12)
    expect(bounds[1]).toBeLessThan(51.5)
    expect(bounds[2]).toBeGreaterThan(-0.12)
    expect(bounds[3]).toBeGreaterThan(51.5)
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

  test("preserves Google Maps searches carried in the path", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    const maps = serviceSettings(options, "maps")
    maps.enabled = true
    const redirect = (path: string) =>
      services.redirect(
        new URL(`https://www.google.com/maps${path}`),
        "main_frame",
        null,
        null,
        false,
        false,
        options,
        bundledConfig
      )

    const search = "/search/caf%C3%A9+%2B+bakery/@59.4369,24.7535,14z?entry=ttu"
    maps.frontend = "osm"
    const destination = new URL((await redirect(search)) ?? "")
    expect(destination.pathname).toBe("/search")
    expect(destination.searchParams.get("query")).toBe("café + bakery")
    expect(destination.hash).toBe("#map=14/59.4369/24.7535")
    expect(new URL((await redirect("/search/@59.4369,24.7535,14z")) ?? "").pathname).toBe("/")

    const coordinateDestinations = {
      cartes: "https://cartes.app/#17/59.4369/24.7535",
      wikimapia: "https://wikimapia.org/#lat=59.4369&lon=24.7535&z=17&m=w",
      geo: "geo:59.4369,24.7535?z=15",
    }
    for (const [frontend, coordinates] of Object.entries(coordinateDestinations)) {
      maps.frontend = frontend
      expect(await redirect(search)).toBeFalsy()
      expect(await redirect("/search/59.4369%2C24.7535")).toBe(coordinates)
    }
  })

  test("puts LibreTranslate text in the fragment and Mozhi text in its translation query", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    const translate = serviceSettings(options, "translate")
    translate.enabled = true
    const source = new URL("https://translate.google.com/?text=hej+%2B+caf%C3%A9%0A%26%23&sl=en&tl=sv")
    const redirect = (url: URL) =>
      services.redirect(url, "main_frame", null, null, false, false, options, bundledConfig)

    translate.frontend = "libreTranslate"
    const libreTranslate = new URL((await redirect(source)) ?? "")
    expect(Object.fromEntries(libreTranslate.searchParams)).toEqual({ source: "en", target: "sv" })
    expect(libreTranslate.hash).toBe("#q=hej%20%2B%20caf%C3%A9%0A%26%23")

    translate.frontend = "mozhi"
    const mozhi = new URL((await redirect(source)) ?? "")
    expect(Object.fromEntries(mozhi.searchParams)).toEqual({
      from: "en",
      to: "sv",
      text: "hej + café\n&#",
      engine: "google",
    })
    const legacy = new URL(
      (await redirect(new URL("https://translate.google.com/?sl=sv&tl=en&q=sm%C3%B6rg%C3%A5s"))) ?? ""
    )
    expect(legacy.searchParams.get("text")).toBe("smörgås")
    expect(await redirect(new URL("https://translate.google.com/"))).toBe("https://mozhi.aryak.me")
  })

  test("keeps the Wikipedia language and section when opening title-based Wikimore links", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    Object.assign(serviceSettings(options, "wikipedia"), { enabled: true, frontend: "wikimore" })
    const redirect = (href: string) =>
      services.redirect(new URL(href), "main_frame", null, null, false, false, options, bundledConfig)

    for (const host of ["en.wikipedia.org", "de.wikipedia.org"]) {
      const destination = `https://wikimore.private.coffee/${host}/wiki/Albert_Einstein#Life`
      expect(await redirect(`https://${host}/w/index.php?title=Albert+Einstein#Life`)).toBe(destination)
      expect(await redirect(`https://${host}/wiki/Albert_Einstein#Life`)).toBe(destination)
    }
    expect(await redirect("https://de.wikipedia.org/w/index.php?title=K%C3%B6ln&action=view")).toBe(
      "https://wikimore.private.coffee/de.wikipedia.org/wiki/K%C3%B6ln"
    )
    expect(await redirect("https://en.wikipedia.org/w/index.php?title=Albert_Einstein&oldid=123")).toBeUndefined()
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
      switchCandidates: ["https://second.example"],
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
      expect(await services.reverse(source)).toBe("https://reddit.com/r/privacy?sort=new#top")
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

  test("recovers a removed nested instance even when a saved instance shares its host", async () => {
    const { editSettingList, readSettings } = await import("../src/assets/javascripts/settings.ts")
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const host = "https://shared.example"
    const nested = host + "/mirror"
    const suffix = "/r/privacy?sort=new#top"
    const source = new URL(nested + suffix)
    const original = "https://reddit.com" + suffix
    const initial = structuredClone(savedOptions())
    const readTab = mockChrome.tabs.get
    try {
      await changeOptions(options => {
        options.redlib = [host, nested]
      })
      expect(await services.reverse(source)).toBe(original)
      await editSettingList("redlib", instances => instances.filter(instance => instance !== nested))

      const plan = { frontend: "redlib", current: nested, candidates: [host], suffix }
      expect(await services.switchInstance(source)).toEqual(plan)
      expect(await services.switchInstance(source, { service: "reddit", frontend: "redlib" })).toEqual(plan)
      expect(await services.reverse(source)).toBe(original)
      expect(await services.switchInstance(new URL(host + "/mirrored" + suffix))).toBeUndefined()

      mockChrome.tabs.get = async id => ({ id, url: source.href, incognito: false })
      const previous = await new Promise(resolve =>
        extensionEvents.message.emit(
          { message: "getPreviousInstance", tabId, expectedUrl: source.href },
          { url: `${extension}/pages/popup/index.html`, id },
          resolve
        )
      )
      const expectedPrevious = { service: "reddit", frontend: "redlib", previousInstance: nested }
      expect(previous).toEqual(expectedPrevious)
      expect(services.tabActions(source, (await readSettings())!, bundledConfig, expectedPrevious)).toMatchObject({
        canSwitch: true,
        original,
        previous: expectedPrevious,
      })
      const reply = await new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit(
          {
            message: "switchInstance",
            tabId,
            expectedUrl: source.href,
            service: "reddit",
            frontend: "redlib",
            removeCurrent: true,
          },
          { url: `${extension}/pages/popup/index.html`, id },
          resolve
        )
      )
      expect(reply.ready).toBe(true)
      expect(navigations.at(-1)).toEqual({ id: tabId, url: host + suffix })
      expect((await readSettings())?.redlib).toEqual([host])
    } finally {
      mockChrome.tabs.get = readTab
      await replaceTestSettings(initial)
      await ruleStatus()
    }
  })

  test("keeps popup original-link actions after removing the last saved instance", async () => {
    const { previousInstanceRequest } = await import("../src/assets/javascripts/service-selection.ts")
    const { editSettingList, readSettings } = await import("../src/assets/javascripts/settings.ts")
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const initial = structuredClone(savedOptions())
    const instance = "https://only-instance.example/mirror"
    const suffix = "/r/privacy?sort=new#top"
    const source = new URL(instance + suffix)
    const original = "https://reddit.com" + suffix
    try {
      await changeOptions(options => {
        options.redlib = [instance]
      })
      await editSettingList("redlib", () => [])
      const settings = (await readSettings())!
      expect(settings.redlib).toEqual([])
      const previous = await previousInstanceRequest(source, settings, bundledConfig)
      expect(services.tabActions(source, settings, bundledConfig, previous)).toMatchObject({
        canSwitch: false,
        original,
      })
      expect(await services.reverse(source)).toBe(original)
    } finally {
      await replaceTestSettings(initial)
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
    const originalSet = mockChrome.storage.local.set
    const logError = console.error
    const send = (preferredInstance?: string, addPreferredInstance = false) =>
      new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit(
          {
            message: "switchInstance",
            tabId,
            expectedUrl: current + suffix,
            service: "reddit",
            frontend: "redlib",
            preferredInstance,
            addPreferredInstance,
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
      let tabChecks = 0
      mockChrome.tabs.get = async id => ({
        id,
        url: current + suffix,
        ...(++tabChecks > 1 ? { pendingUrl: "https://new-page.example/" } : {}),
        incognito: false,
      })
      const beforeSwitch = navigations.length
      expect((await send(preferred)).ready).toBe(false)
      expect(navigations).toHaveLength(beforeSwitch)
      expect((await readSettings())?.redlib).toContain(current)
      mockChrome.tabs.get = async id => ({ id, url: current + suffix, incognito: false })
      console.error = () => {}
      mockChrome.storage.local.set = async values => {
        if (Object.keys(values).some(key => key.startsWith("settings-pending/"))) throw new Error("Storage failed")
        await originalSet(values)
      }
      expect((await send(preferred)).ready).toBeUndefined()
      expect(navigations).toHaveLength(beforeSwitch)
      expect((await readSettings())?.redlib).toContain(current)
      mockChrome.storage.local.set = originalSet
      mockChrome.tabs.update = async () => {
        throw new Error("Navigation failed")
      }
      expect((await send()).ready).toBeUndefined()
      expect((await send(preferred)).ready).toBeUndefined()
      const newlyProbed = "https://newly-probed.example"
      expect((await send(newlyProbed, true)).ready).toBeUndefined()
      expect((await readSettings())?.redlib).not.toContain(newlyProbed)
      expect((await readSettings())?.redlib).toContain(current)
      expect((await readSettings())?.priorityInstances?.redlib).toBe(current)
      mockChrome.tabs.update = originalUpdate
      expect((await send(preferred)).ready).toBe(true)
      expect(navigations.at(-1)).toEqual({ id: tabId, url: preferred + suffix })
      expect((await readSettings())?.redlib).toEqual([untested, preferred])
      await replaceTestSettings({ ...navigationProfile, redlib: [current] })
      expect((await send(newlyProbed, true)).ready).toBe(true)
      expect((await readSettings())?.redlib).toEqual([newlyProbed])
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
      mockChrome.storage.local.set = originalSet
      console.error = logError
      delete sessionStorage["instanceRotation/regular/redlib"]
    }
  })

  test("switches to a newly probed instance nested under the current instance", async () => {
    const { readSettings } = await import("../src/assets/javascripts/settings.ts")
    const current = "https://redlib.example"
    const picked = `${current}/mirror`
    const suffix = "/mirror/r/privacy/?sort=new#top"
    const expectedUrl = current + suffix
    const originalGet = mockChrome.tabs.get
    const rotationKey = "instanceRotation/regular/redlib"
    const previousRotation = sessionStorage[rotationKey]
    const previous = (await readSettings())?.redlib
    try {
      await changeOptions(options => {
        options.redlib = [current]
      })
      mockChrome.tabs.get = async id => ({ id, url: expectedUrl, incognito: false })
      const result = await new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit(
          {
            message: "switchInstance",
            tabId,
            expectedUrl,
            service: "reddit",
            frontend: "redlib",
            preferredInstance: picked,
            addPreferredInstance: true,
            removeCurrent: true,
          },
          { id, url: `${extension}/pages/popup/index.html` },
          resolve
        )
      )
      expect(result.ready).toBe(true)
      expect(navigations.at(-1)).toMatchObject({ id: tabId, url: picked + suffix })
      expect((await readSettings())?.redlib).toEqual([picked])
    } finally {
      mockChrome.tabs.get = originalGet
      if (previousRotation === undefined) delete sessionStorage[rotationKey]
      else sessionStorage[rotationKey] = previousRotation
      await changeOptions(options => {
        options.redlib = previous
      })
    }
  })

  test("routes SoundCloud embeds without resolving arbitrary URLs", async () => {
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
  })

  test("preserves exact Google Maps pins in plain and percent-encoded data", async () => {
    const config = await (await import("../src/assets/javascripts/utils.ts")).default.getConfig()
    const options = structuredClone(savedOptions())
    serviceSettings(options, "maps").frontend = "osm"
    options.osm = ["https://osm.example"]
    for (const data of ["data=!3d51.501!4d-0.124", "data=%213d51.501%214d-0.124", "?data=%213d51.501%214d-0.124"]) {
      const url = new URL(`https://www.google.com/maps/place/Park/@51.5,-0.13,14z/${data}`)
      const destination = await services.redirect(url, "main_frame", null, null, false, true, options, config)
      expect(destination).toBe("https://osm.example/?mlat=51.501&mlon=-0.124#map=14/51.501/-0.124")
    }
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

  test("redirects Reddit posts to Freddit and restores their original URLs", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    Object.assign(serviceSettings(options, "reddit"), { enabled: true, frontend: "freddit" })
    const post = "/r/privacy/comments/abc123/example/?sort=new#reply"
    const original = new URL(`https://reddit.com${post}`)
    const expected = `https://freddit.miningtcup.me${post}`
    const redirect = (url: URL) =>
      services.redirect(url, "main_frame", null, null, false, false, options, bundledConfig)

    expect(await redirect(original)).toBe(expected)
    expect(services.tabActions(new URL(expected), options, bundledConfig).original).toBe(original.href)
    expect(await redirect(new URL("https://i.redd.it/example.png"))).toBeUndefined()
    expect(await redirect(new URL("https://redd.it/abc123"))).toBeUndefined()

    const rule = rules.navigationRules(bundledConfig, options).find(draft => {
      const { transform } = draft.action.redirect ?? {}
      const { regexFilter } = draft.condition
      return transform?.host === "freddit.miningtcup.me" && regexFilter && new RegExp(regexFilter).test(original.href)
    })
    expect(rule?.condition).toMatchObject({ resourceTypes: ["main_frame"], requestMethods: ["get"] })
  })

  test("keeps Medium's www alias out of author paths", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    options.scribe = ["https://scribe.example"]
    const redirect = (url: string) =>
      services.redirect(new URL(url), "main_frame", null, null, false, true, options, bundledConfig)
    const expected = "https://scribe.example/@alice/example-123"
    for (const url of [
      "https://medium.com/@alice/example-123",
      "https://www.medium.com/@alice/example-123",
      "https://alice.medium.com/example-123",
    ]) {
      expect(await redirect(url)).toBe(expected)
    }
  })

  test("rewrites Lens and round-trips Tenor and SafeTwitch links", async () => {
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
    const sopranoBase = "https://soprano.example/mirror"
    const mezzoBase = "https://mezzo.example"
    options.soprano = [sopranoBase]
    options.mezzo = [mezzoBase]
    const originalLink = (url: string) => services.tabActions(new URL(url), options, config).original
    for (const host of ["media.tenor.com", "media1.tenor.com"]) {
      const mediaPath = `${host}/m/test.gif`
      const url = `https://${mediaPath}?size=small`
      tenor.frontend = "soprano"
      const sopranoUrl = await redirect(url)
      expect(sopranoUrl).toBe(`${sopranoBase}/proxy?url=${encodeURIComponent(url)}`)
      expect(originalLink(sopranoUrl!)).toBe(url)
      const soprano = rules.imageRules(config, options).find(rule => {
        const filter = rule.condition.regexFilter
        return filter && new RegExp(filter).test(`https://${mediaPath}`)
      })
      expect(soprano?.action.redirect?.regexSubstitution).toBe(`${sopranoBase}/proxy?url=\\0`)
      expect(new RegExp(soprano!.condition.regexFilter!).test(url)).toBe(false)
      tenor.frontend = "mezzo"
      const image = rules
        .imageRules(config, options)
        .find(rule => rule.condition.regexFilter && new RegExp(rule.condition.regexFilter).test(url))
      expect(image?.action.redirect?.regexSubstitution).toBe("https://mezzo.example/media/\\1\\2")
      const mezzoUrl = await redirect(url)
      expect(mezzoUrl).toBe(`${mezzoBase}/media/${mediaPath}`)
      expect(originalLink(mezzoUrl!)).toBe(`https://${mediaPath}`)
    }
    expect(await redirect("https://tenor.com/view/test-123?lang=en")).toBe(
      "https://mezzo.example/view/test-123?lang=en"
    )
    expect(await redirect("https://media2.tenor.com/m/test.gif")).toBeUndefined()
    expect(originalLink(`${mezzoBase}/view/test-123?lang=en`)).toBe("https://tenor.com/view/test-123?lang=en")
    expect(originalLink(`${sopranoBase}/proxy?url=https://media.tenor.com.example/m/test.gif`)).toBeUndefined()
    expect(originalLink(`${mezzoBase}/media/example.com/m/test.gif`)).toBeUndefined()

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
    expect(original("https://type.example/channel/@creator")).toBe("https://youtube.com/@creator")
    expect(original("https://type.example/channel/@creator/videos?sort=old#top")).toBe(
      "https://youtube.com/@creator/videos?sort=old#top"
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

  test("fresh defaults never reuse a caller's modified instance list", async () => {
    const first = await services.getDefaults()
    const instances = first.redlib as string[]
    instances.push("https://modified.example")
    expect((await services.getDefaults()).redlib).not.toContain("https://modified.example")
  })

  test("an upgrade keeps settings edits saved before it acquires the settings lock", async () => {
    const { readSettings, writeSetting } = await import("../src/assets/javascripts/settings.ts")
    const descriptor = Object.getOwnPropertyDescriptor(navigator, "locks")
    const waiting = Promise.withResolvers<void>()
    const acquire = Promise.withResolvers<void>()
    let migrationWaiting = false
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        async request(_name: string, operation: () => Promise<unknown>) {
          if (!migrationWaiting) {
            migrationWaiting = true
            waiting.resolve()
            await acquire.promise
          }
          return operation()
        },
      },
    })
    const oldInstance = "https://davilarek.github.io/TekstoLibr"
    const fixedInstance = "https://davilarek.github.io/TekstoLibre"
    await changeOptions(options => {
      options.theme = "detect"
      options.tekstoLibre = [oldInstance]
      options.priorityInstances = { tekstoLibre: oldInstance }
    })
    const upgrade = services.processUpdate()
    try {
      await waiting.promise
      expect(await writeSetting("theme", "dark")).toBe(true)
      acquire.resolve()
      await upgrade
      expect(await readSettings()).toMatchObject({
        theme: "dark",
        tekstoLibre: [fixedInstance],
        priorityInstances: { tekstoLibre: fixedInstance },
      })
    } finally {
      acquire.resolve()
      await upgrade.catch(console.error)
      if (descriptor) Object.defineProperty(navigator, "locks", descriptor)
      else Reflect.deleteProperty(navigator, "locks")
    }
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
    const originalNow = Date.now
    let now = originalNow()
    Date.now = () => now
    let fetches = 0
    let unavailable = false
    let newInstance = false
    let malformedList = false
    let malformedBlacklist = false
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
          if (malformedBlacklist) return Response.json({ anubis: null })
          return Response.json({ anubis: ["https://davilarek.github.io/Other/"] })
        }
        if (malformedList) {
          return Response.json({
            tekstoLibre: { clearnet: ["not a URL", "http://retired.loki"] },
            unsupportedFrontend: { clearnet: ["https://unrelated.example"] },
          })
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
      expect(await utils.getInstanceDirectory("github", { listOnly: true })).toEqual(stale)
      expect(await utils.getInstanceDirectory("github")).toEqual(stale)
      expect(fetches).toBe(10)
      now += 5 * 60 * 1000 + 1
      expect((await utils.getInstanceDirectory("github"))?.updatedAt).toBeGreaterThan(1)
      expect(fetches).toBe(12)
      const lastUpdate = now
      now += 24 * 60 * 60 * 1000 + 1
      unavailable = true
      expect((await utils.getInstanceDirectory("github", { listOnly: true }))?.updatedAt).toBe(lastUpdate)
      unavailable = false
      expect((await utils.getInstanceDirectory("github", { listOnly: true }))?.updatedAt).toBe(lastUpdate)
      expect(fetches).toBe(13)
      expect((await utils.getInstanceDirectory("github", { refresh: true }))?.updatedAt).toBe(now)
      malformedList = true
      expect(await utils.getInstanceDirectory("github", { refresh: true })).toBeUndefined()
      expect((await utils.getInstanceDirectory("github"))?.list).toEqual(refreshed.list)
      malformedList = false
      malformedBlacklist = true
      expect((await utils.getInstanceDirectory("github", { refresh: true }))?.blacklist).toEqual(github?.blacklist)
      entries.set(cacheKey, Response.json({ list: { tekstoLibre: null }, updatedAt: Date.now() }))
      unavailable = true
      expect(await utils.getInstanceDirectory("github")).toBeUndefined()
    } finally {
      Date.now = originalNow
      globalThis.fetch = previousFetch
      if (previousCaches) Object.defineProperty(globalThis, "caches", previousCaches)
      else Reflect.deleteProperty(globalThis, "caches")
    }
  })

  test("retries warning updates separately from a fresh instance list", async () => {
    const { default: utils } = await import("../src/assets/javascripts/utils.ts")
    const previousFetch = globalThis.fetch
    const previousCaches = Object.getOwnPropertyDescriptor(globalThis, "caches")
    const originalNow = Date.now
    let now = originalNow()
    let cached: Response | undefined
    let listRequests = 0
    let warningRequests = 0
    let listAvailable = true
    let warningsAvailable = true
    let guarded = "https://first.example"
    const warningStarted = Promise.withResolvers<void>()
    const finishWarnings = Promise.withResolvers<void>()
    let refreshing: ReturnType<typeof utils.getInstanceDirectory> | undefined
    Date.now = () => now
    Object.defineProperty(globalThis, "caches", {
      configurable: true,
      value: {
        open: async () => ({
          match: async () => cached?.clone(),
          put: async (_key: string, response: Response) => {
            cached = response.clone()
          },
        }),
      },
    })
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        if (String(input).endsWith("/blacklist.json")) {
          warningRequests++
          if (warningRequests === 3) {
            warningStarted.resolve()
            await finishWarnings.promise
          }
          return warningsAvailable
            ? Response.json({ anubis: [guarded] })
            : Response.json({ message: "Warnings are temporarily unavailable" })
        }
        listRequests++
        return listAvailable
          ? Response.json({ invidious: { clearnet: [`https://instance-${listRequests}.example`] } })
          : new Response(null, { status: 503 })
      },
      { preconnect: previousFetch.preconnect }
    )
    try {
      expect((await utils.getInstanceDirectory("github"))?.blacklist?.anubis).toEqual([guarded])
      warningsAvailable = false
      const refreshed = await utils.getInstanceDirectory("github", { refresh: true })
      if (!refreshed) throw new Error("The list was not refreshed")
      expect(refreshed.list.invidious.clearnet).toEqual(["https://instance-2.example"])
      expect(refreshed.blacklist?.anubis).toEqual([guarded])
      expect(await utils.getInstanceDirectory("github")).toEqual(refreshed)
      expect(warningRequests).toBe(2)

      now += 5 * 60 * 1000 + 1
      warningsAvailable = true
      guarded = "https://second.example"
      refreshing = utils.getInstanceDirectory("github")
      expect(await Promise.race([warningStarted.promise.then(() => true), refreshing.then(() => false)])).toBe(true)
      const picked = utils.pickPublicInstance("github", "invidious", { probe: async () => ({ kind: "ok", time: 1 }) })
      const deadline = Promise.withResolvers<undefined>()
      const timer = setTimeout(() => deadline.resolve(undefined), 500)
      try {
        expect(await Promise.race([picked, deadline.promise])).toEqual({ instance: "https://instance-2.example" })
      } finally {
        clearTimeout(timer)
        finishWarnings.resolve()
        await picked
      }
      expect(await refreshing).toEqual({ ...refreshed, blacklist: { anubis: [guarded] } })
      expect(await utils.getInstanceDirectory("github")).toEqual({ ...refreshed, blacklist: { anubis: [guarded] } })
      expect(listRequests).toBe(2)
      expect(warningRequests).toBe(3)

      listAvailable = false
      guarded = "https://third.example"
      expect(await utils.getInstanceDirectory("github", { refresh: true })).toBeUndefined()
      expect(await utils.getInstanceDirectory("github")).toEqual({ ...refreshed, blacklist: { anubis: [guarded] } })
      expect(listRequests).toBe(3)
      expect(warningRequests).toBe(4)
    } finally {
      finishWarnings.resolve()
      await refreshing
      Date.now = originalNow
      globalThis.fetch = previousFetch
      if (previousCaches) Object.defineProperty(globalThis, "caches", previousCaches)
      else Reflect.deleteProperty(globalThis, "caches")
    }
  })

  test("overlapping public directory refreshes preserve the later result in the cache", async () => {
    const { default: utils } = await import("../src/assets/javascripts/utils.ts")
    const previousFetch = globalThis.fetch
    const previousCaches = Object.getOwnPropertyDescriptor(globalThis, "caches")
    const firstStarted = Promise.withResolvers<void>()
    const finishFirst = Promise.withResolvers<void>()
    let cached: Response | undefined
    let requests = 0
    Object.defineProperty(globalThis, "caches", {
      configurable: true,
      value: {
        open: async () => ({
          match: async () => cached?.clone(),
          put: async (_key: string, response: Response) => {
            cached = response.clone()
          },
        }),
      },
    })
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        if (String(input).endsWith("/blacklist.json")) return Response.json({})
        const index = ++requests
        if (index === 1) {
          firstStarted.resolve()
          await finishFirst.promise
        }
        return Response.json({ invidious: { clearnet: [`https://instance-${index}.example`] } })
      },
      { preconnect: previousFetch.preconnect }
    )
    const first = utils.getInstanceDirectory("github", { refresh: true })
    let second: typeof first | undefined
    try {
      await firstStarted.promise
      second = utils.getInstanceDirectory("github", { refresh: true })
      await Bun.sleep(0)
      expect(requests).toBe(1)
      finishFirst.resolve()
      expect((await first)?.list.invidious.clearnet).toEqual(["https://instance-1.example"])
      expect((await second)?.list.invidious.clearnet).toEqual(["https://instance-2.example"])
      expect((await utils.getInstanceDirectory("github"))?.list.invidious.clearnet).toEqual([
        "https://instance-2.example",
      ])
      expect(requests).toBe(2)
    } finally {
      finishFirst.resolve()
      await Promise.allSettled([first, second])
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

  test("auto-picks another instance when two public instances share an origin", async () => {
    const utils = (await import("../src/assets/javascripts/utils.ts")).default
    const root = "https://nitter.example"
    const mirror = `${root}/mirror`
    const previousCaches = Object.getOwnPropertyDescriptor(globalThis, "caches")
    Object.defineProperty(globalThis, "caches", {
      configurable: true,
      value: {
        async open() {
          return {
            match: async () => Response.json({ list: { nitter: { clearnet: [root, mirror] } }, updatedAt: Date.now() }),
          }
        },
      },
    })
    try {
      const probe = async () => ({ kind: "ok", time: 1 }) as const
      expect(await utils.pickPublicInstance("github", "nitter", { current: new URL(`${mirror}/test`), probe })).toEqual(
        {
          instance: root,
        }
      )
    } finally {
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

  test("offers a popup redirect only when the selected frontend can handle the current page", async () => {
    const directions = "https://www.google.com/maps/dir/?api=1&origin=Station&destination=Park"
    const coordinates = "https://www.google.com/maps/@48.85,2.35,12z"
    await changeOptions(options => {
      serviceSettings(options, "maps").frontend = "cartes"
    })
    await ruleStatus()
    expect(serviceSettings(savedOptions(), "maps").enabled).toBe(false)
    const getTab = mockChrome.tabs.get
    const previous = globalThis.fetch
    const attempts: string[] = []
    let currentUrl = directions
    mockChrome.tabs.get = async id => ({ id, url: currentUrl, incognito: false })
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        attempts.push(String(input))
        throw new Error("Unexpected network request")
      },
      { preconnect: previous.preconnect }
    )
    const popup = { id, url: `${extension}/pages/popup/index.html` }
    const request = (message: "getRedirectAvailability" | "redirect", expectedUrl: string) =>
      new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit({ message, tabId, expectedUrl }, popup, resolve)
      )
    try {
      const before = navigations.length
      expect((await request("getRedirectAvailability", directions)).ready).toBe(false)
      expect((await request("getRedirectAvailability", coordinates)).ready).toBe(false)
      currentUrl = coordinates
      expect(await request("getRedirectAvailability", coordinates)).toEqual({ ready: true })
      expect(navigations).toHaveLength(before)
      expect((await request("redirect", coordinates)).ready).toBe(true)
      expect(navigations.at(-1)?.url).toBe("https://cartes.app/#12/48.85/2.35")

      await changeOptions(options => {
        serviceSettings(options, "maps").frontend = "osm"
        options.osm = []
      })
      await ruleStatus()
      expect(await request("getRedirectAvailability", coordinates)).toEqual({ ready: true, requiresInstance: true })

      currentUrl = "https://web.archive.org/web/20230101000000/https://example.org/"
      expect(await request("getRedirectAvailability", currentUrl)).toEqual({ ready: true, sameOrigin: true })
      expect(attempts).toEqual([])
    } finally {
      globalThis.fetch = previous
      mockChrome.tabs.get = getTab
    }
  })

  test("opens the popup's chosen YouTube instance for one navigation", async () => {
    const { readSettings } = await import("../src/assets/javascripts/settings.ts")
    const defaultInstance = "https://default.example"
    const chosen = "https://chosen.example/invidious"
    const alternate = "https://alternate.example/mirror"
    const source = "https://youtu.be/dQw4w9WgXcQ?si=tracking&t=10"
    await changeOptions(options => {
      serviceSettings(options, "youtube").frontend = "invidious"
      options.invidious = [defaultInstance, chosen, alternate]
      options.priorityInstances = { invidious: defaultInstance }
    })
    await ruleStatus()

    const getTab = mockChrome.tabs.get
    let currentUrl = source
    mockChrome.tabs.get = async id => ({ id, url: currentUrl, incognito: false })
    const popup = { id, url: `${extension}/pages/popup/index.html` }
    type RedirectAction = Omit<Extract<NavigationMessage, { message: "redirect" }>, "tabId" | "expectedUrl">
    const request = (
      action: RedirectAction | { message: "switchInstance"; preferredInstance: string },
      expectedUrl = currentUrl
    ) =>
      new Promise<NavigationReply>(resolve =>
        extensionEvents.message.emit({ ...action, tabId, expectedUrl }, popup, resolve)
      )
    const redirect: RedirectAction = {
      message: "redirect",
      instanceChoice: { frontend: "invidious", instance: chosen },
    }
    const switchToAlternate = { message: "switchInstance", preferredInstance: alternate } as const
    try {
      const before = navigations.length
      expect((await request(redirect, source + "#stale")).ready).toBe(false)
      expect((await request({ ...redirect, instanceChoice: { frontend: "piped", instance: chosen } })).ready).toBe(
        false
      )
      expect(navigations).toHaveLength(before)
      const settings = await readSettings()
      expect((await request(redirect)).ready).toBe(true)
      const watch = "/watch?t=10&v=dQw4w9WgXcQ"
      expect(navigations.at(-1)).toEqual({ id: tabId, url: chosen + watch })

      currentUrl = chosen + watch + "#player"
      expect((await request({ ...switchToAlternate, preferredInstance: chosen })).ready).toBe(false)
      expect((await request(switchToAlternate)).ready).toBe(true)
      expect(navigations.at(-1)).toEqual({ id: tabId, url: alternate + watch + "#player" })
      expect(await readSettings()).toEqual(settings)

      await changeOptions(options => {
        options.invidious = [defaultInstance]
      })
      await ruleStatus()
      currentUrl = source
      expect((await request(redirect)).ready).toBe(false)
      expect(navigations).toHaveLength(before + 2)
    } finally {
      mockChrome.tabs.get = getTab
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
      expect(await delayed).toBe(false)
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

  test("a failed settings edit preserves an identical value saved by another writer", async () => {
    const { readSettings, writeSetting } = await import("../src/assets/javascripts/settings.ts")
    const saved = Promise.withResolvers<void>()
    const rollback = Promise.withResolvers<void>()
    let checks = 0
    const suspended = writeSetting("reddit", true, "enabled", async () => {
      if (++checks === 2) {
        saved.resolve()
        await rollback.promise
        throw new Error("Validation failed")
      }
    })
    const failed = suspended.catch((error: unknown) => error)
    try {
      await saved.promise
      expect(await writeSetting("reddit", true, "enabled", async () => {})).toBe(true)
    } finally {
      rollback.resolve()
      expect(await failed).toEqual(new Error("Validation failed"))
    }
    expect(serviceSettings((await readSettings())!, "reddit").enabled).toBe(true)
  })

  test("a rejected edit leaves the value saved during its validation in place", async () => {
    const { readSettings, writeSetting } = await import("../src/assets/javascripts/settings.ts")
    const validating = Promise.withResolvers<void>()
    const save = Promise.withResolvers<void>()
    let checks = 0
    const suspended = writeSetting("theme", "dark", undefined, async () => {
      if (++checks !== 1) throw new Error("Validation failed")
      validating.resolve()
      await save.promise
    })
    const failed = suspended.catch((error: unknown) => error)
    try {
      await validating.promise
      expect(await writeSetting("theme", "light")).toBe(true)
    } finally {
      save.resolve()
      expect(await failed).toEqual(new Error("Validation failed"))
    }
    expect((await readSettings())?.theme).toBe("light")
  })

  test("overlapping rejected edits leave the last committed setting in place", async () => {
    const { readSettings, writeSetting } = await import("../src/assets/javascripts/settings.ts")
    await writeSetting("theme", "detect")
    const startRejectedEdit = (theme: string) => {
      const checking = Promise.withResolvers<void>()
      const reject = Promise.withResolvers<void>()
      let checks = 0
      const edit = writeSetting("theme", theme, undefined, async () => {
        if (++checks !== 2) return
        checking.resolve()
        await reject.promise
        throw new Error("Validation failed")
      })
      return { checking, reject, failed: edit.catch((error: unknown) => error) }
    }
    for (const rejectEarlierFirst of [true, false]) {
      const earlier = startRejectedEdit("dark")
      await earlier.checking.promise
      const later = startRejectedEdit("light")
      await later.checking.promise
      const [first, second] = rejectEarlierFirst ? [earlier, later] : [later, earlier]
      first.reject.resolve()
      expect(await first.failed).toEqual(new Error("Validation failed"))
      second.reject.resolve()
      expect(await second.failed).toEqual(new Error("Validation failed"))
      expect((await readSettings())?.theme).toBe("detect")
      expect(Object.keys(local).some(key => key.startsWith("settings-pending/"))).toBe(false)
    }
  })

  test("a failed instance switch keeps an overlapping addition of the same instance", async () => {
    const { editSettingList, readSettings } = await import("../src/assets/javascripts/settings.ts")
    const instance = "https://overlap.example"
    const add = (current: readonly string[]) => [...current, instance]
    const saveFirst = Promise.withResolvers<void>()
    const firstSaved = Promise.withResolvers<void>()
    const secondPrepared = Promise.withResolvers<void>()
    const navigation = Promise.withResolvers<boolean>()

    const first = editSettingList("redlib", add, undefined, () => saveFirst.promise, {
      beforeCommit: async settings => {
        expect(settings.redlib).toContain(instance)
        expect((await readSettings())?.redlib).not.toContain(instance)
        firstSaved.resolve()
        return navigation.promise
      },
    })
    const second = editSettingList("redlib", add, undefined, () => {
      secondPrepared.resolve()
      return firstSaved.promise
    })
    try {
      await secondPrepared.promise
      saveFirst.resolve()
      expect(await second).toBe(true)
    } finally {
      navigation.resolve(false)
      saveFirst.resolve()
      firstSaved.resolve()
    }
    expect(await first).toBe(false)
    expect((await readSettings())?.redlib).toContain(instance)
  })

  test.each([true, false])("serializes a settings reset with navigation (list changed: %s)", async changesList => {
    const { editSettingList, readSettings, replaceSettings } = await import("../src/assets/javascripts/settings.ts")
    const initial = (await readSettings())!
    const descriptor = Object.getOwnPropertyDescriptor(navigator, "locks")
    const navigating = Promise.withResolvers<void>()
    const finishNavigation = Promise.withResolvers<void>()
    const resetRequested = Promise.withResolvers<void>()
    const events: string[] = []
    let resetStarted = false
    let queue = Promise.resolve<unknown>(undefined)
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request(_name: string, operation: () => Promise<unknown>) {
          const resetting = resetStarted
          const next = queue.then(() => {
            if (resetting) events.push("reset")
            return operation()
          })
          queue = next.catch(() => {})
          if (resetting) resetRequested.resolve()
          return next
        },
      },
    })
    const edit = editSettingList(
      "redlib",
      instances => (changesList ? [...instances, "https://new.example"] : instances),
      undefined,
      undefined,
      {
        beforeCommit: async () => {
          navigating.resolve()
          await finishNavigation.promise
          events.push("navigate")
          return true
        },
      }
    )
    let reset: Promise<boolean> | undefined
    try {
      await navigating.promise
      resetStarted = true
      reset = replaceSettings(initial)
      await resetRequested.promise
      finishNavigation.resolve()
      expect(await edit).toBe(true)
      expect(await reset).toBe(true)
      expect(events).toEqual(["navigate", "reset"])
      expect(await readSettings()).toEqual(initial)
    } finally {
      finishNavigation.resolve()
      await Promise.allSettled([edit, reset])
      if (descriptor) Object.defineProperty(navigator, "locks", descriptor)
      else Reflect.deleteProperty(navigator, "locks")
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

  test("merges concurrent ping results and leaves reset results in a new cache generation", async () => {
    const { getPingCacheGeneration, readPingCache, savePingResults } = await import(
      "../src/assets/javascripts/settings.ts"
    )
    const first = "https://first.example"
    const second = "https://second.example"
    await mockChrome.storage.local.remove(["pingCacheGeneration"])
    await mockChrome.storage.local.set({ pingCache: { [first]: { value: "old" } } })
    try {
      const generation = await getPingCacheGeneration()
      expect(await readPingCache()).toEqual({ [first]: { value: "old" } })
      await Promise.all([
        savePingResults(generation, { [first]: { value: "10ms" } }),
        savePingResults(generation, { [second]: { value: "20ms" } }),
      ])
      expect(await readPingCache()).toEqual({ [first]: { value: "10ms" }, [second]: { value: "20ms" } })
      await replaceTestSettings(navigationProfile, { clearPingCache: true })
      await savePingResults(generation, { [first]: { value: "stale" } })
      expect(await readPingCache()).toEqual({})
    } finally {
      await replaceTestSettings(navigationProfile, { clearPingCache: true })
      await ruleStatus()
    }
  })

  test("discards a ping cache read and cleans up a write that both finish after reset", async () => {
    const { getPingCacheGeneration, readPingCache, savePingResults } = await import(
      "../src/assets/javascripts/settings.ts"
    )
    const oldInstance = "https://old.example"
    const lateInstance = "https://late.example"
    const newInstance = "https://new.example"
    const storage = mockChrome.storage.local
    const get = storage.get
    const set = storage.set
    const readStarted = Promise.withResolvers<void>()
    const writeStarted = Promise.withResolvers<void>()
    const completeRead = Promise.withResolvers<void>()
    const completeWrite = Promise.withResolvers<void>()
    await replaceTestSettings(navigationProfile, { clearPingCache: true })
    const generation = await getPingCacheGeneration()
    const oldKey = `ping-cache/${generation}/${oldInstance}`
    const lateKey = `ping-cache/${generation}/${lateInstance}`
    await savePingResults(generation, { [oldInstance]: { value: "10ms" } })
    storage.get = async keys => {
      const data = await get(keys)
      if (Array.isArray(keys) && keys.includes(oldKey)) {
        readStarted.resolve()
        await completeRead.promise
      }
      return data
    }
    storage.set = async values => {
      if (Object.hasOwn(values, lateKey)) {
        writeStarted.resolve()
        await completeWrite.promise
      }
      await set(values)
    }
    const pendingRead = readPingCache()
    const pendingWrite = savePingResults(generation, { [lateInstance]: { value: "20ms" } })
    try {
      await Promise.all([readStarted.promise, writeStarted.promise])
      await replaceTestSettings(navigationProfile, { clearPingCache: true })
      await savePingResults(await getPingCacheGeneration(), { [newInstance]: { value: "30ms" } })
      completeRead.resolve()
      completeWrite.resolve()
      expect(await pendingRead).toEqual({ [newInstance]: { value: "30ms" } })
      await pendingWrite
      expect(await storage.getKeys()).not.toContain(lateKey)
      expect(await readPingCache()).toEqual({ [newInstance]: { value: "30ms" } })
    } finally {
      completeRead.resolve()
      completeWrite.resolve()
      await Promise.allSettled([pendingRead, pendingWrite])
      storage.get = get
      storage.set = set
      await replaceTestSettings(navigationProfile, { clearPingCache: true })
      await ruleStatus()
    }
  })

  test("retries a settings read and processes changes queued while it was in flight", async () => {
    const { settingsStore } = await import("../src/pages/settings-store.ts")
    const original = globalThis.chrome
    const changed = event<[Record<string, chrome.storage.StorageChange>, string]>()
    const firstRead = Promise.withResolvers<Record<string, unknown>>()
    const updated = { ...savedOptions(), theme: "dark" }
    let readCount = 0
    const storage = {
      ...mockChrome.storage,
      onChanged: changed,
      local: {
        ...mockChrome.storage.local,
        get: async () => {
          if (++readCount === 1) return firstRead.promise
          if (readCount === 2) throw new Error("Transient storage read failure")
          return { options: updated }
        },
      },
    }
    globalThis.chrome = { ...original, storage } as unknown as typeof chrome
    let received: Settings | null = null
    const unsubscribe = settingsStore().subscribe(value => {
      received = value
    })
    try {
      changed.emit({ options: { newValue: updated } }, "local")
      firstRead.reject(new Error("Earlier storage read failed"))
      await until(async () => received?.theme === "dark")
      expect(readCount).toBe(3)
    } finally {
      unsubscribe()
      globalThis.chrome = original
    }
  })

  test("restores a full settings export with or without the obsolete Instagram embed setting", async () => {
    const { readSettings, replaceSettings } = await import("../src/assets/javascripts/settings.ts")
    const initial = savedOptions()
    const exported = await services.getDefaults()
    exported.theme = "dark"
    const instagram = serviceSettings(exported, "instagram")
    instagram.enabled = true
    instagram.frontend = "proxigram"
    try {
      for (const olderBackup of [false, true]) {
        if (olderBackup) instagram.embedFrontend = "kittygram"
        await services.processUpdate(JSON.parse(JSON.stringify(exported)))
        const restored = await readSettings()
        expect(restored?.theme).toBe("dark")
        expect(restored?.instagram).toMatchObject({ enabled: true, frontend: "proxigram" })
        expect(restored?.instagram).not.toHaveProperty("embedFrontend")
      }
    } finally {
      await replaceSettings(initial)
    }
  })

  test("restores old and new Google search redirect preferences from backups", async () => {
    const initial = savedOptions()
    const exported = await services.getDefaults()
    try {
      for (const mode of [false, true, "www"] as const) {
        serviceSettings(exported, "search").redirectGoogle = mode
        await services.processUpdate(JSON.parse(JSON.stringify(exported)))
        expect(serviceSettings(savedOptions(), "search").redirectGoogle).toBe(mode)
      }
    } finally {
      await replaceTestSettings(initial)
    }
  })

  test("redirects Gelbooru posts with the bundled default instances", async () => {
    const config = await (await import("../src/assets/javascripts/utils.ts")).default.getConfig()
    const options = await services.getDefaults()
    const instances = ["https://gel.bloat.cat", "https://gel.nadeko.net"]
    expect(options["gelbooru-go"]).toEqual(instances)
    serviceSettings(options, "gelbooru").enabled = true
    const url = new URL("https://gelbooru.com/index.php?page=post&s=view&id=123")
    const destination = await services.redirect(url, "main_frame", null, null, false, false, options, config)
    expect(instances.map(instance => `${instance}/post/123`)).toContain(destination ?? "")
  })

  test("updates the retired Shitter URL in upgrades and backups and keeps custom instances", async () => {
    const { readSettings, replaceSettings } = await import("../src/assets/javascripts/settings.ts")
    const initial = savedOptions()
    const defaults = await services.getDefaults()
    const [official] = defaults.shitter as string[]
    const custom = "https://shitter.example/base"
    const oldSettings = {
      ...defaults,
      shitter: [custom, "https://shitter.thepixora.com/", official],
      priorityInstances: { shitter: "https://shitter.thepixora.com/" },
    }
    try {
      await replaceSettings(oldSettings)
      for (const upgradeOrImport of [undefined, oldSettings]) {
        await services.processUpdate(upgradeOrImport)
        const restored = await readSettings()
        expect(restored?.shitter).toEqual([custom, official])
        expect(restored?.priorityInstances).toEqual({ shitter: official })
      }
    } finally {
      await replaceSettings(initial)
    }
  })

  test("removes the retired Tubo default from upgrades and backups and keeps custom instances", async () => {
    const { readSettings, replaceSettings } = await import("../src/assets/javascripts/settings.ts")
    const initial = savedOptions()
    const defaults = await services.getDefaults()
    expect(defaults.tuboYoutube).toEqual([])
    expect(defaults.tuboSoundcloud).toEqual([])
    const oldSettings = {
      ...defaults,
      tuboYoutube: ["https://tubo.media/", "https://tubo.example/base"],
      tuboSoundcloud: ["https://tubo.media"],
      priorityInstances: { tuboYoutube: "https://tubo.example/base", tuboSoundcloud: "https://tubo.media" },
    }
    try {
      await replaceSettings(oldSettings)
      for (const upgradeOrImport of [undefined, oldSettings]) {
        await services.processUpdate(upgradeOrImport)
        const restored = await readSettings()
        expect(restored?.tuboYoutube).toEqual(["https://tubo.example/base"])
        expect(restored?.tuboSoundcloud).toEqual([])
        expect(restored?.priorityInstances).toEqual({ tuboYoutube: "https://tubo.example/base" })
      }
    } finally {
      await replaceSettings(initial)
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
      { exceptions: { regex: [""] } },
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
          tekstoLibre: "https://davilarek.github.io/TekstoLibr/",
          nitter: "https://unsaved.example",
          unknownFrontend: "https://unsaved.example",
        },
      })
      expect(await readSettings()).toMatchObject({
        theme: "dark",
        youtube: { enabled: false, frontend: "invidious" },
        invidious: ["https://video.example/base"],
        tekstoLibre: ["https://davilarek.github.io/TekstoLibre", "https://music.example/TekstoLibr"],
        priorityInstances: {
          invidious: "https://video.example/base",
          tekstoLibre: "https://davilarek.github.io/TekstoLibre",
        },
      })
      expect((await readSettings())?.priorityInstances).toEqual({
        invidious: "https://video.example/base",
        tekstoLibre: "https://davilarek.github.io/TekstoLibre",
      })
    } finally {
      await replaceSettings(initial)
    }
  })

  test("keeps a reset when a pending import completes validation later", async () => {
    const { getSettingsGeneration, readSettings } = await import("../src/assets/javascripts/settings.ts")
    const expected = { generation: await getSettingsGeneration() }
    const validating = Promise.withResolvers<void>()
    const proceed = Promise.withResolvers<void>()
    const imported = services
      .processUpdate({ theme: "dark" }, async () => {
        validating.resolve()
        await proceed.promise
      })
      .then(
        () => true,
        () => false
      )
    try {
      await validating.promise
      await services.initDefaults()
      proceed.resolve()
      expect(await imported).toBe(false)
      expect((await readSettings())?.theme).toBe("detect")
      await expect(services.processUpdate({ theme: "dark" }, undefined, expected)).rejects.toThrow(
        "Settings were replaced"
      )
      expect((await readSettings())?.theme).toBe("detect")
    } finally {
      proceed.resolve()
      await imported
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

  test("lets Reddit expand short links before sending the full post URL to Eddrit", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const shortLinks = [
      "https://redd.it/abc123",
      "https://www.reddit.com/comments/abc123/_/def456/",
      "https://www.reddit.com/r/privacy/s/ExampleShare",
    ]
    const path = "/r/privacy/comments/abc123/example/"
    const canonical = "https://www.reddit.com" + path
    const instance = "https://eddrit.example"
    await changeOptions(options => {
      Object.assign(serviceSettings(options, "reddit"), { enabled: true, frontend: "eddrit" })
      options.eddrit = [instance]
    })
    expect((await ruleStatus())?.reddit).toBe("active")
    const installed = await dynamic.get()
    const matches = (href: string, rule: Rule) =>
      rule.condition.resourceTypes?.includes("main_frame") &&
      rule.condition.regexFilter &&
      new RegExp(rule.condition.regexFilter).test(href)
    for (const short of shortLinks) {
      const allowed = installed.find(rule => rule.action.type === "allow" && matches(short, rule))
      const redirects = installed.filter(rule => rule.action.type === "redirect" && matches(short, rule))
      expect(allowed).toBeDefined()
      expect(allowed!.priority ?? 1).toBeGreaterThanOrEqual(Math.max(...redirects.map(rule => rule.priority ?? 1)))
      expect(await services.redirectAsync(new URL(short), "main_frame", null, null, false, true)).toBeUndefined()
      expect(services.canRedirect(new URL(short), savedOptions(), bundledConfig)).toBe(false)
    }
    expect(installed.some(rule => rule.action.type === "redirect" && matches(canonical, rule))).toBe(true)
    expect(await route(canonical)).toEqual({ url: instance + path })
  })

  test("keeps Reddit comment sorting and anchors when rewriting links", async () => {
    const { bundledConfig } = await import("../src/assets/javascripts/utils.ts")
    const options = await services.getDefaults()
    const reddit = serviceSettings(options, "reddit")
    reddit.enabled = true
    const base = "https://reddit-frontend.example/base"
    const shortLink = "https://redd.it/abc123?sort=new&context=3"
    const anchor = "#comment-def456"
    const fullPath = "/r/privacy/comments/abc123/title/def456?sort=new&context=3"

    for (const frontend of ["redlib", "libreddit", "downdoot", "kddit", "teddit", "eddrit", "ryomi"]) {
      reddit.frontend = frontend
      options[frontend] = [base]
      const destination = frontend === "ryomi" ? "https://ryomi.app" : base
      const source = new URL("https://www.reddit.com" + fullPath + anchor)
      const redirected = await services.redirect(source, "main_frame", null, null, false, false, options, bundledConfig)
      expect(redirected).toBe(destination + fullPath + anchor)
      expect(services.tabActions(new URL(redirected!), options, bundledConfig).original).toBe(
        "https://reddit.com" + fullPath + anchor
      )
    }

    for (const frontend of ["redlib", "libreddit", "downdoot", "kddit"]) {
      reddit.frontend = frontend
      const short = new URL(shortLink + anchor)
      const redirected = await services.redirect(short, "main_frame", null, null, false, false, options, bundledConfig)
      expect(redirected).toBe(`${base}/comments/abc123?sort=new&context=3${anchor}`)
      if (frontend === "kddit") continue
      const rule = rules.imageRules(bundledConfig, options).find(({ condition }) => {
        return condition.regexFilter && new RegExp(condition.regexFilter).test(shortLink)
      })
      const captures = new RegExp(rule?.condition.regexFilter ?? "^$").exec(shortLink)
      expect(rule?.action.redirect?.regexSubstitution?.replace(/\\(\d)/g, (_, group) => captures?.[group] ?? "")).toBe(
        `${base}/comments/abc123?sort=new&context=3`
      )
    }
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

  test("recovers persisted private rule failures when Settings wakes a fresh private worker", async () => {
    await changeOptions(options => {
      Object.assign(serviceSettings(options, "reddit"), {
        enabled: true,
        redirectOnlyInIncognito: true,
        redirectType: "both",
      })
    })
    expect((await ruleStatus())?.reddit).toBe("incognito")
    const privateTab = 6131
    const query = mockChrome.tabs.query
    const log = console.error
    try {
      console.error = () => {}
      mockChrome.tabs.query = async () => [{ id: privateTab, incognito: true }]
      const failing = await startIsolatedWorker(true, {
        ...mockChrome.declarativeNetRequest,
        updateSessionRules: async () => {
          throw new Error("Simulated transient private rule failure")
        },
      })
      failing.created.emit({ id: privateTab, incognito: true })
      expect((await failing.getStatus()).status?.reddit).toBe("partial")
      const restarted = await startIsolatedWorker(true)
      expect((await restarted.getStatus()).status?.reddit).toBe("incognito")
      expect((await session.get()).some(rule => rule.condition.tabIds?.includes(privateTab))).toBe(true)
      restarted.removed.emit(privateTab)
      await restarted.getStatus()
    } finally {
      console.error = log
      mockChrome.tabs.query = query
      const privateRules = (await session.get()).filter(rule => rule.condition.tabIds?.includes(privateTab))
      await session.update({ removeRuleIds: privateRules.map(rule => rule.id) })
    }
  })

  test("removes a closed tab from installed private rules without compiling those rules again", async () => {
    await changeOptions(options => {
      Object.assign(serviceSettings(options, "reddit"), {
        enabled: true,
        redirectOnlyInIncognito: true,
        redirectType: "both",
      })
    })
    expect((await ruleStatus())?.reddit).toBe("incognito")
    const first = 6132
    const second = 6133
    const query = mockChrome.tabs.query
    const log = console.error
    try {
      console.error = () => {}
      mockChrome.tabs.query = async () => [first, second].map(id => ({ id, incognito: true }))
      const initial = await startIsolatedWorker(true)
      initial.startup.emit()
      await initial.getStatus()
      const shared = () =>
        session.get().then(current => current.filter(rule => rule.condition.tabIds?.includes(second)))
      const installed = await shared()
      expect(installed.some(rule => rule.condition.tabIds?.includes(first))).toBe(true)

      mockChrome.tabs.query = async () => [{ id: second, incognito: true }]
      let attempts = 0
      const restarted = await startIsolatedWorker(true, {
        ...mockChrome.declarativeNetRequest,
        isRegexSupported: async () => {
          attempts++
          throw new Error("Simulated validator failure")
        },
      })
      restarted.removed.emit(first)
      await restarted.getStatus()
      expect(attempts).toBe(0)
      expect((await shared()).map(rule => rule.condition.tabIds)).toEqual(installed.map(() => [second]))
      restarted.removed.emit(second)
      await restarted.getStatus()
    } finally {
      console.error = log
      mockChrome.tabs.query = query
      const privateRules = (await session.get()).filter(rule =>
        rule.condition.tabIds?.some(tab => tab === first || tab === second)
      )
      await session.update({ removeRuleIds: privateRules.map(rule => rule.id) })
    }
  })

  test("recovers private media rules in the same worker when Settings checks again", async () => {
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
    const query = mockChrome.tabs.query
    mockChrome.tabs.query = async () => [{ id: tabId, incognito: true }]
    const update = mockChrome.declarativeNetRequest.updateSessionRules
    const supports = mockChrome.declarativeNetRequest.isRegexSupported
    let failValidation = true
    let fail = true
    const worker = await startIsolatedWorker(true, {
      ...mockChrome.declarativeNetRequest,
      isRegexSupported: async options => {
        if (failValidation) throw new Error("Simulated private regex validator failure")
        return supports(options)
      },
      updateSessionRules: async change => {
        if (fail) throw new Error("Simulated private image rules rejection")
        await update(change)
      },
    })
    const log = console.error
    try {
      console.error = () => {}
      worker.created.emit({ id: tabId, incognito: true })
      expect((await worker.getStatus()).status).toMatchObject({ reddit: "partial", youtube: "active" })
      failValidation = false
      worker.created.emit({ id: tabId, incognito: true })
      expect((await worker.getStatus()).status?.reddit).toBe("partial")
      expect((await ruleStatus())?.reddit).toBe("partial")
      fail = false
      expect((await worker.getStatus()).status?.reddit).toBe("incognito")
      expect((await session.get()).some(rule => rule.condition.tabIds?.includes(tabId))).toBe(true)
    } finally {
      console.error = log
      mockChrome.tabs.query = query
      const privateRules = (await session.get()).filter(rule => rule.condition.tabIds?.includes(tabId))
      await session.update({ removeRuleIds: privateRules.map(rule => rule.id) })
    }
  })
})

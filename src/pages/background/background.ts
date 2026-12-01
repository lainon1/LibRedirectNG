import {
  applySettingsSnapshot,
  editSettingList,
  readSettingsSnapshot,
  settingsChanged,
  settingsNeedReload,
  writeSetting,
} from "../../assets/javascripts/settings.ts"
import type { SettingsSnapshot } from "../../assets/javascripts/settings.ts"
import { customDesktopDestination } from "../../assets/javascripts/desktop-apps.ts"
import { noInstanceOrigin, ruleRevision } from "../../assets/javascripts/targets.ts"
import { findServiceFrontend, planRedirect } from "../../assets/javascripts/service-selection.ts"
import utils from "../../assets/javascripts/utils.ts"
import services from "../../assets/javascripts/services.ts"
import { registerInstanceProbes } from "./instance-probe.ts"
import {
  configuredInstances,
  privateRuleStatusKey,
  ruleStatusKey,
  serviceSettings,
} from "../../assets/javascripts/types.ts"
import {
  checkDynamicRuleBudget,
  dynamicRuleDrafts,
  exactUrlFilter,
  frameTypes,
  imageRules,
  isVirtual,
  navigationRules,
  priority,
  ResourceType,
  RuleActionType,
  routerPath,
  supportedRules,
  widgetScriptRules,
} from "./rules.ts"

import type {
  Config,
  FrameType,
  InstanceSwitchRequest,
  NavigationMessage,
  NavigationResponse,
  RuleStatuses,
  RuleStatusSnapshot,
  Settings,
} from "../../assets/javascripts/types.ts"
import type { RuleDraft } from "./rules.ts"

type Rule = chrome.declarativeNetRequest.Rule
type WebNavigation = Pick<chrome.webNavigation.WebNavigationFramedCallbackDetails, "tabId" | "frameId" | "url">
type RedirectReceipt = Pick<chrome.webRequest.OnBeforeRedirectDetails, "url" | "initiator" | "parentFrameId"> & {
  at: number
}

type Policy = "private" | "regular"
type PolicyRules = { tabs: Set<number>; rules: Rule[]; signature?: string }
type SessionRules = {
  byTab: Map<number, Rule[]>
  policies: Record<Policy, PolicyRules>
  ids: Set<number>
  nextId: number
}

type TabRuleUpdate = { tabId: number; remove: (rule: Rule) => boolean; add?: readonly RuleDraft[] }
type PolicyUpdate = { tabs: Set<number>; drafts: RuleDraft[] }
const policyNames = ["private", "regular"] as const
const legacyForcedPriority = 20

const chrome = globalThis.chrome
if (chrome.runtime.onConnect && chrome.webRequest.onHeadersReceived) registerInstanceProbes(chrome)
const dnr = chrome.declarativeNetRequest
const isIncognito = chrome.extension?.inIncognitoContext === true
const bypassRule: RuleDraft = {
  priority: priority.bypass,
  action: { type: RuleActionType.ALLOW },
  condition: { urlFilter: "*", resourceTypes: [...frameTypes, ResourceType.IMAGE, ResourceType.SCRIPT] },
}
const extensionUrl = new URL(chrome.runtime.getURL(""))
const isGecko = extensionUrl.protocol === "moz-extension:"
const profilePolicies: ("private" | "regular")[] = isGecko
  ? ["private", "regular"]
  : [isIncognito ? "private" : "regular"]
const asUrl = (value?: string | null) => (value ? URL.parse(value) : null)
const isWeb = (url: URL | null): url is URL => url?.protocol === "https:" || url?.protocol === "http:"
const appProtocols = new Set(["freetube:", "opentubex:", "yattee:", "geo:", "mpv:"])

let pendingRuleUpdate: Promise<unknown> = Promise.resolve()
function updateRules<T>(update: () => Promise<T>): Promise<T> {
  const result = pendingRuleUpdate.then(update)
  pendingRuleUpdate = result.catch(console.error)
  return result
}

let optionsSnapshot: Promise<SettingsSnapshot> | undefined
function activeSnapshot(): Promise<SettingsSnapshot> {
  optionsSnapshot ??= readSettingsSnapshot()
    .then(async saved => {
      if (saved) return saved
      const baseline = await services.getDefaults()
      return { baseline, settings: baseline }
    })
    .catch(error => {
      optionsSnapshot = undefined
      throw error
    })
  return optionsSnapshot
}

async function activeOptions() {
  return (await activeSnapshot()).settings
}

function settings(): Promise<[Config, Settings]> {
  return Promise.all([utils.getConfig(), activeOptions()])
}

// Chrome shares the session rule store across profiles. Each worker owns its
// own ID range and only writes rules for tabs in its browser context.
const privateRuleStart = 2 ** 30
const firstRuleId = isIncognito ? privateRuleStart : 1
const lastRuleId = isIncognito ? 2 ** 31 - 1 : privateRuleStart - 1
let sessionRulesPromise: Promise<SessionRules> | undefined

function sessionRules(): Promise<SessionRules> {
  sessionRulesPromise ??= dnr
    .getSessionRules()
    .then(async rules => {
      const index: SessionRules = {
        byTab: new Map(),
        policies: {
          private: { tabs: new Set(), rules: [] },
          regular: { tabs: new Set(), rules: [] },
        },
        ids: new Set(),
        nextId: firstRuleId,
      }
      const obsoleteRuleIds: number[] = []
      for (const rule of rules) {
        if (rule.id < firstRuleId || rule.id > lastRuleId) continue
        if (rule.priority === legacyForcedPriority || rule.priority === legacyForcedPriority + 1) {
          obsoleteRuleIds.push(rule.id)
          continue
        }
        index.ids.add(rule.id)
        index.nextId = Math.max(index.nextId, rule.id + 1)
        const policy = policyNames.find(
          name => rule.priority === priority[name] || rule.priority === priority[name] + 1
        )
        if (policy) {
          index.policies[policy].rules.push(rule)
          for (const tabId of rule.condition.tabIds ?? []) index.policies[policy].tabs.add(tabId)
          continue
        }
        const tabId = rule.condition.tabIds?.[0]
        if (tabId === undefined) continue
        const tabRules = index.byTab.get(tabId)
        if (tabRules) tabRules.push(rule)
        else index.byTab.set(tabId, [rule])
      }
      if (obsoleteRuleIds.length) await dnr.updateSessionRules({ removeRuleIds: obsoleteRuleIds })
      return index
    })
    .catch(error => {
      sessionRulesPromise = undefined
      throw error
    })
  return sessionRulesPromise
}

// Chrome commits membership, templates, and one-off rules atomically.
async function updateSession(
  index: SessionRules,
  updates: Partial<Record<Policy, PolicyUpdate>>,
  sparse?: TabRuleUpdate
) {
  const addRules: Rule[] = []
  const removeRuleIds: number[] = []
  const changed: Partial<Record<Policy, PolicyRules>> = {}
  let nextId = index.nextId
  function add(draft: RuleDraft, tabIds: number[]) {
    if (nextId > lastRuleId) nextId = firstRuleId
    while (index.ids.has(nextId)) nextId = nextId < lastRuleId ? nextId + 1 : firstRuleId
    const rule = { ...draft, id: nextId++, condition: { ...draft.condition, tabIds } }
    addRules.push(rule)
    return rule
  }

  for (const policy of policyNames) {
    const update = updates[policy]
    if (!update) continue
    const previous = index.policies[policy]
    const tabIds = [...update.tabs].sort((a, b) => a - b)
    const drafts = tabIds.length ? update.drafts : []
    const signature = JSON.stringify([tabIds, drafts])
    if (signature === previous.signature) continue
    for (const rule of previous.rules) removeRuleIds.push(rule.id)
    changed[policy] = { tabs: update.tabs, rules: drafts.map(draft => add(draft, tabIds)), signature }
  }

  let current: Rule[] | undefined
  if (sparse) {
    current = []
    for (const rule of index.byTab.get(sparse.tabId) ?? []) {
      if (sparse.remove(rule)) removeRuleIds.push(rule.id)
      else current.push(rule)
    }
    for (const draft of sparse.add ?? []) current.push(add(draft, [sparse.tabId]))
  }

  if (removeRuleIds.length || addRules.length) {
    await dnr.updateSessionRules({ removeRuleIds, addRules })
    index.nextId = nextId
    for (const id of removeRuleIds) index.ids.delete(id)
    for (const rule of addRules) index.ids.add(rule.id)
  }
  Object.assign(index.policies, changed)
  if (sparse && current) {
    if (current.length) index.byTab.set(sparse.tabId, current)
    else index.byTab.delete(sparse.tabId)
  }
}

async function replaceTabRules(tabId: number, remove: TabRuleUpdate["remove"], add?: readonly RuleDraft[]) {
  await updateSession(await sessionRules(), {}, { tabId, remove, add })
}

let activeDynamicRules: { signature: string; status: RuleStatuses } | undefined
let publishedRuleStatus: RuleStatusSnapshot | undefined
let publishedPrivateStatus: string | undefined
let appliedRuleRevision: string | undefined
let scopedTabsNeedRules: boolean | undefined
type CompiledPolicy = { revision: string; rules: RuleDraft[]; services: Set<string>; rejected: Set<string> }
const compiledPolicies: Partial<Record<Policy, CompiledPolicy>> = {}

async function policyDrafts(policy: Policy, config: Config, options: Settings) {
  const revision = ruleRevision(config, options)
  const cached = compiledPolicies[policy]
  if (cached?.revision === revision) return cached
  const privateScope = { privateOnly: true }
  const drafts =
    policy === "private"
      ? [...imageRules(config, options, privateScope), ...widgetScriptRules(config, options, privateScope)]
      : navigationRules(config, options, privateScope).filter(rule => rule.action.type === RuleActionType.REDIRECT)
  const services = new Set<string>()
  const rejected = new Set<string>()
  const supported = await supportedRules(
    drafts,
    policy === "private"
      ? (service, _, accepted) => {
          services.add(service)
          if (!accepted) rejected.add(service)
        }
      : undefined
  )
  const rules =
    policy === "regular"
      ? supported.map(rule => ({
          ...rule,
          priority: priority.regular,
          action: { type: RuleActionType.ALLOW },
        }))
      : supported
  return (compiledPolicies[policy] = { revision, rules, services, rejected })
}

async function publishPrivateRuleStatus(policy: CompiledPolicy, failed: boolean) {
  const degraded = failed ? policy.services : policy.rejected
  const status: RuleStatuses = Object.fromEntries([...degraded].sort().map(service => [service, "partial"]))
  const snapshot = { revision: policy.revision, status } satisfies RuleStatusSnapshot
  const signature = JSON.stringify(snapshot)
  if (signature === publishedPrivateStatus) return
  await chrome.storage.local
    .set({ [privateRuleStatusKey]: snapshot })
    .then(() => {
      publishedPrivateStatus = signature
    })
    .catch(console.error)
}

function enabledRuleServices(config: Config, options: Settings) {
  return Object.keys(config.services).filter(name => serviceSettings(options, name)?.enabled)
}

async function applyDynamicRules(config: Config, options: Settings) {
  // Persisted guarded rules cover the first request from a new private tab.
  const drafts = dynamicRuleDrafts(config, options)
  const scopes = enabledRuleServices(config, options).map(
    name =>
      [name, !!(options.redirectOnlyInIncognito || serviceSettings(options, name).redirectOnlyInIncognito)] as const
  )
  const signature = JSON.stringify([drafts, scopes])
  if (activeDynamicRules?.signature === signature) return activeDynamicRules.status

  const installed = new Set<string>()
  const rejected = new Set<string>()
  const [previous, rules] = await Promise.all([
    dnr.getDynamicRules(),
    supportedRules(drafts, (service, rule, accepted) => {
      if (!accepted) rejected.add(service)
      else if (rule.action.type === RuleActionType.REDIRECT || rule.action.type === RuleActionType.BLOCK) {
        installed.add(service)
      }
    }),
  ])
  checkDynamicRuleBudget(rules)
  await dnr.updateDynamicRules({
    removeRuleIds: previous.map(rule => rule.id),
    addRules: rules.map((rule, index) => ({ ...rule, id: index + 1 })),
  })

  const status: RuleStatuses = {}
  for (const [service, privateOnly] of scopes) {
    status[service] = !installed.has(service)
      ? "unavailable"
      : rejected.has(service)
        ? "partial"
        : privateOnly
          ? "incognito"
          : "active"
  }
  activeDynamicRules = { signature, status }
  return status
}

async function refreshSessionRules(config: Config, options: Settings, openedTab?: { id: number; incognito?: boolean }) {
  const updates: Partial<Record<Policy, PolicyUpdate>> = {}
  let privatePolicy: CompiledPolicy | undefined
  let needsRules = false
  for (const policy of profilePolicies) {
    const compiled = await policyDrafts(policy, config, options)
    if (policy === "private") privatePolicy = compiled
    updates[policy] = { tabs: new Set(), drafts: compiled.rules }
    needsRules ||= compiled.rules.length > 0
  }
  let failed = false
  try {
    if (needsRules) {
      const tabs: { id?: number; incognito?: boolean }[] = await chrome.tabs.query({})
      if (openedTab) tabs.push(openedTab)
      for (const { id, incognito } of tabs) {
        const update = updates[incognito ? "private" : "regular"]
        if (id !== undefined && update?.drafts.length) update.tabs.add(id)
      }
    }
    await updateSession(await sessionRules(), updates)
    scopedTabsNeedRules = needsRules
  } catch (error) {
    failed = true
    throw error
  } finally {
    if (privatePolicy) await publishPrivateRuleStatus(privatePolicy, failed)
  }
}

async function refreshRules() {
  const [config, options] = await settings()
  const revision = ruleRevision(config, options)
  const rulesChanged = revision !== appliedRuleRevision
  if (!rulesChanged) return

  let status: RuleStatuses | undefined
  try {
    if (!isIncognito && rulesChanged) status = await applyDynamicRules(config, options)
    await refreshSessionRules(config, options)
    appliedRuleRevision = revision
  } catch (error) {
    appliedRuleRevision = undefined
    if (!isIncognito) status = Object.fromEntries(enabledRuleServices(config, options).map(name => [name, "error"]))
    throw error
  } finally {
    // Incognito extension pages read this shared acknowledgement.
    if (
      status &&
      (publishedRuleStatus?.revision !== revision ||
        (publishedRuleStatus.status !== status &&
          JSON.stringify(publishedRuleStatus.status) !== JSON.stringify(status)))
    ) {
      const snapshot = { revision, status }
      await chrome.storage.local
        .set({ [ruleStatusKey]: snapshot })
        .then(() => {
          publishedRuleStatus = snapshot
        })
        .catch(console.error)
    }
  }
}

async function getDynamicRuleStatus(): Promise<RuleStatusSnapshot | undefined> {
  if (!isIncognito) {
    await pendingRuleUpdate
    if (appliedRuleRevision) return publishedRuleStatus
  }
  if (isIncognito || !publishedRuleStatus) {
    const stored = await chrome.storage.local.get(ruleStatusKey)
    const saved = stored[ruleStatusKey] as RuleStatusSnapshot | undefined
    if (isIncognito) return saved?.revision ? saved : undefined
    const [config, options] = await settings()
    if (saved?.revision === ruleRevision(config, options)) return saved
  }
  await updateRules(refreshRules).catch(() => {})
  return publishedRuleStatus
}

async function getRuleStatus(): Promise<RuleStatusSnapshot | undefined> {
  if (isIncognito) await pendingRuleUpdate
  const dynamic = await getDynamicRuleStatus()
  if (!dynamic || !Object.values(dynamic.status).includes("incognito")) return dynamic
  const stored = await chrome.storage.local.get(privateRuleStatusKey)
  const scoped = stored[privateRuleStatusKey] as RuleStatusSnapshot | undefined
  if (scoped?.revision !== dynamic.revision) return dynamic
  const status = { ...dynamic.status }
  for (const service of Object.keys(scoped.status)) {
    if (status[service] === "incognito") status[service] = "partial"
  }
  return { revision: dynamic.revision, status }
}

async function validateRuleBudget(options: Settings) {
  try {
    const rules = await supportedRules(dynamicRuleDrafts(await utils.getConfig(), options))
    checkDynamicRuleBudget(rules)
    return { valid: true }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

let refreshQueued = false
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !settingsChanged(changes)) return
  if (settingsNeedReload(changes)) optionsSnapshot = undefined
  else if (optionsSnapshot) optionsSnapshot = optionsSnapshot.then(old => applySettingsSnapshot(old, changes))
  if (!isIncognito && chrome.contextMenus) void refreshMenus().catch(console.error)
  if (refreshQueued) return
  refreshQueued = true
  void updateRules(() => {
    refreshQueued = false
    return refreshRules()
  })
})

chrome.runtime.onInstalled.addListener(details => {
  void updateRules(async () => {
    if (!isIncognito) {
      const saved = await utils.getOptions()
      if (!saved) await services.initDefaults()
      else if (
        details.reason === "update" &&
        (details.previousVersion !== chrome.runtime.getManifest().version ||
          Object.keys(await services.getDefaults()).some(key => !Object.hasOwn(saved, key)) ||
          Object.entries((await utils.getConfig()).services).some(
            ([name, definition]) => !Object.hasOwn(definition.frontends, serviceSettings(saved, name)?.frontend ?? "")
          ))
      ) {
        await services.processUpdate()
      }
      optionsSnapshot = undefined
    }
    await refreshRules()
    if (!isIncognito && chrome.contextMenus) await refreshMenus()
  })
})
chrome.runtime.onStartup.addListener(() => void updateRules(refreshRules))
chrome.tabs.onCreated.addListener(tab => {
  const { id, incognito } = tab
  if (id !== undefined && scopedTabsNeedRules !== false && (isGecko || !!incognito === isIncognito)) {
    void updateRules(async () => {
      // Session rules outlive the worker. Rebuild tab membership on the first
      // tab event after a wake, without reinstalling the saved dynamic rules.
      if (scopedTabsNeedRules !== false) await refreshSessionRules(...(await settings()), { id, incognito })
    })
  }
})
chrome.tabs.onRemoved.addListener(tabId => {
  childNavigations.delete(tabId)
  void updateRules(async () => {
    const index = await sessionRules()
    const updates: Partial<Record<Policy, PolicyUpdate>> = {}
    for (const name of policyNames) {
      const policy = index.policies[name]
      if (!policy.tabs.has(tabId)) continue
      const tabs = new Set(policy.tabs)
      tabs.delete(tabId)
      const drafts = tabs.size ? (await policyDrafts(name, ...(await settings()))).rules : []
      updates[name] = { tabs, drafts }
    }
    await updateSession(index, updates, { tabId, remove: () => true })
  })
})

const redirects = new Map<string, RedirectReceipt>()
const childNavigations = new Map<number, { url: string; opener: Promise<URL | null> }>()
const frameKey = ({ tabId, frameId }: { tabId: number; frameId: number }) => `${tabId}:${frameId}`
const isExtensionPage = (url: URL | null, path: string): url is URL =>
  url?.protocol === extensionUrl.protocol && url.host === extensionUrl.host && url.pathname === path

chrome.webNavigation.onCreatedNavigationTarget?.addListener(({ tabId, sourceTabId, sourceFrameId, url }) => {
  if (childNavigations.size >= 256) {
    const oldest = childNavigations.keys().next().value
    if (oldest !== undefined) childNavigations.delete(oldest)
  }
  const opener = activeOptions()
    .then(async options => {
      if (!options.exceptions.url.length && !options.exceptions.regex.length) return null
      const frame = await chrome.webNavigation.getFrame({ tabId: sourceTabId, frameId: sourceFrameId })
      const source = asUrl(frame?.url)
      return services.isException(source, options) ? source : null
    })
    .catch(() => null)
  childNavigations.set(tabId, { url: url.split("#")[0], opener })
})

// Browser events and the router page's runtime message can arrive on
// different channels. Give the network event time to reach the worker.
const waitingForRedirect = new Map<string, (receipt?: RedirectReceipt) => void>()

async function takeRedirect(key: string) {
  const receipt = redirects.get(key)
  redirects.delete(key)
  if (receipt && Date.now() - receipt.at <= 30000) return receipt
  if (waitingForRedirect.has(key) || waitingForRedirect.size >= 1024) return
  return new Promise<RedirectReceipt | undefined>(resolve => {
    const timer = setTimeout(() => {
      waitingForRedirect.delete(key)
      resolve(undefined)
    }, 1000)
    waitingForRedirect.set(key, next => {
      clearTimeout(timer)
      waitingForRedirect.delete(key)
      resolve(next)
    })
  })
}

chrome.webRequest.onBeforeRedirect.addListener(
  details => {
    if (details.tabId < 0) return
    if (!isExtensionPage(asUrl(details.redirectUrl), `/${routerPath}`)) {
      // A server redirect commits under the destination URL, so consume the
      // allowance using the URL that was actually allowed.
      void finishNavigation(details, true).catch(console.error)
      return
    }
    const now = Date.now()
    // Retain the original request metadata until the extension document claims it.
    for (const [key, request] of redirects) {
      if (now - request.at > 30000 || redirects.size >= 1024) redirects.delete(key)
      else break
    }
    const key = frameKey(details)
    redirects.delete(key)
    const { url, initiator, originUrl, parentFrameId } = details as typeof details & { originUrl?: string }
    const receipt = { url, initiator: initiator ?? originUrl, parentFrameId, at: now }
    // Load cold-worker state while the browser opens the local redirect page.
    if (!optionsSnapshot || !sessionRulesPromise) {
      void Promise.all([activeOptions(), sessionRules()]).catch(console.error)
    }
    const listener = waitingForRedirect.get(key)
    if (listener) listener(receipt)
    else redirects.set(key, receipt)
  },
  {
    urls: ["http://*/*", "https://*/*"],
    types: ["main_frame", "sub_frame"],
  }
)

function allowOriginal(tabId: number, url: URL, type: FrameType) {
  const networkUrl = url.href.split("#")[0]
  const resourceType = type === "main_frame" ? ResourceType.MAIN_FRAME : ResourceType.SUB_FRAME
  const filter = exactUrlFilter(networkUrl)
  return updateRules(async () => {
    const replace = (rule: Rule) =>
      rule.priority === priority.resume &&
      (rule.condition.resourceTypes?.includes(resourceType) ?? false) &&
      rule.condition.urlFilter === filter.urlFilter &&
      rule.condition.regexFilter === filter.regexFilter
    if (filter.regexFilter) {
      const { isSupported } = await dnr.isRegexSupported({ regex: filter.regexFilter, isCaseSensitive: true })
      if (!isSupported) return false
    }
    await replaceTabRules(tabId, replace, [
      {
        priority: priority.resume,
        action: { type: RuleActionType.ALLOW },
        condition: { ...filter, resourceTypes: [resourceType] },
      },
    ])
    return true
  })
}

async function finishNavigation({ tabId, frameId, url }: WebNavigation, serverRedirect = false) {
  const mainFrame = frameId === 0
  if (mainFrame && !serverRedirect) childNavigations.delete(tabId)
  const resourceType = mainFrame ? ResourceType.MAIN_FRAME : ResourceType.SUB_FRAME
  const tabRules = (await sessionRules()).byTab.get(tabId)
  if (!tabRules) return
  const exact = !mainFrame || serverRedirect
  const filter = exact ? exactUrlFilter(url.split("#")[0]) : undefined
  const ids = new Set<number>()
  for (const rule of tabRules) {
    if (rule.priority !== priority.resume || !rule.condition.resourceTypes?.includes(resourceType)) continue
    if (filter && (rule.condition.regexFilter !== filter.regexFilter || rule.condition.urlFilter !== filter.urlFilter))
      continue
    ids.add(rule.id)
  }
  if (ids.size) await updateRules(() => replaceTabRules(tabId, rule => ids.has(rule.id)))
}
const webNavigationFilter = { url: [{ schemes: ["http", "https"] }] }
chrome.webNavigation.onCommitted.addListener(event => {
  void finishNavigation(event).catch(console.error)
}, webNavigationFilter)
chrome.webNavigation.onErrorOccurred.addListener(event => {
  void finishNavigation(event).catch(console.error)
}, webNavigationFilter)

function messagePage(message: "disabled" | "no_instance", url: URL, frontend?: string | null) {
  const params = new URLSearchParams({ message, url: url.href })
  if (frontend) params.set("frontend", frontend)
  return chrome.runtime.getURL(`pages/messages/index.html?${params}`)
}

function navigationResult(url: URL | null, original: URL, options?: Settings) {
  if (url?.origin === noInstanceOrigin) {
    const missing = asUrl(url.searchParams.get("url"))
    return messagePage("no_instance", isWeb(missing) ? missing : original, url.searchParams.get("frontend"))
  }
  if (url && (url.protocol === "http:" || url.protocol === "https:" || appProtocols.has(url.protocol))) return url.href
  if (
    url &&
    options &&
    customDesktopDestination(original, serviceSettings(options, "youtube")?.desktopProtocol) === url.href
  ) {
    return url.href
  }
}

async function retryNavigation(
  request: Extract<NavigationMessage, { message: "retryNavigation" }>
): Promise<NavigationResponse> {
  const url = asUrl(request.url)
  if (!isWeb(url)) return {}
  const [config, stored] = await Promise.all([utils.getConfig(), readSettingsSnapshot()])
  if (!stored) return {}
  let { settings } = stored
  const { picked } = request
  if (picked) {
    const plan = planRedirect(url, "main_frame", null, false, true, settings, config)
    if (
      !plan ||
      plan === "CANCEL" ||
      plan.frontend !== picked.frontend ||
      plan.info?.fixedInstance ||
      (plan.info?.localhost && plan.localhost) ||
      !configuredInstances(settings, picked.frontend)?.includes(picked.instance)
    )
      return {}
    settings = {
      ...settings,
      priorityInstances: { ...settings.priorityInstances, [picked.frontend]: picked.instance },
    }
  }
  if (request.enable) {
    const selection = findServiceFrontend(url, settings, config)
    if (!selection) return {}
    await writeSetting(selection.service, true, "enabled")
  }
  const destination = await services.redirect(url, "main_frame", null, null, false, true, settings, config)
  return destination ? { url: navigationResult(asUrl(destination), url, settings) } : {}
}

async function resolveNavigation(
  sender: chrome.runtime.MessageSender,
  router: URL | null
): Promise<NavigationResponse> {
  const tabId = sender.tab?.id
  if (!isExtensionPage(router, `/${routerPath}`) || tabId === undefined) return {}
  const frameId = sender.frameId ?? 0
  const request = await takeRedirect(frameKey({ tabId, frameId }))
  // The router is web-accessible. Only a browser-observed redirect grants
  // access to the original request, and the receipt is used once.
  const original = asUrl(request?.url)
  if (!request || !isWeb(original)) return {}
  if (!original.hash && router.hash) original.hash = router.hash
  const type = frameId === 0 ? "main_frame" : "sub_frame"
  const [[config, options], { byTab }] = await Promise.all([settings(), sessionRules()])
  const overrides = byTab.get(tabId) ?? []
  const origin = asUrl(request.initiator)
  let parent: URL | null = null
  if (type === "sub_frame" && request.parentFrameId >= 0) {
    try {
      parent = asUrl((await chrome.webNavigation.getFrame({ tabId, frameId: request.parentFrameId }))?.url)
    } catch {
      // The parent may have navigated while the worker was waking up.
    }
  }
  if (type === "main_frame") {
    const child = childNavigations.get(tabId)
    childNavigations.delete(tabId)
    if (child?.url === original.href.split("#")[0]) {
      const opener = await child.opener
      if (opener) {
        const service = findServiceFrontend(original, options, config)?.service
        if (service && findServiceFrontend(opener, options, config, service)?.frontend === null) parent = opener
      }
    }
  }
  const excepted = services.isException(original, options)
  let destination
  if (
    !excepted &&
    !services.isException(parent, options) &&
    !overrides.some(rule => rule.priority === priority.bypass)
  ) {
    destination = await services.redirect(
      new URL(original),
      type,
      origin,
      parent,
      sender.tab?.incognito ?? isIncognito,
      false,
      options,
      config
    )
  }

  if (destination === "CANCEL") return { blocked: true }
  if (!destination && !excepted && isVirtual(original) && type === "main_frame") {
    if (original.origin === noInstanceOrigin) {
      return { url: navigationResult(original, original) }
    }
    return { url: messagePage("disabled", original) }
  }
  if (destination && destination !== original.href) {
    const target = asUrl(destination)
    if (type === "sub_frame" && target?.origin === noInstanceOrigin) {
      return (await allowOriginal(tabId, original, type)) ? { url: original.href } : {}
    }
    const result = navigationResult(target, original, options)
    if (result) {
      if (target && target.protocol !== "http:" && target.protocol !== "https:") {
        const youtube = serviceSettings(options, "youtube")
        const customApp =
          youtube?.frontend === "customDesktopApp" &&
          target.href === customDesktopDestination(original, youtube.desktopProtocol)
        if (type === "sub_frame" || target.protocol === "mpv:" || customApp) return { url: result, requireClick: true }
      }
      return { url: result }
    }
  }
  return (await allowOriginal(tabId, original, type)) ? { url: original.href } : {}
}

const menus: [string, string, "action" | "link"][] = [
  ["settings", "settings", "action"],
  ["switchInstance", "switchInstance", "action"],
  ["copyRaw", "copyOriginal", "action"],
  ["redirect", "redirect", "action"],
  ["reverse", "redirectToOriginal", "action"],
  ["redirectLink", "redirect", "link"],
  ["redirectLinkInNewTab", "redirectInNewTab", "link"],
  ["reverseLink", "redirectToOriginal", "link"],
  ["reverseLinkInNewTab", "redirectToOriginalInNewTab", "link"],
  ["copyRawLink", "copyOriginal", "link"],
  ["bypassLink", "bypass", "link"],
  ["bypassLinkInNewTab", "bypassInNewTab", "link"],
]

let menuState: boolean | undefined
let menuWork = Promise.resolve()
function refreshMenus() {
  const result = menuWork.then(async () => {
    const enabled = (await activeOptions()).linkContextMenu !== false
    if (menuState !== enabled) {
      await createMenus(enabled)
      menuState = enabled
    }
  })
  menuWork = result.catch(() => {})
  return result
}

async function createMenus(contextLinks: boolean) {
  await chrome.contextMenus.removeAll()
  for (const [id, label, context] of menus) {
    if (contextLinks || context !== "link")
      chrome.contextMenus.create({ id, title: chrome.i18n.getMessage(label), contexts: [context] })
  }
}

let clipboardQueue = Promise.resolve()
let pendingCopies = 0
let hasClipboardDocument = false

async function writeClipboard(text: string) {
  const clipboard = globalThis.navigator?.clipboard
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(text)
      return
    } catch {
      // A background document or worker may be unable to use the async clipboard.
    }
  }

  if (typeof document !== "undefined") {
    const input = document.createElement("textarea")
    input.value = text
    document.body.append(input)
    input.select()
    try {
      if (document.execCommand("copy")) return
    } finally {
      input.remove()
    }
  }
  if (!chrome.offscreen) throw new Error("Could not copy the original URL")

  if (!hasClipboardDocument) {
    const url = chrome.runtime.getURL("pages/background/clipboard.html")
    const contexts = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
      documentUrls: [url],
    })
    if (!contexts.length) {
      await chrome.offscreen.createDocument({
        url,
        reasons: [chrome.offscreen.Reason.CLIPBOARD],
        justification: "Copy the original URL when requested",
      })
    }
    hasClipboardDocument = true
  }
  const result: { copied?: boolean } | undefined = await chrome.runtime.sendMessage({ message: "clipboard", text })
  if (!result?.copied) throw new Error("Could not copy the original URL")
}

function copy(text: string) {
  pendingCopies++
  const completed = clipboardQueue
    .then(() => writeClipboard(text))
    .finally(async () => {
      if (--pendingCopies === 0 && hasClipboardDocument) {
        hasClipboardDocument = false
        await chrome.offscreen.closeDocument().catch(console.error)
      }
    })
  clipboardQueue = completed.catch(() => {})
  return completed
}

const rotationLifetime = 10 * 60 * 1000
type Rotation = { visited: string[]; expires: number }
let switchingQueue: Promise<unknown> = Promise.resolve()

function switchTabInstance(tabId: number, expectedUrl: string, request: InstanceSwitchRequest = {}) {
  const result = switchingQueue.then(async () => {
    const tab = await chrome.tabs.get(tabId)
    const url = asUrl(tab.url)
    if (!url || url.href !== expectedUrl) return false
    const plan = await services.switchInstance(url, request)
    if (!plan) return false
    if (request.preferredInstance !== undefined && !plan.candidates.includes(request.preferredInstance)) return false

    const key = `instanceRotation/${tab.incognito ? "private" : "regular"}/${plan.frontend}`
    const storage = chrome.storage.session
    const saved = (await storage.get(key))[key] as Rotation | undefined
    const candidates = new Set(plan.candidates)
    const visited = new Set(
      saved && saved.expires > Date.now() ? saved.visited.filter(instance => candidates.has(instance)) : []
    )
    let choices = plan.candidates.filter(instance => !visited.has(instance))
    if (!choices.length) {
      visited.clear()
      choices = plan.candidates
    }
    const next = request.preferredInstance ?? utils.getRandomInstance(choices)
    if (!next) return false
    const destination = navigationResult(asUrl(`${next.replace(/\/+$/, "")}${plan.suffix}`), url)
    if (!destination) return false

    await chrome.tabs.update(tabId, { url: destination })
    if (request.removeCurrent && plan.current) {
      await editSettingList(plan.frontend, instances => instances.filter(instance => instance !== plan.current))
    }
    if (plan.current) visited.add(plan.current)
    visited.add(next)
    await storage.set({ [key]: { visited: [...visited], expires: Date.now() + rotationLifetime } }).catch(console.error)
    return true
  })
  switchingQueue = result.catch(() => {})
  return result
}

async function handleAction(action: string, tab?: chrome.tabs.Tab, linkUrl?: string) {
  if (action === "settings") return chrome.runtime.openOptionsPage()
  const url = asUrl(linkUrl ?? tab?.url)
  if (!url) return
  const operation = action.replace(/Link(?:InNewTab)?$/, "")
  if (operation === "copyRaw") {
    const result = await services.reverse(url)
    if (result) await copy(result)
    return
  }
  if (operation === "switchInstance") {
    return tab?.id === undefined ? false : switchTabInstance(tab.id, url.href)
  }
  let result
  let options: Settings | undefined
  if (operation === "reverse") result = await services.reverse(url)
  else if (operation === "bypass") result = url.href
  else if (operation === "redirect") {
    const [config, saved] = await settings()
    options = saved
    result = await services.redirect(url, "main_frame", null, null, tab?.incognito, true, saved, config)
  }
  if (!result) return false
  const destination = navigationResult(asUrl(result), url, options)
  if (!destination) return false
  if (action.endsWith("InNewTab"))
    tab = await chrome.tabs.create({ windowId: tab?.windowId, index: tab ? tab.index + 1 : undefined })
  if (tab?.id === undefined) return
  const targetTab = tab.id
  if (operation === "reverse" || operation === "bypass") {
    await updateRules(() => replaceTabRules(targetTab, () => true, [bypassRule]))
  } else if (operation === "redirect" && !linkUrl) {
    await updateRules(() => replaceTabRules(targetTab, rule => rule.priority === priority.bypass))
  }
  await chrome.tabs.update(tab.id, { url: destination })
  return true
}

chrome.commands?.onCommand.addListener((command, tab) => {
  void handleAction(command, tab).catch(console.error)
})
chrome.contextMenus?.onClicked.addListener((info, tab) => {
  void handleAction(String(info.menuItemId), tab, info.linkUrl).catch(console.error)
})

chrome.omnibox?.onInputEntered.addListener((text, disposition) => {
  const url = `https://search.libredirect.invalid/?${new URLSearchParams({ q: text })}`
  void (disposition === "currentTab"
    ? chrome.tabs.update({ url })
    : chrome.tabs.create({ url, active: disposition === "newForegroundTab" }))
})

chrome.runtime.onMessage.addListener((request: NavigationMessage | undefined, sender, respond) => {
  if (!request || sender.id !== chrome.runtime.id) return
  const page = asUrl(sender.url)
  let result
  if (request.message === "resolveNavigation") {
    result = resolveNavigation(sender, page)
  } else if (request.message === "retryNavigation" && isExtensionPage(page, "/pages/messages/index.html")) {
    result = retryNavigation(request)
  } else if (request.message === "getRuleStatus" || request.message === "validateRuleBudget") {
    if (isExtensionPage(page, "/pages/options/index.html")) {
      result = request.message === "getRuleStatus" ? getRuleStatus() : validateRuleBudget(request.settings)
    }
  } else if (
    isExtensionPage(page, "/pages/popup/index.html") &&
    !page.search &&
    !page.hash &&
    (request.message === "reverse" || request.message === "redirect" || request.message === "switchInstance") &&
    Number.isInteger(request.tabId)
  ) {
    if (request.message === "switchInstance") {
      result = switchTabInstance(request.tabId, request.expectedUrl, request).then(ready => ({ ready }))
    } else {
      result = chrome.tabs.get(request.tabId).then(async tab => ({
        ready: asUrl(tab.url)?.href === request.expectedUrl && (await handleAction(request.message, tab)) === true,
      }))
    }
  }
  if (result) {
    result.then(respond, error => {
      console.error(error)
      respond({})
    })
    return true
  }
})

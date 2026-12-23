import {
  applySettingsSnapshot,
  editSettingList,
  hasConfiguredInstance,
  readSettingsSnapshot,
  settingsChanged,
  settingsNeedReload,
  writeSetting,
} from "../../assets/javascripts/settings.ts"
import type { SettingsSnapshot } from "../../assets/javascripts/settings.ts"
import { customDesktopDestination } from "../../assets/javascripts/desktop-apps.ts"
import {
  compileExceptionPattern,
  domainMatches,
  exceptionUrl,
  isVirtual,
  noInstanceOrigin,
  ruleRevision,
} from "../../assets/javascripts/targets.ts"
import {
  canChooseRedirectInstance,
  findServiceFrontend,
  planRedirect,
  previousInstanceRequest,
} from "../../assets/javascripts/service-selection.ts"
import utils, { instancePath, instanceUrl } from "../../assets/javascripts/utils.ts"
import services from "../../assets/javascripts/services.ts"
import { registerInstanceProbes } from "./instance-probe.ts"
import {
  configuredInstances,
  isRecord,
  privateRuleStatusKey,
  ruleStatusKey,
  serviceSettings,
} from "../../assets/javascripts/types.ts"
import {
  checkDynamicRuleBudget,
  dynamicRuleDrafts,
  frameTypes,
  imageRules,
  navigationRules,
  priority,
  resumeUrlFilters,
  ResourceType,
  RuleActionType,
  ruleOwners,
  routerPath,
  supportedRules,
  widgetScriptRules,
} from "./rules.ts"

import type {
  Config,
  ExceptionCoverage,
  InstanceSwitchRequest,
  NavigationMessage,
  NavigationResponse,
  RedirectAvailability,
  RedirectInstanceChoice,
  RuleStatuses,
  RuleStatusSnapshot,
  Settings,
} from "../../assets/javascripts/types.ts"
import type { RuleDraft } from "./rules.ts"

type Rule = chrome.declarativeNetRequest.Rule
type WebNavigation = Pick<chrome.webNavigation.WebNavigationFramedCallbackDetails, "tabId" | "frameId" | "url"> & {
  documentId?: string
}
type RedirectReceipt = Pick<chrome.webRequest.OnBeforeRedirectDetails, "url" | "initiator" | "parentFrameId"> & {
  record: RedirectRecord
  sourceDocument?: Promise<URL | null>
  opener?: Promise<URL | null>
}
type RedirectRecord = {
  at: number
  receipt?: RedirectReceipt
  superseded?: true
  tabDocument?: URL
  frameCommit?: WebNavigation
}
type CurrentRouter = () => boolean | Promise<boolean>
type RedirectClaim = { receipt?: RedirectReceipt; timedOut?: true }
type RoutedDocument = {
  claim: Promise<RedirectClaim>
  response?: Promise<NavigationResponse>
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

type TabRuleUpdate = {
  tabId: number
  remove: (rule: Rule) => boolean
  add?: readonly RuleDraft[]
  restore?: readonly Rule[]
}
type StagedTabRules = { previous: Rule[]; expired: Set<number>; closed: boolean }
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
type PendingTabNavigation = { ruleId: number; url: string }
const pendingNavigations = new WeakMap<Rule, PendingTabNavigation | null>()
const pendingNavigationKey = (tabId: number, rule: Rule) =>
  `${rule.priority === priority.bypass ? "pendingBypass" : "pendingOriginalNavigation"}/${tabId}`
const tracksTabNavigation = (rule: Rule) =>
  rule.priority === priority.bypass || rule.priority === priority.originalNavigation

async function readPendingTabNavigation(tabId: number, rule: Rule) {
  const cached = pendingNavigations.get(rule)
  if (cached !== undefined) return cached
  const key = pendingNavigationKey(tabId, rule)
  const stored = (await chrome.storage.session.get(key))[key] as PendingTabNavigation | undefined
  const pending = stored?.ruleId === rule.id && typeof stored.url === "string" ? stored : null
  pendingNavigations.set(rule, pending)
  return pending
}

async function savePendingTabNavigation(tabId: number, rule: Rule, url: string) {
  const pending = { ruleId: rule.id, url: url.split("#", 1)[0] }
  await chrome.storage.session.set({ [pendingNavigationKey(tabId, rule)]: pending })
  pendingNavigations.set(rule, pending)
}

async function clearPendingTabNavigation(tabId: number, rule: Rule) {
  pendingNavigations.set(rule, null)
  await chrome.storage.session.remove([pendingNavigationKey(tabId, rule)])
}
const extensionUrl = new URL(chrome.runtime.getURL(""))
const isGecko = extensionUrl.protocol === "moz-extension:"
const profilePolicies: ("private" | "regular")[] = isGecko
  ? ["private", "regular"]
  : [isIncognito ? "private" : "regular"]
const asUrl = (value?: string | null) => (value ? URL.parse(value) : null)
const isWeb = (url: URL | null): url is URL => url?.protocol === "https:" || url?.protocol === "http:"
const appProtocols = new Set(["freetube:", "tubehaus:", "opentubex:", "yattee:", "geo:", "mpv:"])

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

// A tab-scoped rule can be shared by several frames. Its owners must survive a worker restart.
const resumeFrames = new WeakMap<Rule, Map<number, symbol>>()
const resumeOwnersKey = (tabId: number) => `resumeOwners/${tabId}`

function isIframeResumeRule(rule: Rule) {
  return rule.priority === priority.resume && rule.condition.resourceTypes?.includes(ResourceType.SUB_FRAME)
}

async function restoreResumeOwners(index: SessionRules) {
  const tabs = [...index.byTab].filter(([, rules]) => rules.some(isIframeResumeRule))
  if (!tabs.length) return
  const stored = await chrome.storage.session.get(tabs.map(([tabId]) => resumeOwnersKey(tabId)))
  for (const [tabId, rules] of tabs) {
    const entries: unknown = stored[resumeOwnersKey(tabId)]
    if (!isRecord(entries)) continue
    for (const rule of rules) {
      if (!isIframeResumeRule(rule)) continue
      const frameIds = entries[rule.id]
      if (!Array.isArray(frameIds)) continue
      const owners = new Map<number, symbol>()
      for (const id of frameIds) {
        if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) owners.set(id, Symbol())
      }
      if (owners.size) resumeFrames.set(rule, owners)
    }
  }
}

function saveResumeOwners(tabId: number, index: SessionRules) {
  const entries: Record<string, number[]> = {}
  for (const rule of index.byTab.get(tabId) ?? []) {
    if (!isIframeResumeRule(rule)) continue
    const owners = resumeFrames.get(rule)
    if (owners?.size) entries[rule.id] = [...owners.keys()]
  }
  const key = resumeOwnersKey(tabId)
  const storage = chrome.storage.session
  return (Object.keys(entries).length ? storage.set({ [key]: entries }) : storage.remove(key)).catch(console.error)
}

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
      await restoreResumeOwners(index).catch(console.error)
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
    for (const rule of sparse.restore ?? []) {
      current.push(rule)
      addRules.push(rule)
    }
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
  return addRules
}

async function replaceTabRules(tabId: number, remove: TabRuleUpdate["remove"], add?: readonly RuleDraft[]) {
  return updateSession(await sessionRules(), {}, { tabId, remove, add })
}

let activeDynamicRules: { signature: string; status: RuleStatuses } | undefined
type RuleStatusPublication = {
  key: string
  current?: RuleStatusSnapshot
  published?: RuleStatusSnapshot
  retrying?: boolean
}
const dynamicStatus: RuleStatusPublication = { key: ruleStatusKey }
const privateStatus: RuleStatusPublication = { key: privateRuleStatusKey }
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
  const services = policy === "private" ? ruleOwners(drafts) : new Set<string>()
  const rejected = new Set<string>()
  let supported: RuleDraft[]
  try {
    supported = await supportedRules(
      drafts,
      policy === "private"
        ? (service, _, accepted) => {
            if (!accepted) rejected.add(service)
          }
        : undefined
    )
  } catch (error) {
    if (policy === "private") await publishPrivateRuleStatus({ revision, services, rejected }, true)
    throw error
  }
  const rules =
    policy === "regular"
      ? supported.map(rule => ({
          ...rule,
          priority: priority.regular,
          action: { type: RuleActionType.ALLOW },
        }))
      : supported
  compiledPolicies[policy] = { revision, rules, services, rejected }
  return compiledPolicies[policy]
}

async function publishPrivateRuleStatus(policy: Omit<CompiledPolicy, "rules">, failed: boolean) {
  const degraded = failed ? policy.services : policy.rejected
  const status: RuleStatuses = Object.fromEntries([...degraded].sort().map(service => [service, "partial"]))
  await publishRuleStatus(privateStatus, { revision: policy.revision, status, ...(failed && { retryRequired: true }) })
}

async function publishRuleStatus(publication: RuleStatusPublication, snapshot: RuleStatusSnapshot) {
  const current = publication.current
  if (
    current?.revision !== snapshot.revision ||
    current.retryRequired !== snapshot.retryRequired ||
    (current.status !== snapshot.status && JSON.stringify(current.status) !== JSON.stringify(snapshot.status))
  ) {
    publication.current = snapshot
  }
  await flushRuleStatus(publication)
}

async function flushRuleStatus(publication: RuleStatusPublication, retry = true) {
  const snapshot = publication.current
  if (!snapshot || snapshot === publication.published) return
  try {
    await chrome.storage.local.set({ [publication.key]: snapshot })
    publication.published = snapshot
  } catch (error) {
    console.error(error)
    if (retry && !publication.retrying) {
      publication.retrying = true
      setTimeout(() => {
        void updateRules(async () => {
          publication.retrying = false
          await flushRuleStatus(publication, false)
        })
      }, 100)
    }
  }
}

function enabledRuleServices(config: Config, options: Settings) {
  return Object.keys(config.services).filter(name => serviceSettings(options, name)?.enabled)
}

type DynamicRulePlan = { rules: RuleDraft[]; status: RuleStatuses }
let dynamicPlan: { revision: string; signature: string; ready: Promise<DynamicRulePlan> } | undefined

function prepareDynamicRules(config: Config, options: Settings) {
  const revision = ruleRevision(config, options)
  if (dynamicPlan?.revision === revision) return dynamicPlan
  // Persisted guarded rules cover the first request from a new private tab.
  const drafts = dynamicRuleDrafts(config, options)
  const scopes = enabledRuleServices(config, options).map(
    name =>
      [name, !!(options.redirectOnlyInIncognito || serviceSettings(options, name).redirectOnlyInIncognito)] as const
  )
  const signature = JSON.stringify([drafts, scopes])
  if (dynamicPlan?.signature === signature) {
    dynamicPlan.revision = revision
    return dynamicPlan
  }

  const installed = new Set<string>()
  const rejected = new Set<string>()
  const ready = supportedRules(drafts, (service, rule, accepted) => {
    if (!accepted) rejected.add(service)
    else if (rule.action.type === RuleActionType.REDIRECT || rule.action.type === RuleActionType.BLOCK) {
      installed.add(service)
    }
  })
    .then(rules => {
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
      return { rules, status }
    })
    .catch(error => {
      if (dynamicPlan?.ready === ready) dynamicPlan = undefined
      throw error
    })
  dynamicPlan = { revision, signature, ready }
  return dynamicPlan
}

async function applyDynamicRules(config: Config, options: Settings) {
  const plan = prepareDynamicRules(config, options)
  const { rules, status } = await plan.ready
  if (activeDynamicRules?.signature === plan.signature) return activeDynamicRules.status
  checkDynamicRuleBudget(rules)
  const addRules = rules.map((rule, index) => ({ ...rule, id: index + 1 }))
  const install = async () => {
    const previous = await dnr.getDynamicRules()
    await dnr.updateDynamicRules({
      removeRuleIds: previous.map(rule => rule.id),
      addRules,
    })
  }
  try {
    // A rejected atomic update leaves the old rules in place. Retry before publishing a failure.
    await install().catch(install)
  } catch (error) {
    if (dynamicPlan === plan) dynamicPlan = undefined
    throw error
  }
  activeDynamicRules = { signature: plan.signature, status }
  return status
}

async function refreshSessionRules(config: Config, options: Settings, openedTab?: { id: number; incognito?: boolean }) {
  const updates: Partial<Record<Policy, PolicyUpdate>> = {}
  let privatePolicy: CompiledPolicy | undefined
  let needsRules = false
  let failed = false
  try {
    for (const policy of profilePolicies) {
      const compiled = await policyDrafts(policy, config, options)
      if (policy === "private") privatePolicy = compiled
      updates[policy] = { tabs: new Set(), drafts: compiled.rules }
      needsRules ||= compiled.rules.length > 0
    }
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
    scopedTabsNeedRules = undefined
    appliedRuleRevision = undefined
    failed = true
    throw error
  } finally {
    if (privatePolicy) await publishPrivateRuleStatus(privatePolicy, failed)
  }
}

async function refreshRules() {
  const [config, options] = await settings()
  const revision = ruleRevision(config, options)
  if (revision === appliedRuleRevision) {
    await flushRuleStatus(dynamicStatus)
    await flushRuleStatus(privateStatus)
    return
  }

  let status: RuleStatuses | undefined
  let retryRequired: true | undefined
  try {
    if (!isIncognito) status = await applyDynamicRules(config, options)
    await refreshSessionRules(config, options)
    appliedRuleRevision = revision
  } catch (error) {
    appliedRuleRevision = undefined
    retryRequired = true
    if (!isIncognito) {
      status = status
        ? Object.fromEntries(
            Object.entries(status).map(([service, state]) => [service, state === "incognito" ? "partial" : state])
          )
        : Object.fromEntries(enabledRuleServices(config, options).map(name => [name, "error"]))
    }
    throw error
  } finally {
    // Incognito extension pages read this shared acknowledgement.
    if (status) await publishRuleStatus(dynamicStatus, { revision, status, ...(retryRequired && { retryRequired }) })
  }
}

async function getDynamicRuleStatus(): Promise<RuleStatusSnapshot | undefined> {
  if (!isIncognito) {
    await pendingRuleUpdate
    if (appliedRuleRevision) {
      if (dynamicStatus.current !== dynamicStatus.published) await updateRules(() => flushRuleStatus(dynamicStatus))
      return dynamicStatus.current
    }
  }
  if (isIncognito || !dynamicStatus.current) {
    const stored = await chrome.storage.local.get(ruleStatusKey)
    const saved = stored[ruleStatusKey] as RuleStatusSnapshot | undefined
    if (isIncognito) return saved?.revision ? saved : undefined
    const [config, options] = await settings()
    if (
      saved?.revision === ruleRevision(config, options) &&
      !saved.retryRequired &&
      !Object.values(saved.status).includes("error")
    )
      return saved
  }
  await updateRules(refreshRules).catch(() => {})
  return dynamicStatus.current
}

async function getRuleStatus(): Promise<RuleStatusSnapshot | undefined> {
  if (isIncognito) await pendingRuleUpdate
  const dynamic = await getDynamicRuleStatus()
  if (!dynamic || !Object.values(dynamic.status).includes("incognito")) return dynamic
  if (privateStatus.current !== privateStatus.published) await updateRules(() => flushRuleStatus(privateStatus))
  let scoped =
    privateStatus.current?.revision === dynamic.revision
      ? privateStatus.current
      : ((await chrome.storage.local.get(privateRuleStatusKey))[privateRuleStatusKey] as RuleStatusSnapshot | undefined)
  if (scoped?.revision !== dynamic.revision) return dynamic
  if (isIncognito && scoped.retryRequired) {
    const refreshed = await updateRules(refreshRules).then(
      () => privateStatus.current,
      () => undefined
    )
    if (refreshed?.revision === dynamic.revision) scoped = refreshed
  }
  const status = { ...dynamic.status }
  for (const service of Object.keys(scoped.status)) {
    if (status[service] === "incognito") status[service] = "partial"
  }
  return { ...dynamic, status }
}

async function checkRuleBudget(config: Config, options: Settings) {
  const { rules } = await prepareDynamicRules(config, options).ready
  checkDynamicRuleBudget(rules)
}

async function getExceptionCoverage(): Promise<ExceptionCoverage> {
  await pendingRuleUpdate
  const { url = [], regex = [] } = (await activeOptions()).exceptions ?? {}
  if (!url.length && !regex.length) return { navigationOnly: [], navigationOnlyUrls: [], unavailableUrls: [] }
  const nativeRegex = new Set<string>()
  const nativeUrls = new Set<string>()
  for (const rule of await dnr.getDynamicRules()) {
    if (rule.priority !== priority.exception) continue
    const { regexFilter, urlFilter } = rule.condition
    if (regexFilter) nativeRegex.add(regexFilter)
    if (urlFilter) nativeUrls.add(urlFilter)
  }
  const navigationOnlyUrls: string[] = []
  const unavailableUrls: string[] = []
  for (const value of url) {
    const original = exceptionUrl(value)
    if (!original) {
      unavailableUrls.push(value)
      continue
    }
    const filters = resumeUrlFilters(original.href)
    const [filter] = filters
    const native = filter.regexFilter ? nativeRegex.has(filter.regexFilter) : nativeUrls.has(filter.urlFilter ?? "")
    if (native && filters.length === 1) continue
    if (await canInstallResumeFilters(filters)) navigationOnlyUrls.push(value)
    else unavailableUrls.push(value)
  }
  return {
    navigationOnly: regex.filter(pattern => !nativeRegex.has(pattern) && compileExceptionPattern(pattern)),
    navigationOnlyUrls,
    unavailableUrls,
  }
}

async function validateRuleBudget(options: Settings) {
  try {
    await checkRuleBudget(await utils.getConfig(), options)
    return { valid: true }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

function saveWithRuleBudget(edit: (validate: (options: Settings) => Promise<void>) => Promise<boolean>) {
  return updateRules(async () => {
    try {
      const config = await utils.getConfig()
      let validated: string | undefined
      const saved = await edit(async options => {
        const revision = ruleRevision(config, options)
        if (revision === validated) return
        await checkRuleBudget(config, options)
        validated = revision
      })
      return { valid: saved }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  })
}

function hasInstanceList(frontend: string, config: Config) {
  return (
    typeof frontend === "string" &&
    Object.values(config.services).some(
      service => Object.hasOwn(service.frontends, frontend) && service.frontends[frontend].instanceList
    )
  )
}

async function editInstances({
  frontend,
  add,
  remove,
  pickContext,
}: Extract<NavigationMessage, { message: "editInstances" }>) {
  const config = await utils.getConfig()
  if (
    !hasInstanceList(frontend, config) ||
    !Array.isArray(add) ||
    (remove !== "all" && (!Array.isArray(remove) || remove.some(url => typeof url !== "string")))
  )
    return { valid: false }
  const additions: string[] = []
  for (const value of add) {
    const url = typeof value === "string" && instanceUrl(value)
    if (!url) return { valid: false }
    additions.push(utils.protocolHost(url))
  }
  const removed = remove === "all" ? undefined : new Set(remove)
  return saveWithRuleBudget(validate =>
    editSettingList(
      frontend,
      current => [...(removed ? current.filter(url => !removed.has(url)) : []), ...additions],
      undefined,
      async options => {
        if (pickContext && options.fetchInstances !== pickContext.source) throw new Error("Instance directory changed")
        await validate(options)
      },
      { expected: pickContext }
    )
  )
}

async function saveRuleSetting(section: string, value: string | boolean | null, field?: string) {
  const config = await utils.getConfig()
  if (section === "priorityInstances") {
    if (!field || !hasInstanceList(field, config) || (typeof value !== "string" && value !== null))
      return { valid: false }
  } else if (field === undefined) {
    if (section !== "redirectOnlyInIncognito" || typeof value !== "boolean") return { valid: false }
  } else {
    if (typeof field !== "string" || !Object.hasOwn(config.services, section)) return { valid: false }
    const definition = config.services[section]
    const twitterImageSetting = section === "twitter" && field === "disableTwimg"
    if (!twitterImageSetting && !Object.hasOwn(definition.options, field)) return { valid: false }
    const defaultValue = twitterImageSetting ? false : definition.options[field as keyof typeof definition.options]
    const googleWwwOnly = field === "redirectGoogle" && value === "www"
    if (defaultValue === undefined || (!googleWwwOnly && typeof value !== typeof defaultValue)) return { valid: false }
    if (field === "frontend" && (typeof value !== "string" || !Object.hasOwn(definition.frontends, value))) {
      return { valid: false }
    }
  }
  return saveWithRuleBudget(validate => writeSetting(section, value, field, validate))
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
    if (!isIncognito && chrome.contextMenus) void refreshMenus().catch(console.error)
    await refreshRules()
  })
})
chrome.runtime.onStartup.addListener(() => {
  void updateRules(refreshRules)
  if (!isIncognito && chrome.contextMenus) void refreshMenus().catch(console.error)
})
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
  tabDocuments.delete(tabId)
  const staged = stagedTabRules.get(tabId)
  if (staged) staged.closed = true
  discardTabRedirects(tabId)
  void updateRules(async () => {
    const index = await sessionRules()
    const tabRules = index.byTab.get(tabId)
    const updates: Partial<Record<Policy, PolicyUpdate>> = {}
    for (const name of policyNames) {
      const policy = index.policies[name]
      if (!policy.tabs.has(tabId)) continue
      const tabs = new Set(policy.tabs)
      tabs.delete(tabId)
      const drafts = tabs.size
        ? policy.rules.map(({ id: _, condition: { tabIds: _tabs, ...condition }, ...rule }) => ({
            ...rule,
            condition,
          }))
        : []
      updates[name] = { tabs, drafts }
    }
    await updateSession(index, updates, { tabId, remove: () => true })
    if (tabRules?.some(isIframeResumeRule)) await saveResumeOwners(tabId, index)
    await Promise.all(tabRules?.filter(tracksTabNavigation).map(rule => clearPendingTabNavigation(tabId, rule)) ?? [])
  })
})

const redirects = new Map<string, RedirectRecord>()
const redirectLifetime = 30000
const redirectWait = 3000
const redirectFrameRecheckDelays = [20, 50, 100]
const routedDocuments = new Map<string, RoutedDocument>()
const childNavigations = new Map<number, { url: string; opener: Promise<URL | null> }>()
const stagedTabRules = new Map<number, StagedTabRules>()
// Keep the preceding web document available after the local router commits.
const tabDocuments = new Map<number, URL>()
const frameKey = ({ tabId, frameId }: { tabId: number; frameId: number }) => `${tabId}:${frameId}`
const isExtensionPage = (url: URL | null, path: string): url is URL =>
  url?.protocol === extensionUrl.protocol && url.host === extensionUrl.host && url.pathname === path

function readFrameUrl(tabId: number, frameId: number) {
  return chrome.webNavigation.getFrame({ tabId, frameId }).then(
    frame => asUrl(frame?.url),
    () => null
  )
}

async function readCurrentFrame(tabId: number, frameId: number) {
  const webFrame = chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => null)
  const readContexts = () => chrome.runtime.getContexts?.({ tabIds: [tabId], frameIds: [frameId] }).catch(() => [])
  // On Chromium, the extension-context lookup usually supplies the router's document.
  const extensionFrames = isGecko ? undefined : readContexts()
  const frame = await webFrame
  if (frame) return frame

  // Prefer the webNavigation result when the tab already committed a web page.
  const contexts = (await (extensionFrames ?? readContexts())) ?? []
  const [context] = contexts
  if (contexts.length !== 1 || !context?.documentUrl) return null
  return { url: context.documentUrl, documentId: context.documentId }
}

async function hasExceptedAncestor(tabId: number, parentFrameId: number, options: Settings) {
  const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null)
  if (!frames) return false
  const byId = new Map(frames.map(frame => [frame.frameId, frame]))
  let ancestor = byId.get(parentFrameId)
  while (ancestor) {
    byId.delete(ancestor.frameId)
    ancestor = byId.get(ancestor.parentFrameId)
    if (ancestor && services.isException(ancestor.url, options)) return true
  }
  return false
}

function routerIsCurrent(
  record: RedirectRecord,
  tabId: number,
  frameId: number,
  documentId?: string
): boolean | Promise<boolean> {
  if (record.superseded) return false
  const tabDocument = tabDocuments.get(tabId)
  const frameCommit = record.frameCommit
  if (record.tabDocument === tabDocument && !frameCommit) return true
  // The network and commit events can arrive in either order. Only consult
  // the live frame when a commit might have replaced the router.
  return readCurrentFrame(tabId, frameId).then(frame => {
    if (record.superseded) return false
    if (tabDocuments.get(tabId) !== tabDocument || record.frameCommit !== frameCommit) {
      return routerIsCurrent(record, tabId, frameId, documentId)
    }
    if (!frame) return false
    if (
      !isExtensionPage(asUrl(frame.url), `/${routerPath}`) ||
      (documentId && frame.documentId && documentId !== frame.documentId)
    ) {
      record.superseded = true
      return false
    }
    record.tabDocument = tabDocument
    record.frameCommit = undefined
    return true
  })
}

function rememberTabDocument({ tabId, frameId, url }: WebNavigation) {
  if (frameId !== 0) return
  const document = asUrl(url)
  if (!isWeb(document)) return
  tabDocuments.delete(tabId)
  tabDocuments.set(tabId, document)
  if (tabDocuments.size > 256) {
    const oldest = tabDocuments.keys().next().value
    if (oldest !== undefined) tabDocuments.delete(oldest)
  }
}

chrome.webNavigation.onCreatedNavigationTarget?.addListener(({ tabId, sourceTabId, sourceFrameId, url }) => {
  if (childNavigations.size >= 256) {
    const oldest = childNavigations.keys().next().value
    if (oldest !== undefined) childNavigations.delete(oldest)
  }
  const opener = readFrameUrl(sourceTabId, sourceFrameId)
  childNavigations.set(tabId, { url: url.split("#")[0], opener })
})

// Browser events and the router page's runtime message can arrive on
// different channels. Give the network event time to reach the worker.
type RedirectWaiter = { documentId?: string; finish: (claim: RedirectClaim) => void }
type FrameWaiters = { tabId: number; frameId: number; waiters: Set<RedirectWaiter>; revision: number; checking?: true }
const waitingForRedirect = new Map<string, FrameWaiters>()

function discardTabRedirects(tabId: number) {
  const prefix = `${tabId}:`
  for (const [key, record] of redirects) {
    if (!key.startsWith(prefix)) continue
    record.superseded = true
    redirects.delete(key)
  }
  for (const [key, waiting] of waitingForRedirect) {
    if (key.startsWith(prefix)) {
      waitingForRedirect.delete(key)
      for (const waiter of waiting.waiters) waiter.finish({})
    }
  }
  for (const key of routedDocuments.keys()) {
    if (key.startsWith(prefix)) routedDocuments.delete(key)
  }
}

function offerRedirect(key: string, waiting: FrameWaiters, recheck = 0) {
  const record = redirects.get(key)
  const receipt = record?.receipt
  if (!record || !receipt || waiting.checking || !waiting.waiters.size) return

  const deliver = (winner: RedirectWaiter) => {
    record.receipt = undefined
    for (const waiter of waiting.waiters) waiter.finish(waiter === winner ? { receipt } : {})
  }

  const waiters = [...waiting.waiters]
  if (waiters.length === 1 && !waiters[0].documentId) {
    deliver(waiters[0])
    return
  }
  const revision = waiting.revision
  const tabDocument = tabDocuments.get(waiting.tabId)
  const frameCommit = record.frameCommit
  waiting.checking = true
  // An older router can still have a pending message when the new browser
  // document opens. Leave the receipt unclaimed until its live waiter arrives.
  void readCurrentFrame(waiting.tabId, waiting.frameId).then(frame => {
    waiting.checking = undefined
    if (waitingForRedirect.get(key) !== waiting) return
    if (
      revision !== waiting.revision ||
      tabDocuments.get(waiting.tabId) !== tabDocument ||
      record.frameCommit !== frameCommit ||
      redirects.get(key) !== record ||
      record.receipt !== receipt
    ) {
      offerRedirect(key, waiting)
      return
    }
    let winner: RedirectWaiter | undefined
    if (isExtensionPage(asUrl(frame?.url), `/${routerPath}`)) {
      winner = frame?.documentId
        ? (waiters.find(waiter => waiter.documentId === frame.documentId) ??
          waiters.findLast(waiter => !waiter.documentId))
        : waiters.at(-1)
    }
    if (winner) {
      record.tabDocument = tabDocument
      record.frameCommit = undefined
      deliver(winner)
      return
    }

    // The router message can arrive before the browser exposes its document.
    const delay = redirectFrameRecheckDelays[recheck]
    if (delay !== undefined) {
      setTimeout(() => {
        if (
          waitingForRedirect.get(key) === waiting &&
          waiting.revision === revision &&
          redirects.get(key) === record &&
          record.receipt === receipt
        ) {
          offerRedirect(key, waiting, recheck + 1)
        }
      }, delay)
    }
  })
}

async function takeRedirect(tabId: number, frameId: number, documentId?: string): Promise<RedirectClaim> {
  const key = frameKey({ tabId, frameId })
  let waiting = waitingForRedirect.get(key)
  const record = redirects.get(key)
  if (record) {
    if (Date.now() - record.at > redirectLifetime) {
      record.superseded = true
      redirects.delete(key)
    } else if (record.receipt && !waiting && !documentId) {
      const receipt = record.receipt
      record.receipt = undefined
      return { receipt }
    }
  }
  if (waiting ? waiting.waiters.size >= 4 : waitingForRedirect.size >= 1024) return {}
  if (!waiting) {
    waiting = { tabId, frameId, waiters: new Set(), revision: 0 }
    waitingForRedirect.set(key, waiting)
  }
  const frame = waiting
  return new Promise<RedirectClaim>(resolve => {
    const waiter: RedirectWaiter = {
      documentId,
      finish(claim) {
        clearTimeout(timer)
        frame.waiters.delete(waiter)
        frame.revision++
        if (waitingForRedirect.get(key) === frame) {
          if (frame.waiters.size) offerRedirect(key, frame)
          else waitingForRedirect.delete(key)
        }
        resolve(claim)
      },
    }
    const timer = setTimeout(() => waiter.finish({ timedOut: true }), redirectWait)
    frame.waiters.add(waiter)
    frame.revision++
    offerRedirect(key, frame)
  })
}

async function claimRedirect(tabId: number, frameId: number, documentId?: string) {
  const claim = await takeRedirect(tabId, frameId, documentId)
  const { receipt } = claim
  if (receipt && frameId === 0) {
    const child = childNavigations.get(tabId)
    childNavigations.delete(tabId)
    if (child?.url === receipt.url.split("#")[0]) receipt.opener = child.opener
  }
  return claim
}

chrome.webRequest.onBeforeRedirect.addListener(
  details => {
    if (details.tabId < 0) return
    const target = asUrl(details.redirectUrl)
    if (details.frameId === 0 && isWeb(target)) {
      const child = childNavigations.get(details.tabId)
      if (child?.url === details.url.split("#")[0]) child.url = target.href.split("#")[0]
    }
    // Consume the allowance using the observed source URL. A redirect to the
    // local router can end on an extension page without another web commit.
    void finishNavigation(details, "redirected", target).catch(console.error)
    if (!isExtensionPage(target, `/${routerPath}`)) return
    const now = Date.now()
    const key = frameKey(details)
    const previous = redirects.get(key)
    if (previous) previous.superseded = true
    for (const [key, record] of redirects) {
      if (now - record.at <= redirectLifetime && redirects.size < 1024) break
      record.superseded = true
      redirects.delete(key)
    }
    redirects.delete(key)
    const { url, initiator, originUrl, parentFrameId } = details as typeof details & { originUrl?: string }
    const initiatorUrl = initiator ?? originUrl
    const source = asUrl(initiatorUrl)
    let sourceDocument: Promise<URL | null> | undefined
    if (details.frameId === 0 && isWeb(source) && source.pathname === "/" && !source.search && !source.hash) {
      const previous = tabDocuments.get(details.tabId)
      sourceDocument = previous?.origin === source.origin ? Promise.resolve(previous) : readFrameUrl(details.tabId, 0)
    }
    const record: RedirectRecord = { at: now, tabDocument: tabDocuments.get(details.tabId) }
    const receipt = { url, initiator: initiatorUrl, parentFrameId, record, sourceDocument }
    // Load cold-worker state while the browser opens the local redirect page.
    if (!optionsSnapshot || !sessionRulesPromise) {
      void Promise.all([activeOptions(), sessionRules()]).catch(console.error)
    }
    record.receipt = receipt
    redirects.set(key, record)
    const waiting = waitingForRedirect.get(key)
    if (waiting) offerRedirect(key, waiting)
  },
  {
    urls: ["http://*/*", "https://*/*"],
    types: ["main_frame", "sub_frame"],
  }
)

async function canInstallResumeFilters(filters: ReturnType<typeof resumeUrlFilters>) {
  for (const { regexFilter } of filters) {
    if (regexFilter && !(await dnr.isRegexSupported({ regex: regexFilter, isCaseSensitive: true })).isSupported)
      return false
  }
  return true
}

function matchesResumeFilter(rule: Rule, filters: ReturnType<typeof resumeUrlFilters>) {
  return filters.some(
    filter => filter.urlFilter === rule.condition.urlFilter && filter.regexFilter === rule.condition.regexFilter
  )
}

function allowOriginal(tabId: number, frameId: number, url: URL, routerIsCurrent?: CurrentRouter) {
  const resourceType = frameId === 0 ? ResourceType.MAIN_FRAME : ResourceType.SUB_FRAME
  const filters = resumeUrlFilters(url.href)
  return updateRules(async () => {
    if (routerIsCurrent && !(await routerIsCurrent())) return false
    const index = await sessionRules()
    const existing = (index.byTab.get(tabId) ?? []).filter(
      rule =>
        rule.priority === priority.resume &&
        rule.condition.resourceTypes?.includes(resourceType) &&
        matchesResumeFilter(rule, filters)
    )
    const missing = filters.filter(filter => !existing.some(rule => matchesResumeFilter(rule, [filter])))
    if (!(await canInstallResumeFilters(missing)) || (routerIsCurrent && !(await routerIsCurrent()))) return false
    const added = missing.length
      ? await replaceTabRules(
          tabId,
          () => false,
          missing.map(filter => ({
            priority: priority.resume,
            action: { type: RuleActionType.ALLOW },
            condition: { ...filter, resourceTypes: [resourceType] },
          }))
        )
      : []
    if (routerIsCurrent && !(await routerIsCurrent())) {
      if (added.length) await replaceTabRules(tabId, rule => added.includes(rule))
      return false
    }
    const owner = Symbol()
    const allowed = [...existing, ...added]
    for (const rule of allowed) {
      const frames = resumeFrames.get(rule)
      if (frames) frames.set(frameId, owner)
      else resumeFrames.set(rule, new Map([[frameId, owner]]))
    }
    if (frameId !== 0) {
      await saveResumeOwners(tabId, index)
      if (routerIsCurrent && !(await routerIsCurrent())) {
        for (const rule of allowed) {
          const frames = resumeFrames.get(rule)
          if (frames?.get(frameId) === owner) frames.delete(frameId)
        }
        await replaceTabRules(tabId, rule => allowed.includes(rule) && !resumeFrames.get(rule)?.size)
        await saveResumeOwners(tabId, index)
        return false
      }
    }
    return true
  })
}

function liveCommit(event: WebNavigation, frame: { url: string; documentId?: string } | null | undefined) {
  if (!frame) return false
  return event.documentId && frame.documentId ? event.documentId === frame.documentId : event.url === frame.url
}

async function readLiveCommit(event: WebNavigation) {
  const { tabId, frameId } = event
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => null)
  if (!liveCommit(event, frame)) return
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  return { pendingUrl: tab?.pendingUrl }
}

async function originalCommitCompletes(event: WebNavigation, rule: Rule, url: string) {
  const pending = await readPendingTabNavigation(event.tabId, rule)
  if (!pending || (pending.url === url && !event.documentId)) return true
  const replacement = await readLiveCommit(event)
  return !!replacement && (pending.url === url || replacement.pendingUrl?.split("#", 1)[0] !== pending.url)
}

async function releaseReplacedFrames(event: WebNavigation, rules: Iterable<Rule>) {
  const { tabId, frameId } = event
  const candidates = new Map<Rule, [number, symbol][]>()
  for (const rule of rules) {
    if (!rule.condition.resourceTypes?.includes(ResourceType.SUB_FRAME)) continue
    const owners = resumeFrames.get(rule)
    if (!owners?.size) continue
    if (frameId === 0) candidates.set(rule, [...owners])
    else {
      const owner = owners.get(frameId)
      if (owner) candidates.set(rule, [[frameId, owner]])
    }
  }
  if (!candidates.size) return []

  // Commit events can arrive after a new router starts. Verify that the
  // committed document is still visible before expiring its old allowances.
  let liveFrames: Set<number> | undefined
  if (frameId === 0) {
    const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null)
    if (
      !frames ||
      !liveCommit(
        event,
        frames.find(frame => frame.frameId === 0)
      )
    )
      return []
    liveFrames = new Set(frames.map(frame => frame.frameId))
  } else {
    const current = await chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => null)
    if (!liveCommit(event, current)) return []
  }
  const changed = new Set<Rule>()
  for (const [rule, assumed] of candidates) {
    const owners = resumeFrames.get(rule)!
    for (const [ownerFrame, token] of assumed) {
      if (!liveFrames?.has(ownerFrame) && owners.get(ownerFrame) === token) {
        owners.delete(ownerFrame)
        changed.add(rule)
      }
    }
  }
  return changed
}

async function finishNavigation(
  event: WebNavigation,
  outcome: "committed" | "redirected" | "failed",
  redirectTarget: URL | null = null
) {
  const { tabId, frameId, url } = event
  const mainFrame = frameId === 0
  const committed = outcome === "committed"
  const networkUrl = url.split("#")[0]
  if (mainFrame && (committed || (outcome === "failed" && childNavigations.get(tabId)?.url === networkUrl))) {
    childNavigations.delete(tabId)
  }
  const staged = stagedTabRules.get(tabId)
  const activeRules = staged ? undefined : (await sessionRules()).byTab.get(tabId)
  if (!staged && !activeRules) return
  const resourceType = mainFrame ? ResourceType.MAIN_FRAME : ResourceType.SUB_FRAME
  const filters = resumeUrlFilters(url, true)
  let liveReplacement: ReturnType<typeof readLiveCommit> | undefined
  const ids = new Set<number>()
  let resumeOwnersChanged = false
  const finished = async (rule: Rule) => {
    if (rule.priority !== priority.resume || !rule.condition.resourceTypes?.includes(resourceType)) return false
    const frames = resumeFrames.get(rule)
    const matches = matchesResumeFilter(rule, filters)
    if (mainFrame && committed && (!matches || event.documentId)) {
      const owner = frames?.get(frameId)
      liveReplacement ??= readLiveCommit(event)
      const replacement = await liveReplacement
      if (!replacement || resumeFrames.get(rule)?.get(frameId) !== owner) return false
      if (
        !matches &&
        replacement.pendingUrl &&
        matchesResumeFilter(rule, resumeUrlFilters(replacement.pendingUrl, true))
      )
        return false
    } else if (!matches) return false
    if (frames?.delete(frameId) && isIframeResumeRule(rule)) resumeOwnersChanged = true
    return !frames?.size
  }
  if (staged) {
    for (const rule of staged.previous) {
      if (
        (mainFrame &&
          committed &&
          rule.priority === priority.originalNavigation &&
          (await originalCommitCompletes(event, rule, networkUrl))) ||
        (await finished(rule))
      ) {
        staged.expired.add(rule.id)
        ids.add(rule.id)
      }
    }
  }
  const active = activeRules ?? (await sessionRules()).byTab.get(tabId) ?? []
  for (const rule of active) {
    if (await finished(rule)) ids.add(rule.id)
  }
  if (committed) {
    for (const rule of await releaseReplacedFrames(event, staged ? new Set([...staged.previous, ...active]) : active)) {
      resumeOwnersChanged = true
      if (resumeFrames.get(rule)?.size) continue
      if (staged?.previous.includes(rule)) staged.expired.add(rule.id)
      ids.add(rule.id)
    }
  }
  const tracked = mainFrame ? active.filter(tracksTabNavigation) : []
  if (!ids.size && !tracked.length && !resumeOwnersChanged) return
  await updateRules(async () => {
    const index = await sessionRules()
    for (const rule of tracked) {
      if (index.byTab.get(tabId)?.includes(rule)) {
        await finishTrackedNavigation(event, rule, networkUrl, outcome, redirectTarget).catch(console.error)
      }
    }
    if (ids.size) await replaceTabRules(tabId, rule => ids.has(rule.id) && !resumeFrames.get(rule)?.size)
    if (resumeOwnersChanged) await saveResumeOwners(tabId, index)
  })
}

async function finishTrackedNavigation(
  event: WebNavigation,
  rule: Rule,
  url: string,
  outcome: "committed" | "redirected" | "failed",
  target: URL | null
) {
  const { tabId } = event
  const original = rule.priority === priority.originalNavigation
  if (original && outcome === "committed") {
    if (!(await originalCommitCompletes(event, rule, url))) return
  } else {
    const pending = await readPendingTabNavigation(tabId, rule)
    if (pending?.url !== url) {
      // Rules installed before navigation tracking only carry a domain.
      const host = !pending && original && outcome === "failed" && asUrl(url)?.hostname
      if (!host || !rule.condition.requestDomains?.some(domain => domainMatches(host, domain))) return
    }
    if (outcome === "redirected") {
      if (isWeb(target)) return savePendingTabNavigation(tabId, rule, target.href)
      if (!original) return
    }
  }
  if (original || outcome !== "committed") {
    const retire = () => replaceTabRules(tabId, active => active === rule)
    await retire().catch(retire)
  }
  await clearPendingTabNavigation(tabId, rule)
}

function originalSiteDomain(url: URL, config: Config) {
  const selection = findServiceFrontend(url, undefined, config)
  if (selection?.frontend !== null) return url.hostname
  const candidate = new URL(url)
  let host = candidate.hostname
  for (let dot = host.indexOf("."); dot !== -1; dot = host.indexOf(".")) {
    const parent = host.slice(dot + 1)
    candidate.hostname = parent
    if (candidate.hostname !== parent || !services.regexArray(selection.service, candidate, config)) break
    host = parent
  }
  return host
}
const webNavigationFilter = { url: [{ schemes: ["http", "https"] }] }
chrome.webNavigation.onCommitted.addListener(event => {
  rememberTabDocument(event)
  if (event.frameId !== 0) {
    const redirect = redirects.get(frameKey(event))
    if (redirect) redirect.frameCommit = event
  }
  void finishNavigation(event, "committed").catch(console.error)
}, webNavigationFilter)
chrome.webNavigation.onHistoryStateUpdated?.addListener(rememberTabDocument, webNavigationFilter)
chrome.webNavigation.onErrorOccurred.addListener(event => {
  void finishNavigation(event, "failed").catch(console.error)
}, webNavigationFilter)

function messagePage(
  message: "disabled" | "incognito_only" | "no_instance",
  url: URL,
  frontend?: string | null,
  manual = false
) {
  const params = new URLSearchParams({ message, url: url.href })
  if (frontend) params.set("frontend", frontend)
  if (manual) params.set("manual", "1")
  return chrome.runtime.getURL(`pages/messages/index.html?${params}`)
}

function onlyInIncognito(options: Settings, service: string) {
  return options.redirectOnlyInIncognito || serviceSettings(options, service)?.redirectOnlyInIncognito
}

function navigationResult(url: URL | null, original: URL, options?: Settings, manual = false) {
  if (url?.origin === noInstanceOrigin) {
    const missing = asUrl(url.searchParams.get("url"))
    return messagePage("no_instance", isWeb(missing) ? missing : original, url.searchParams.get("frontend"), manual)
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

async function manualRedirectDestination(url: URL, incognito?: boolean, choice?: RedirectInstanceChoice) {
  const [config, snapshot] = await Promise.all([utils.getConfig(), activeSnapshot()])
  let { settings: options } = snapshot
  if (choice !== undefined) {
    if (!isRecord(choice) || typeof choice.frontend !== "string" || typeof choice.instance !== "string") return
    const { frontend, instance } = choice
    const plan = planRedirect(url, "main_frame", null, incognito, true, options, config)
    if (
      !plan ||
      plan === "CANCEL" ||
      plan.frontend !== frontend ||
      !canChooseRedirectInstance(plan) ||
      !configuredInstances(options, frontend)?.includes(instance) ||
      !(await hasConfiguredInstance(frontend, instance, snapshot.generation))
    )
      return
    options = { ...options, priorityInstances: { ...options.priorityInstances, [frontend]: instance } }
  }
  const result = await services.redirect(new URL(url), "main_frame", null, null, incognito, true, options, config)
  const destination = asUrl(result)
  if (choice !== undefined && (!isWeb(destination) || instancePath(destination, choice.instance) === undefined)) return
  return navigationResult(destination, url, options, true)
}

async function openOriginalFromNotice(sender: chrome.runtime.MessageSender, page: URL): Promise<NavigationResponse> {
  const tabId = sender.tab?.id
  const frameId = sender.frameId ?? 0
  if (tabId === undefined || frameId !== 0 || page.searchParams.get("message") !== "no_instance") return {}
  const original = asUrl(page.searchParams.get("url"))
  if (!isWeb(original) || isVirtual(original)) return {}

  const noticeIsCurrent = async () => {
    const frame = await readCurrentFrame(tabId, frameId)
    return frame?.url === page.href && (!sender.documentId || frame.documentId === sender.documentId)
  }
  return (await allowOriginal(tabId, frameId, original, noticeIsCurrent)) ? { url: original.href } : {}
}

async function retryNavigation(
  request: Extract<NavigationMessage, { message: "retryNavigation" }>,
  page: URL,
  incognito: boolean,
  tabId?: number
): Promise<NavigationResponse> {
  const url = asUrl(request.url)
  const { picked } = request
  if (!isWeb(url) || (request.enable && picked?.context)) return {}
  const manual =
    !request.enable &&
    page.searchParams.get("message") === "no_instance" &&
    page.searchParams.get("manual") === "1" &&
    page.searchParams.get("url") === url.href
  const [config, stored] = await Promise.all([utils.getConfig(), readSettingsSnapshot()])
  if (!stored) return {}
  let { settings } = stored
  const retryDestination = async (options: Settings) => {
    const destination = await services.redirect(
      new URL(url),
      "main_frame",
      null,
      null,
      incognito,
      manual,
      options,
      config
    )
    return destination ? navigationResult(asUrl(destination), url, options, manual) : undefined
  }
  const resumeOriginal = async () =>
    tabId !== undefined && (await allowOriginal(tabId, 0, url)) ? { url: url.href } : {}
  if (!manual && services.isException(url, settings)) return resumeOriginal()
  const plan = planRedirect(url, "main_frame", null, incognito, true, settings, config)
  if (!plan || plan === "CANCEL") return {}
  if (!manual && !incognito && onlyInIncognito(settings, plan.service))
    return { url: messagePage("incognito_only", url) }
  if (request.enable) {
    if (!(await saveRuleSetting(plan.service, true, "enabled")).valid) return {}
    const saved = await readSettingsSnapshot()
    if (!saved) return {}
    settings = saved.settings
    if (services.isException(url, settings)) return resumeOriginal()
  }
  if (picked) {
    const { frontend, instance, context } = picked
    const selectInstance = (options: Settings): Settings => ({
      ...options,
      priorityInstances: { ...options.priorityInstances, [frontend]: instance },
    })
    const matchesFrontend = (options: Settings) => {
      const plan = planRedirect(url, "main_frame", null, incognito, manual, options, config)
      return (
        plan &&
        plan !== "CANCEL" &&
        plan.frontend === frontend &&
        plan.info?.instanceList &&
        !plan.info.fixedInstance &&
        !(plan.info.localhost && plan.localhost)
      )
    }
    if (context) {
      const candidate = typeof instance === "string" && instanceUrl(instance)
      if (
        !candidate ||
        candidate.username ||
        candidate.password ||
        utils.protocolHost(candidate) !== instance ||
        context.source === "disable"
      )
        return {}
      const canSave = (options: Settings) =>
        options.fetchInstances === context.source &&
        (manual || !services.isException(url, options)) &&
        matchesFrontend(options)
      if (!canSave(settings)) return {}
      const edit = await saveWithRuleBudget(validate =>
        editSettingList(
          frontend,
          instances => [...instances, instance],
          undefined,
          async options => {
            if (!canSave(options)) throw new Error("Instance selection changed")
            if (!(await retryDestination(selectInstance(options)))) throw new Error("Link is not supported")
            await validate(options)
          },
          { expected: context }
        )
      )
      if (!edit.valid) return {}
      const saved = await readSettingsSnapshot()
      if (!saved || saved.generation !== context.generation || !canSave(saved.settings)) return {}
      settings = saved.settings
    }
    if (!matchesFrontend(settings) || !configuredInstances(settings, frontend)?.includes(instance)) return {}
    settings = selectInstance(settings)
  }
  const destination = await retryDestination(settings)
  return destination && destination !== page.href ? { url: destination } : {}
}

function resolveNavigation(
  sender: chrome.runtime.MessageSender,
  router: URL | null,
  routerId?: string
): Promise<NavigationResponse> {
  const tabId = sender.tab?.id
  if (!isExtensionPage(router, `/${routerPath}`) || tabId === undefined) return Promise.resolve({})
  const frameId = sender.frameId ?? 0
  const document = sender.documentId ?? (typeof routerId === "string" && routerId.length === 36 ? routerId : undefined)
  const isCurrent = (receipt: RedirectReceipt) => routerIsCurrent(receipt.record, tabId, frameId, sender.documentId)
  const retryIfUnverified = (receipt: RedirectReceipt): NavigationResponse =>
    receipt.record.superseded ? {} : { retryable: true }
  const resolve = async ({ receipt, timedOut }: RedirectClaim): Promise<NavigationResponse> => {
    if (!receipt) return timedOut ? { retryable: true } : {}
    let verificationFailed = false
    const verify = () => {
      const current = isCurrent(receipt)
      if (typeof current === "boolean") return current
      return current.then(confirmed => {
        verificationFailed ||= !confirmed
        return confirmed
      })
    }
    if (!(await verify())) return retryIfUnverified(receipt)
    try {
      const result = await resolveObservedNavigation(sender, router, tabId, frameId, receipt, verify)
      return (await verify()) && !verificationFailed ? result : retryIfUnverified(receipt)
    } catch (error) {
      console.error(error)
      await isCurrent(receipt)
      return retryIfUnverified(receipt)
    }
  }
  if (!document) return claimRedirect(tabId, frameId).then(resolve)

  // Bind each receipt to its first router document, including across failed attempts.
  const key = `${frameKey({ tabId, frameId })}:${document}`
  const now = Date.now()
  let entry = routedDocuments.get(key)
  if (!entry || now - entry.at > redirectLifetime) {
    for (const [id, record] of routedDocuments) {
      if (now - record.at > redirectLifetime || routedDocuments.size >= 256) routedDocuments.delete(id)
      else break
    }
    entry = { claim: claimRedirect(tabId, frameId, sender.documentId), at: now }
    routedDocuments.set(key, entry)
  }
  const claimed = entry
  claimed.response ??= claimed.claim.then(async claim => {
    if (!claim.receipt && routedDocuments.get(key) === claimed) routedDocuments.delete(key)
    const result = await resolve(claim)
    if (!result.url && !result.blocked) claimed.response = undefined
    return result
  })
  return claimed.response.then(async result => {
    const { receipt } = await claimed.claim
    return !receipt || (await isCurrent(receipt)) ? result : retryIfUnverified(receipt)
  })
}

async function resolveObservedNavigation(
  sender: chrome.runtime.MessageSender,
  router: URL,
  tabId: number,
  frameId: number,
  request: RedirectReceipt,
  isCurrent: CurrentRouter
): Promise<NavigationResponse> {
  // The router is web-accessible. Only a browser-observed redirect grants
  // access to the original request, and the receipt is used once.
  const original = asUrl(request.url)
  if (!isWeb(original)) return {}
  const routerFragment = router.href.indexOf("#")
  if (routerFragment !== -1 && !original.href.includes("#")) original.hash = router.href.slice(routerFragment)
  const type = frameId === 0 ? "main_frame" : "sub_frame"
  // The worker may have woken up for this request. A failed browser read
  // clears its cache, so try again before discarding the only receipt.
  const [[config, options], { byTab }] = await Promise.all([
    settings().catch(() => settings()),
    sessionRules().catch(() => sessionRules()),
  ])
  const overrides = byTab.get(tabId) ?? []
  const origin = asUrl(request.initiator)
  const hasExceptions = options.exceptions.url.length > 0 || options.exceptions.regex.length > 0
  let parentFrame: Promise<URL | null> | undefined
  const readParent =
    type === "sub_frame" && request.parentFrameId >= 0
      ? () => (parentFrame ??= readFrameUrl(tabId, request.parentFrameId))
      : undefined
  let parent = hasExceptions && readParent ? await readParent() : null
  const opener = request.opener
  if (opener && hasExceptions) {
    const document = await opener
    if (document && services.isException(document, options)) {
      const service = findServiceFrontend(original, options, config)?.service
      if (service && findServiceFrontend(document, options, config, service)?.frontend === null) parent = document
    }
  }
  const excepted = services.isException(original, options)
  const incognito = sender.tab?.incognito ?? isIncognito
  let destination: string | null | undefined
  if (
    !excepted &&
    !services.isException(parent, options) &&
    !overrides.some(rule => rule.priority === priority.bypass) &&
    // Native allowAllRequests covers an entire frame hierarchy. Match that
    // behavior here for exceptions that only the navigation router can check.
    !(
      hasExceptions &&
      type === "sub_frame" &&
      request.parentFrameId > 0 &&
      (await hasExceptedAncestor(tabId, request.parentFrameId, options))
    )
  ) {
    destination = await services.redirect(
      new URL(original),
      type,
      origin,
      parent ?? readParent ?? null,
      incognito,
      false,
      options,
      config,
      async () => {
        const parentDocument = parent ?? (await readParent?.())
        if (parentDocument && parentDocument.origin === origin?.origin) return parentDocument
        const document = await opener
        if (document && document.origin === origin?.origin) return document
        return (await request.sourceDocument) ?? null
      }
    )
  }

  if (destination === "CANCEL") return { blocked: true }
  if (!destination && !excepted && isVirtual(original) && type === "main_frame") {
    if (original.origin === noInstanceOrigin) {
      return { url: navigationResult(original, original) }
    }
    const plan = planRedirect(original, type, null, incognito, true, options, config)
    const restricted = !incognito && plan && plan !== "CANCEL" && onlyInIncognito(options, plan.service)
    return { url: messagePage(restricted ? "incognito_only" : "disabled", original) }
  }
  if (destination && destination !== original.href) {
    const target = asUrl(destination)
    if (type === "sub_frame" && target?.origin === noInstanceOrigin) {
      return (await allowOriginal(tabId, frameId, original, isCurrent)) ? { url: original.href } : {}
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
  return (await allowOriginal(tabId, frameId, original, isCurrent)) ? { url: original.href } : {}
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
      menuState = undefined
      await createMenus(enabled)
      menuState = enabled
    }
  })
  menuWork = result.catch(() => {})
  return result
}

async function createMenus(contextLinks: boolean) {
  await chrome.contextMenus.removeAll()
  const pending: Promise<void>[] = []
  for (const [id, label, context] of menus) {
    if (!contextLinks && context === "link") continue
    pending.push(
      new Promise((resolve, reject) => {
        chrome.contextMenus.create({ id, title: chrome.i18n.getMessage(label), contexts: [context] }, () => {
          const error = chrome.runtime.lastError
          if (error) reject(new Error(error.message))
          else resolve()
        })
      })
    )
  }
  const failure = (await Promise.allSettled(pending)).find(result => result.status === "rejected")
  if (failure) throw failure.reason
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

async function tabStillMatches(tabId: number, expectedUrl: string) {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  return asUrl(tab?.pendingUrl ?? tab?.url)?.href === expectedUrl
}

function switchTabInstance(tabId: number, expectedUrl: string, request: InstanceSwitchRequest = {}) {
  const result = switchingQueue.then(async () => {
    const tab = await chrome.tabs.get(tabId)
    const url = asUrl(tab.pendingUrl ?? tab.url)
    if (!url || url.href !== expectedUrl) return false
    const snapshot = await activeSnapshot()
    const { pickContext } = request
    if (
      pickContext &&
      (pickContext.generation !== snapshot.generation || pickContext.source !== snapshot.settings.fetchInstances)
    )
      return false
    const plan = await services.switchInstance(url, request, snapshot.settings)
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

    const navigate = async (proposed?: Settings, previous?: Settings) => {
      const addsInstance =
        request.addPreferredInstance &&
        proposed &&
        previous &&
        !configuredInstances(previous, plan.frontend)?.includes(next) &&
        configuredInstances(proposed, plan.frontend)?.includes(next)
      if (!addsInstance && !(await hasConfiguredInstance(plan.frontend, next, snapshot.generation))) return false
      if (!(await tabStillMatches(tabId, expectedUrl))) return false
      await chrome.tabs.update(tabId, { url: destination })
      return true
    }
    if (request.addPreferredInstance || (request.removeCurrent && plan.current)) {
      const edit = await saveWithRuleBudget(validate =>
        editSettingList(
          plan.frontend,
          instances => {
            const retained = request.removeCurrent ? instances.filter(instance => instance !== plan.current) : instances
            return request.addPreferredInstance ? [...retained, next] : retained
          },
          undefined,
          async options => {
            if (pickContext && options.fetchInstances !== pickContext.source)
              throw new Error("Instance directory changed")
            await validate(options)
          },
          { expected: snapshot, beforeCommit: navigate }
        )
      )
      if (edit.error) throw new Error(edit.error)
      if (!edit.valid) return false
    } else if (!(await updateRules(navigate))) return false
    if (plan.current) visited.add(plan.current)
    visited.add(next)
    await storage.set({ [key]: { visited: [...visited], expires: Date.now() + rotationLifetime } }).catch(console.error)
    return true
  })
  switchingQueue = result.catch(() => {})
  return result
}

async function restoreTabActionRules(
  index: SessionRules,
  tabId: number,
  staged: StagedTabRules,
  added: readonly Rule[]
) {
  const remove = (rule: Rule) => added.includes(rule)
  const restore = async () => {
    if (staged.closed) return
    // Keep the original IDs so cleanup queued during rollback can find them.
    const previous = staged.previous.filter(rule => !staged.expired.has(rule.id))
    await updateSession(index, {}, { tabId, remove, restore: previous })
  }
  try {
    await restore().catch(restore)
  } catch (error) {
    if (!staged.closed && added.length) {
      // If previous rules cannot be restored, retire this action's allowances
      // on their own so the failed action cannot leave redirects bypassed.
      await updateSession(index, {}, { tabId, remove }).catch(failure => {
        throw new AggregateError([error, failure], "Could not retire the temporary tab rules")
      })
    }
    throw error
  }
}

async function handleAction(
  action: string,
  tab?: chrome.tabs.Tab,
  linkUrl?: string,
  pageUrl?: string,
  instanceChoice?: RedirectInstanceChoice
) {
  if (action === "settings") return chrome.runtime.openOptionsPage()
  const tabUrl = asUrl(tab?.url)
  const url = linkUrl ? asUrl(linkUrl) : tabUrl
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
  let destination: string | undefined
  if (operation === "reverse") {
    destination = navigationResult(asUrl(await services.reverse(url)), url)
  } else if (operation === "bypass") {
    destination = navigationResult(url, url)
  } else if (operation === "redirect" && instanceChoice === undefined) {
    destination = await manualRedirectDestination(url, tab?.incognito)
  }
  if (!destination && instanceChoice === undefined) return false
  const newTab = action.endsWith("InNewTab")
  let remove: TabRuleUpdate["remove"] | undefined
  let add: RuleDraft[] | undefined
  const matchesReverse = (rule: Rule) => rule.priority === priority.originalNavigation
  if (operation === "bypass") {
    remove = () => true
    add = [bypassRule]
  } else if (operation === "reverse") {
    const original = asUrl(destination)
    if (!isWeb(original)) return false
    const domain = originalSiteDomain(original, await utils.getConfig())
    remove = matchesReverse
    add = [
      {
        priority: priority.originalNavigation,
        action: { type: RuleActionType.ALLOW },
        condition: { requestDomains: [domain], resourceTypes: [ResourceType.MAIN_FRAME] },
      },
    ]
  } else if (operation === "redirect" && !linkUrl) {
    remove = rule => rule.priority === priority.bypass || matchesReverse(rule)
  }

  const blank = "about:blank"
  if (newTab) {
    tab = await chrome.tabs.create({ url: blank, windowId: tab?.windowId, index: tab ? tab.index + 1 : undefined })
  }
  if (tab?.id === undefined) return
  const targetTab = tab.id
  const { incognito } = tab
  const expectedUrl = newTab ? blank : (linkUrl ? (asUrl(pageUrl) ?? tabUrl) : tabUrl)?.href
  const navigate = async () => {
    const target =
      instanceChoice === undefined ? destination : await manualRedirectDestination(url, incognito, instanceChoice)
    if (!target) return false
    if (expectedUrl && !(await tabStillMatches(targetTab, expectedUrl))) return false
    if (!remove) {
      await chrome.tabs.update(targetTab, { url: target })
      return true
    }

    const index = await sessionRules()
    const previous = index.byTab.get(targetTab)?.filter(remove) ?? []
    const staged = { previous, expired: new Set<number>(), closed: false }
    stagedTabRules.set(targetTab, staged)
    let addedRules: Rule[] | undefined
    let newTracked: Rule | undefined
    let previousTracked: Rule | undefined
    let previousPending: PendingTabNavigation | null = null
    let navigated = false
    try {
      if (previous.length || add?.length) {
        addedRules = await updateSession(index, {}, { tabId: targetTab, remove, add })
      }
      if (expectedUrl && !(await tabStillMatches(targetTab, expectedUrl))) return false
      const allowance = addedRules?.find(tracksTabNavigation)
      if (allowance && isWeb(asUrl(target))) {
        previousTracked = previous.find(rule => rule.priority === allowance.priority)
        previousPending = previousTracked ? await readPendingTabNavigation(targetTab, previousTracked) : null
        // A second Bypass action must keep an already committed bypass in place.
        if (allowance.priority !== priority.bypass || !previousTracked || previousPending) {
          await savePendingTabNavigation(targetTab, allowance, target)
          newTracked = allowance
          if (expectedUrl && !(await tabStillMatches(targetTab, expectedUrl))) return false
        }
      }
      await chrome.tabs.update(targetTab, { url: target })
      navigated = true
      return true
    } finally {
      try {
        if (addedRules && !navigated) await restoreTabActionRules(index, targetTab, staged, addedRules)
      } finally {
        const current = index.byTab.get(targetTab) ?? []
        if (newTracked && !navigated && !current.includes(newTracked)) {
          if (previousTracked && previousPending && current.includes(previousTracked)) {
            await savePendingTabNavigation(targetTab, previousTracked, previousPending.url).catch(console.error)
          } else {
            await clearPendingTabNavigation(targetTab, newTracked).catch(console.error)
          }
        }
        for (const rule of previous) {
          if (tracksTabNavigation(rule) && rule.priority !== newTracked?.priority && !current.includes(rule)) {
            await clearPendingTabNavigation(targetTab, rule).catch(console.error)
          }
        }
        if (previous.some(isIframeResumeRule)) await saveResumeOwners(targetTab, index)
        stagedTabRules.delete(targetTab)
      }
    }
  }
  const navigation = remove ? updateRules(navigate) : navigate()
  if (!newTab) return navigation
  let navigated = false
  try {
    navigated = await navigation
    return navigated
  } finally {
    if (!navigated && (await tabStillMatches(targetTab, blank))) {
      await chrome.tabs.remove(targetTab).catch(console.error)
    }
  }
}

chrome.commands?.onCommand.addListener((command, tab) => {
  void handleAction(command, tab).catch(console.error)
})
chrome.contextMenus?.onClicked.addListener((info, tab) => {
  void handleAction(String(info.menuItemId), tab, info.linkUrl, info.pageUrl).catch(console.error)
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
  let result: Promise<unknown> | undefined
  if (request.message === "resolveNavigation") {
    result = resolveNavigation(sender, page, request.routerId)
  } else if (request.message === "openOriginalFromNotice" && isExtensionPage(page, "/pages/messages/index.html")) {
    result = openOriginalFromNotice(sender, page)
  } else if (request.message === "retryNavigation" && isExtensionPage(page, "/pages/messages/index.html")) {
    result = retryNavigation(request, page, sender.tab?.incognito ?? isIncognito, sender.tab?.id)
  } else if (request.message === "saveRuleSetting") {
    if (isExtensionPage(page, "/pages/options/index.html") || isExtensionPage(page, "/pages/popup/index.html")) {
      result = saveRuleSetting(request.section, request.value, request.field)
    }
  } else if (request.message === "editInstances") {
    if (isExtensionPage(page, "/pages/options/index.html") || isExtensionPage(page, "/pages/messages/index.html")) {
      result = editInstances(request)
    }
  } else if (
    request.message === "getRuleStatus" ||
    request.message === "getExceptionCoverage" ||
    request.message === "validateRuleBudget" ||
    request.message === "addException"
  ) {
    if (isExtensionPage(page, "/pages/options/index.html")) {
      if (request.message === "getRuleStatus") result = getRuleStatus()
      else if (request.message === "getExceptionCoverage") result = getExceptionCoverage()
      else if (request.message === "validateRuleBudget") result = validateRuleBudget(request.settings)
      else if ((request.field === "url" || request.field === "regex") && typeof request.value === "string") {
        const { field, value } = request
        result = saveWithRuleBudget(async validate => {
          if (field === "url") {
            const url = exceptionUrl(value)
            if (!url) throw new Error(chrome.i18n.getMessage("invalidExceptionUrl"))
            if (!(await canInstallResumeFilters(resumeUrlFilters(url.href))))
              throw new Error(chrome.i18n.getMessage("mv3RulesError"))
          } else if (!compileExceptionPattern(value)) {
            throw new Error(chrome.i18n.getMessage("invalidExceptionRegex"))
          }
          return editSettingList("exceptions", current => [...current, value], field, validate)
        })
      }
    }
  } else if (
    isExtensionPage(page, "/pages/popup/index.html") &&
    !page.search &&
    !page.hash &&
    (request.message === "reverse" ||
      request.message === "redirect" ||
      request.message === "switchInstance" ||
      request.message === "getRedirectAvailability" ||
      request.message === "getPreviousInstance") &&
    Number.isInteger(request.tabId)
  ) {
    if (request.message === "switchInstance") {
      result = switchTabInstance(request.tabId, request.expectedUrl, request).then(ready => ({ ready }))
    } else if (request.message === "getRedirectAvailability") {
      result = chrome.tabs.get(request.tabId).then(async (tab): Promise<RedirectAvailability> => {
        const current = asUrl(tab.pendingUrl ?? tab.url)
        if (!isWeb(current) || current.href !== request.expectedUrl) return { ready: false }
        const destination = asUrl(await manualRedirectDestination(current, tab.incognito))
        if (!destination) return { ready: false }
        return {
          ready: true,
          ...(isExtensionPage(destination, "/pages/messages/index.html") && { requiresInstance: true }),
          ...(destination.origin === current.origin && { sameOrigin: true }),
        }
      })
    } else if (request.message === "getPreviousInstance") {
      result = chrome.tabs.get(request.tabId).then(async tab => {
        const current = asUrl(tab.pendingUrl ?? tab.url)
        if (!isWeb(current) || current.href !== request.expectedUrl) return
        const [config, options] = await settings()
        return previousInstanceRequest(current, options, config)
      })
    } else {
      result = chrome.tabs.get(request.tabId).then(async tab => ({
        ready:
          asUrl(tab.pendingUrl ?? tab.url)?.href === request.expectedUrl &&
          (await handleAction(
            request.message,
            tab,
            undefined,
            undefined,
            request.message === "redirect" ? request.instanceChoice : undefined
          )) === true,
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

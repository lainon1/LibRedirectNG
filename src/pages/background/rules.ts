import { configuredInstances, priorityInstance, serviceSettings } from "../../assets/javascripts/types.ts"
import type { Config, RouteTarget, Settings } from "../../assets/javascripts/types.ts"
import {
  effectiveRedirectType,
  exceptionUrl,
  firstEligibleInstance,
  selectedFrontend,
  serviceTargets,
  staticDestination,
  twitterEmbedInstance,
  twitterTrackingParams,
} from "../../assets/javascripts/targets.ts"

type Rule = chrome.declarativeNetRequest.Rule
type RuleCondition = chrome.declarativeNetRequest.RuleCondition
type DnrResourceType = chrome.declarativeNetRequest.ResourceType
type RuleAction = chrome.declarativeNetRequest.RuleAction
export type RuleDraft = Omit<Rule, "id">
type NavigationCandidate = { target: RouteTarget; types: Set<DnrResourceType>; services: Set<string> }
type RuleResult = (service: string, rule: RuleDraft, accepted: boolean) => void

const chrome = globalThis.chrome
const dnr = chrome.declarativeNetRequest
// Chrome APIs accept these wire values even on builds which do not expose
// the corresponding enum objects to extension service workers.
export const ResourceType = {
  MAIN_FRAME: "main_frame" as chrome.declarativeNetRequest.ResourceType.MAIN_FRAME,
  SUB_FRAME: "sub_frame" as chrome.declarativeNetRequest.ResourceType.SUB_FRAME,
  IMAGE: "image" as chrome.declarativeNetRequest.ResourceType.IMAGE,
  SCRIPT: "script" as chrome.declarativeNetRequest.ResourceType.SCRIPT,
}
export const RuleActionType = {
  REDIRECT: "redirect" as chrome.declarativeNetRequest.RuleActionType,
  BLOCK: "block" as chrome.declarativeNetRequest.RuleActionType,
  ALLOW: "allow" as chrome.declarativeNetRequest.RuleActionType,
  ALLOW_ALL_REQUESTS: "allowAllRequests" as chrome.declarativeNetRequest.RuleActionType,
}
const GET = "get" as chrome.declarativeNetRequest.RequestMethod
export const routerPath = "pages/background/redirect.html"
const widgetPath = "/pages/background/twitter-widgets.js"
const navigationBatches = new WeakMap<RuleDraft, NavigationCandidate[]>()
const ruleServices = new WeakMap<RuleDraft, Set<string>>()
const requiredExclusions = new WeakMap<RuleDraft, readonly string[]>()
export const frameTypes = [ResourceType.MAIN_FRAME, ResourceType.SUB_FRAME] as const
export const priority = {
  guardedNavigation: 5,
  regular: 8,
  redirect: 10,
  private: 15,
  exception: 40,
  bypass: 50,
  resume: 60,
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export function exactUrlFilter(url: string): Partial<RuleCondition> {
  return {
    isUrlFilterCaseSensitive: true,
    ...(/[*^|]/.test(url) ? { regexFilter: `^${escapeRegex(url)}$` } : { urlFilter: `|${url}|` }),
  }
}

function regexCondition(
  regexFilter: string,
  resourceTypes: DnrResourceType[],
  extra: Partial<RuleCondition> = {}
): RuleCondition {
  return { regexFilter, resourceTypes, isUrlFilterCaseSensitive: true, ...extra }
}

const virtualHost = /^https?:\/\/(?:[^/?#]+\.)?libredirect\.invalid(?:[/:?#]|$)/
export const isVirtual = (url: URL) => virtualHost.test(url.href)

type RuleScope = { privateOnly?: boolean }

function rulePriority({ privateOnly }: RuleScope) {
  return privateOnly ? priority.private : priority.redirect
}

function scopedService(options: Settings, name: string, { privateOnly }: RuleScope) {
  const settings = serviceSettings(options, name)
  if (
    !settings ||
    !settings.enabled ||
    !!privateOnly !== !!(options.redirectOnlyInIncognito || settings.redirectOnlyInIncognito)
  )
    return
  return settings
}

function domains(target: RouteTarget): Partial<RuleCondition> {
  return {
    ...(target.includeDomains && { requestDomains: target.includeDomains }),
    ...(target.excludeDomains && { excludedRequestDomains: target.excludeDomains }),
  }
}

function serviceRule(rule: RuleDraft, services: Iterable<string>, exclusions?: readonly string[]) {
  ruleServices.set(rule, new Set(services))
  if (exclusions?.length) requiredExclusions.set(rule, exclusions)
  return rule
}

// URL exclusions are explicit allow rules. The exclusion patterns are scoped
// to the same service host and request type as the associated redirect/block.
function targetExclusions(
  target: RouteTarget,
  resourceTypes: DnrResourceType[],
  basePriority: number,
  services: Iterable<string>
): RuleDraft[] {
  return (target.excludeUrls ?? []).map(pattern =>
    serviceRule(
      {
        priority: basePriority + 1,
        action: { type: RuleActionType.ALLOW },
        condition: regexCondition(pattern, resourceTypes, domains(target)),
      },
      services
    )
  )
}

export function navigationRules(config: Config, options: Settings, scope: RuleScope = {}): RuleDraft[] {
  const candidates = new Map<string, NavigationCandidate>()
  const basePriority = scope.privateOnly ? priority.guardedNavigation : rulePriority(scope)
  const rules: RuleDraft[] = []
  const add = (target: RouteTarget, type: DnrResourceType, service?: string) => {
    const key = JSON.stringify([target.pattern, domains(target), target.excludeUrls])
    const candidate = candidates.get(key)
    if (candidate) {
      candidate.types.add(type)
      if (service) candidate.services.add(service)
    } else candidates.set(key, { target, types: new Set([type]), services: new Set(service ? [service] : []) })
  }

  if (!scope.privateOnly) add({ pattern: virtualHost.source }, ResourceType.MAIN_FRAME)
  for (const [service, definition] of Object.entries(config.services)) {
    const settings = scopedService(options, service, scope)
    if (!settings) continue
    const redirectType = effectiveRedirectType(definition, settings)
    for (const type of frameTypes) {
      if (
        definition.embeddable &&
        redirectType !== "both" &&
        redirectType !== type &&
        settings.unsupportedUrls !== "block"
      )
        continue

      const frontend = selectedFrontend(settings, type, definition)
      // Fixed destinations without instances or exceptions need no worker
      // handoff. Frames and other redirects retain contextual handling.
      const canUseDirect =
        !scope.privateOnly &&
        type === ResourceType.MAIN_FRAME &&
        (!definition.embeddable || redirectType !== "sub_frame") &&
        !definition.frontends[frontend]?.instanceList &&
        !configuredInstances(options, frontend) &&
        !options.exceptions?.url?.length &&
        !options.exceptions?.regex?.length
      const direct = canUseDirect ? staticDestination(frontend) : undefined
      const viewerInstance =
        canUseDirect && frontend === "twitterViewer" ? definition.frontends[frontend]?.fixedInstance : undefined
      const viewerHost = viewerInstance ? new URL(viewerInstance).hostname : undefined
      for (const { target } of serviceTargets(service, definition, settings, frontend)) {
        if (direct && !target.excludeUrls?.length) {
          rules.push(
            serviceRule(
              {
                priority: basePriority,
                action: { type: RuleActionType.REDIRECT, redirect: { url: direct } },
                condition: regexCondition(target.pattern, [type], {
                  ...domains(target),
                  requestMethods: [GET],
                }),
              },
              [service]
            )
          )
        } else {
          add(target, type, service)
          // Requests initiated by the viewer still go through the router so
          // links back to the original can bypass redirects in that tab.
          if (viewerHost) {
            rules.push(
              serviceRule(
                {
                  priority: basePriority + 1,
                  action: {
                    type: RuleActionType.REDIRECT,
                    redirect: {
                      transform: {
                        scheme: "https",
                        host: viewerHost,
                        queryTransform: { removeParams: [...twitterTrackingParams] },
                      },
                    },
                  },
                  condition: regexCondition(target.pattern, [type], {
                    ...domains(target),
                    requestMethods: [GET],
                    excludedInitiatorDomains: [viewerHost],
                  }),
                },
                [service],
                target.excludeUrls
              )
            )
          }
        }
      }
    }
  }

  const groups = Map.groupBy(candidates.values(), ({ target, types }) =>
    JSON.stringify([frameTypes.filter(type => types.has(type)), domains(target)])
  )
  for (const entries of groups.values()) {
    const { target: first, types } = entries[0]
    const resourceTypes = [...types]
    let batch: NavigationCandidate[] = []
    let length = 0
    const flush = () => {
      if (!batch.length) return
      const rule: RuleDraft = {
        priority: basePriority,
        action: { type: RuleActionType.REDIRECT, redirect: { extensionPath: `/${routerPath}` } },
        condition: regexCondition(batchPattern(batch), resourceTypes, {
          ...domains(first),
          requestMethods: [GET],
        }),
      }
      navigationBatches.set(rule, batch)
      rules.push(rule)
      batch = []
      length = 0
    }
    for (const candidate of entries) {
      const { target, services } = candidate
      if (length + target.pattern.length > 650) flush()
      batch.push(candidate)
      length += target.pattern.length + 1
      rules.push(...targetExclusions(target, resourceTypes, basePriority, services))
    }
    flush()
  }
  return rules
}

function batchPattern(batch: NavigationCandidate[]) {
  return `(?:${batch.map(({ target }) => target.pattern).join("|")})`
}

export function exceptionRules(options: Settings): RuleDraft[] {
  const filters = new Map<string, Partial<RuleCondition>>()
  for (const value of options.exceptions?.url ?? []) {
    const url = exceptionUrl(value)
    if (!url || url.hash) continue
    const condition = exactUrlFilter(url.href)
    filters.set(condition.regexFilter ? `regex:${condition.regexFilter}` : url.href, condition)
  }
  for (const regexFilter of options.exceptions?.regex ?? []) {
    if (regexFilter) filters.set(`regex:${regexFilter}`, { regexFilter, isUrlFilterCaseSensitive: true })
  }
  return [...filters.values()].flatMap(condition => [
    {
      priority: priority.exception,
      action: { type: RuleActionType.ALLOW_ALL_REQUESTS },
      condition: { ...condition, resourceTypes: [...frameTypes] },
    },
    {
      priority: priority.exception,
      action: { type: RuleActionType.ALLOW },
      condition: { ...condition, resourceTypes: [ResourceType.IMAGE, ResourceType.SCRIPT] },
    },
  ])
}

export function dynamicRuleDrafts(config: Config, options: Settings) {
  return [
    ...navigationRules(config, options),
    ...navigationRules(config, options, { privateOnly: true }),
    ...imageRules(config, options),
    ...widgetScriptRules(config, options),
    ...exceptionRules(options),
  ]
}

export function checkDynamicRuleBudget(rules: RuleDraft[]) {
  const regexLimit = dnr.MAX_NUMBER_OF_REGEX_RULES ?? 1000
  const totalLimit = dnr.MAX_NUMBER_OF_DYNAMIC_RULES ?? 30000
  const unsafeLimit = dnr.MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES ?? 5000
  let regexCount = 0
  let unsafeCount = 0
  for (const rule of rules) {
    if (rule.condition.regexFilter) regexCount++
    if (rule.action.type === RuleActionType.REDIRECT) unsafeCount++
  }
  if (regexCount > regexLimit) {
    throw new Error(
      `These settings require ${regexCount} regular-expression rules. The browser supports ${regexLimit}. Reduce the number of regex exceptions and try again.`
    )
  }
  if (rules.length > totalLimit || unsafeCount > unsafeLimit) {
    throw new Error(
      "These settings exceed the browser's automatic rule limit. Reduce the number of exceptions and try again."
    )
  }
}

// Each narrower media pattern belongs to a canonical target from config.json.
type ImageRewrite = [target: number, pattern: string, path: string, transform?: "removeSi" | "booruMedia"]
const youtubeImages: ImageRewrite[] = [
  [1, String.raw`img\.youtube\.com/vi/[^?#]*/[^/?#]`, "", "removeSi"],
  [2, String.raw`[is]\.ytimg\.com/vi/[^?#]*/[^/?#]`, "", "removeSi"],
]
const imageRewrites: Record<string, ImageRewrite[]> = {
  rimgo: [
    [0, String.raw`(?:[im]\.)?stack\.imgur\.(?:com|io)(/[^#]*)`, "/stack\\1"],
    [0, String.raw`(?:[im]\.)?imgur\.(?:com|io)(/[^#]*)`, "\\1"],
  ],
  redlib: [
    [1, String.raw`i\.redd\.it(/[^?#]*)`, "/img\\1"],
    [1, String.raw`preview\.redd\.it(/[^#]*)`, "/preview/pre\\1"],
    [1, String.raw`external-preview\.redd\.it(/[^#]*)`, "/preview/external-pre\\1"],
    [1, String.raw`redd\.it(/[^?#]*)`, "/comments\\1"],
  ],
  kddit: [[1, String.raw`(?:(?:external-)?preview|i)\.redd\.it/`, "/proxy/\\0"]],
  priviblur: [
    [1, String.raw`([0-9]+)\.media\.tumblr\.com(/[^#]*)`, "/tblr/media/\\1\\2"],
    [0, String.raw`(assets|static)\.tumblr\.com(/[^#]*)`, "/tblr/\\1\\2"],
    [0, String.raw`media\.tumblr\.com(/[^#]*)`, "\\1"],
    [2, String.raw`www\.tumblr\.com(/[^#]*)`, "\\1"],
  ],
  tent: [[1, String.raw`f4\.bcbits\.com/img/([^?#]+)`, "/image.php?file=\\1"]],
  nitter: [[2, String.raw`(?:pbs|video)\.twimg\.com(/[^?#]*)(?:#.*)?$`, "/pic\\1"]],
  mezzo: [[1, String.raw`(media(?:1)?\.tenor\.com)(/[^?#]*)`, "/media/\\1\\2"]],
  // Only unreserved path characters can be substituted safely into Soprano's query value.
  soprano: [[1, String.raw`media(?:1)?\.tenor\.com/[a-zA-Z0-9._~/-]+$`, "/proxy?url=\\0"]],
  booruview: [0, 1].map(index => [
    index,
    String.raw`${index === 0 ? "(?:www\\.)?gelbooru" : "img[0-9]+\\.gelbooru"}\.com/(?:images|samples)/([0-9a-f]{2}/[0-9a-f]{2}/(?:sample_)?[0-9a-f]+)\.(?:jpe?g|png|bmp)(?:[?#]|$)`,
    "/\\1.webp",
    "booruMedia",
  ]),
}

for (const frontend of [
  "invidious",
  "piped",
  "pipedMaterial",
  "cloudtube",
  "lightTube",
  "viewtube",
  "materialious",
  "poketube",
]) {
  imageRewrites[frontend] = youtubeImages
}
imageRewrites.libreddit = imageRewrites.redlib
imageRewrites.downdoot = imageRewrites.redlib
imageRewrites.shitter = imageRewrites.nitter

export function widgetScriptRules(config: Config, options: Settings, scope: RuleScope = {}): RuleDraft[] {
  const service = config.services.twitter
  const settings = service && scopedService(options, "twitter", scope)
  if (!settings) return []
  const mode = effectiveRedirectType(service, settings)
  if (mode === "main_frame") return []

  const instances = configuredInstances(options, settings.frontend) ?? []
  const localhost = !!service.frontends[settings.frontend]?.localhost && settings.instance === "localhost"
  const preferred = priorityInstance(options, settings.frontend, instances)
  const destination = twitterEmbedInstance(settings.frontend, instances, localhost, preferred)
  if (!destination) return []

  const excludedInitiatorDomains = [destination.hostname]
  if (mode === "sub_frame") excludedInitiatorDomains.push("twitter.com", "x.com")
  return [
    serviceRule(
      {
        priority: rulePriority(scope),
        action: { type: RuleActionType.REDIRECT, redirect: { extensionPath: widgetPath } },
        condition: regexCondition(
          String.raw`^https?://platform\.(?:twitter|x)\.com/widgets\.js(?:[?#]|$)`,
          [ResourceType.SCRIPT],
          { requestMethods: [GET], excludedInitiatorDomains }
        ),
      },
      ["twitter"]
    ),
  ]
}

export function imageRules(config: Config, options: Settings, scope: RuleScope = {}): RuleDraft[] {
  const rules: RuleDraft[] = []
  const basePriority = rulePriority(scope)
  const resourceTypes = [ResourceType.IMAGE]
  for (const [name, service] of Object.entries(config.services)) {
    const settings = scopedService(options, name, scope)
    if (!settings) continue
    const frontend = selectedFrontend(settings, "image", service)
    const info = service.frontends[frontend]
    const local =
      info?.localhost && settings.instance === "localhost" ? new URL(`http://${frontend}.localhost:8080`) : undefined
    const targets = new Map(
      serviceTargets(name, service, settings, frontend).map(({ index, target }) => [index, target])
    )
    const instanceList = configuredInstances(options, frontend) ?? []
    const excludedInitiatorDomains = new Set<string>()
    if (local) excludedInitiatorDomains.add(local.hostname)
    for (const instance of instanceList) {
      if (URL.canParse(instance)) excludedInitiatorDomains.add(new URL(instance).hostname)
    }
    const add = (target: RouteTarget, filter: string, action: RuleAction, exclusions = {}) =>
      rules.push(
        serviceRule(
          {
            priority: basePriority,
            action,
            condition: regexCondition(filter, resourceTypes, { ...domains(target), ...exclusions }),
          },
          [name],
          target.excludeUrls
        )
      )

    if (service.embeddable && effectiveRedirectType(service, settings) !== "both") {
      if (settings.unsupportedUrls === "block") {
        for (const target of targets.values()) {
          add(target, target.pattern, { type: RuleActionType.BLOCK })
          rules.push(...targetExclusions(target, resourceTypes, basePriority, [name]))
        }
      }
      continue
    }

    const rewrites = imageRewrites[frontend]
    if (!rewrites?.length) continue
    const preferred = priorityInstance(options, frontend, instanceList)
    const destination = local ?? firstEligibleInstance(instanceList, preferred)
    if (!destination) continue
    const base = destination.href.replace(/\/$/, "")
    const rootInstance =
      destination.pathname === "/"
        ? destination
        : preferred && rewrites.some(([, , , transform]) => transform === "removeSi")
          ? firstEligibleInstance(instanceList, undefined, url => url.pathname === "/")
          : undefined
    for (const [index, pattern, path, transform] of rewrites) {
      const target = targets.get(index)
      if (!target) continue
      const filter = `^https?://${pattern}${pattern.endsWith("$") ? "" : ".*"}`
      let redirect: chrome.declarativeNetRequest.Redirect
      if (transform === "removeSi") {
        if (!rootInstance) continue
        redirect = {
          transform: {
            scheme: rootInstance.protocol === "https:" ? "https" : "http",
            host: rootInstance.hostname,
            port: rootInstance.port,
            queryTransform: { removeParams: ["si"] },
          },
        }
      } else {
        redirect = { regexSubstitution: `${transform === "booruMedia" ? "https://media.booruview.com" : base}${path}` }
      }
      add(
        target,
        filter,
        { type: RuleActionType.REDIRECT, redirect },
        excludedInitiatorDomains.size ? { excludedInitiatorDomains: [...excludedInitiatorDomains] } : {}
      )
      rules.push(...targetExclusions(target, resourceTypes, basePriority, [name]))
    }
  }
  return rules
}

export async function supportedRules(rules: RuleDraft[], onResult?: RuleResult): Promise<RuleDraft[]> {
  const checks = new Map<string, Promise<chrome.declarativeNetRequest.IsRegexSupportedResult>>()
  function checkRegex(regex: string, requireCapturing = false) {
    const key = `${requireCapturing}:${regex}`
    let check = checks.get(key)
    if (!check) {
      check = dnr.isRegexSupported({ regex, isCaseSensitive: true, requireCapturing })
      checks.set(key, check)
    }
    return check
  }

  async function validate(rule: RuleDraft, batch = navigationBatches.get(rule)): Promise<RuleDraft[]> {
    function report(accepted: boolean) {
      if (!onResult) return
      const services = batch ? new Set(batch.flatMap(item => [...item.services])) : ruleServices.get(rule)
      if (services) for (const service of services) onResult(service, rule, accepted)
    }
    const regex = rule.condition.regexFilter
    if (!regex) {
      report(true)
      return [rule]
    }
    // A direct action cannot honor exclusions the browser cannot install.
    // The navigation router can still check them in JavaScript.
    for (const exclusion of requiredExclusions.get(rule) ?? []) {
      if (!(await checkRegex(exclusion)).isSupported) {
        report(false)
        return []
      }
    }
    const requireCapturing = rule.action.redirect?.regexSubstitution !== undefined
    const result = await checkRegex(regex, requireCapturing)
    if (result.isSupported) {
      report(true)
      return [rule]
    }
    if (batch && batch.length > 1) {
      const middle = Math.floor(batch.length / 2)
      const halves = [batch.slice(0, middle), batch.slice(middle)]
      const supported: RuleDraft[] = []
      for (const patterns of halves) {
        supported.push(
          ...(await validate(
            { ...rule, condition: { ...rule.condition, regexFilter: batchPattern(patterns) } },
            patterns
          ))
        )
      }
      return supported
    }
    report(false)
    if (rule.priority !== priority.exception) console.warn("LibRedirect rule rejected:", regex, result.reason)
    return []
  }
  const supported: RuleDraft[] = []
  const batchSize = 32
  for (let start = 0; start < rules.length; start += batchSize) {
    const results = await Promise.all(rules.slice(start, start + batchSize).map(rule => validate(rule)))
    for (const result of results) supported.push(...result)
  }
  return supported
}

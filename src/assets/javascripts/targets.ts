import { desktopVideoTargets } from "./desktop-apps.ts"
import { configuredInstances, priorityInstance, serviceSettings } from "./types.ts"
import { instanceUrl } from "./utils.ts"
import type {
  Config,
  RedirectType,
  RequestType,
  RouteTarget,
  ServiceDefinition,
  ServiceSettings,
  Settings,
} from "./types.ts"

const patterns = new Map<string, RegExp>()
const normalizedTargets = new WeakMap<ServiceDefinition["targets"], { index: number; target: RouteTarget }[]>()
const googleSearchTargetIndex = 2
const googleWwwSearchPattern = String.raw`^https?://www\.google\.com/search\?(?:[^&#]*&)*q=`
export const twitterImageHost = "pbs.twimg.com"
export const booruViewMediaOrigin = "https://media.booruview.com"
export const twitterTrackingParams = ["ref_src", "ref_url", "s", "t"] as const
export const redditImageHost = /^(?:(?:external-)?preview|i)\.redd\.it$/
export const tenorMediaHost = /^media1?\.tenor\.com$/
export const stackExchangePostPath = /^\/(?:(?:a|q)\/\d+(?:\/\d+)?|questions\/\d+(?:\/[^/]+(?:\/\d+)?)?)\/?$/
export const pinterestMediaPaths: Readonly<Record<string, string>> = {
  binternet: "/image_proxy.php",
  painterest: "/_/proxy",
  pinless: "/image",
}
export const quoraLanguage = /^(?!www$)[a-z]{2,3}(?:-[a-z\d]{2,8})*$/i
export const noInstanceOrigin = "https://no-instance.libredirect.invalid"
export const virtualHost = /^https?:\/\/(?:[^/?#]+\.)?libredirect\.invalid(?:[/:?#]|$)/
export const isVirtual = (url: URL) => virtualHost.test(url.href)

export function isTwitterWidgetHost(hostname: string) {
  return hostname === "platform.x.com" || hostname === "platform.twitter.com"
}

export function firstEligibleInstance(
  instances: readonly string[],
  preferred: string | undefined,
  accepts?: (url: URL) => boolean
) {
  const isEligible = (url?: URL): url is URL => !!url && !url.username && !url.password && (!accepts || accepts(url))
  const pinned = preferred ? instanceUrl(preferred) : undefined
  if (isEligible(pinned)) return pinned
  for (const value of instances) {
    if (value === preferred) continue
    const url = instanceUrl(value)
    if (isEligible(url)) return url
  }
}

export function twitterEmbedInstance(
  frontend: string,
  instances: readonly string[],
  localhost: boolean,
  preferred?: string
) {
  if (frontend !== "nitter" && frontend !== "shitter") return
  if (localhost) return new URL(`http://${frontend}.localhost:8080`)
  // The widget script and iframe share an instance. Public embeds require HTTPS.
  return firstEligibleInstance(instances, preferred, url => url.protocol === "https:")
}

export function exceptionUrl(value: URL | string) {
  const url = typeof value === "string" ? URL.parse(value) : value
  return url?.protocol === "http:" || url?.protocol === "https:" ? url : undefined
}

export function compileExceptionPattern(pattern: string) {
  if (!pattern) return
  try {
    return new RegExp(pattern)
  } catch {
    return undefined
  }
}

function matches(pattern: string, href: string) {
  let compiled = patterns.get(pattern)
  if (!compiled) {
    compiled = new RegExp(pattern)
    patterns.set(pattern, compiled)
  }
  return compiled.test(href)
}

export function domainMatches(hostname: string, domain: string) {
  return hostname === domain || hostname.endsWith(`.${domain}`)
}

export function matchesTargets(targets: ReturnType<typeof serviceTargets>, href: string, hostname: string) {
  return targets.some(
    ({ target }) =>
      (!target.includeDomains || target.includeDomains.some(domain => domainMatches(hostname, domain))) &&
      !target.excludeDomains?.some(domain => domainMatches(hostname, domain)) &&
      matches(target.pattern, href) &&
      !target.excludeUrls?.some(pattern => matches(pattern, href))
  )
}

export function serviceTargets(
  service: string,
  definition: ServiceDefinition,
  settings?: ServiceSettings,
  frontend?: string
) {
  const metadata = frontend ? definition.frontends[frontend] : undefined
  if (frontend === "customDesktopApp" && !settings?.desktopProtocol) return []
  const desktopVideo = frontend === "tubehaus" || frontend === "mpv" || frontend === "customDesktopApp"
  const entries = desktopVideo ? desktopVideoTargets : (metadata?.targets ?? definition.targets)
  let targets = normalizedTargets.get(entries)
  if (!targets) {
    targets = entries.map((entry, index) => ({
      index,
      target: typeof entry === "string" ? { pattern: entry } : entry,
    }))
    normalizedTargets.set(entries, targets)
  }
  if (!frontend) return targets
  const googleMode = service === "search" ? settings?.redirectGoogle : undefined
  if (googleMode === "www") {
    return targets.flatMap(entry => {
      if (entry.index === googleSearchTargetIndex)
        return [{ ...entry, target: { ...entry.target, pattern: googleWwwSearchPattern } }]
      return metadata?.excludeTargets?.includes(entry.index) ? [] : [entry]
    })
  }
  const excluded = googleMode === true ? undefined : metadata?.excludeTargets
  const disableTwimg = service === "twitter" && settings?.disableTwimg
  if (excluded?.length || disableTwimg) {
    targets = targets.filter(
      ({ index, target }) => !excluded?.includes(index) && !(disableTwimg && target.pattern.includes("twimg"))
    )
  }
  const exclusions = metadata?.targetExclusions
  if (!exclusions) return targets
  return targets.map(entry => {
    const extra = exclusions[entry.index]
    if (!extra?.length) return entry
    return {
      index: entry.index,
      target: { ...entry.target, excludeUrls: [...(entry.target.excludeUrls ?? []), ...extra] },
    }
  })
}

export function effectiveRedirectType(definition: ServiceDefinition, settings: ServiceSettings): RedirectType {
  const frontend = definition.frontends[settings.frontend]
  if (frontend?.embeddable) return settings.redirectType ?? "main_frame"
  if (
    frontend?.desktopApp &&
    settings.redirectType === "both" &&
    Object.values(definition.frontends).some(entry => entry.embeddable)
  )
    return "both"
  return "main_frame"
}

export function selectedFrontend(settings: ServiceSettings, type: RequestType, definition: ServiceDefinition) {
  if (
    type !== "main_frame" &&
    definition.frontends[settings.frontend]?.desktopApp &&
    effectiveRedirectType(definition, settings) !== "main_frame"
  ) {
    const configured = settings.embedFrontend
    if (configured && definition.frontends[configured]?.embeddable) return configured
    return (
      definition.options.embedFrontend ??
      Object.keys(definition.frontends).find(frontend => definition.frontends[frontend].embeddable) ??
      settings.frontend
    )
  }
  return settings.frontend
}

const fixedDestinations: Readonly<Record<string, string>> = {
  duckDuckGoAiChat: "https://duckduckgo.com/?q=DuckDuckGo+AI+Chat&ia=chat&duckai=1",
  protonLumo: "https://lumo.proton.me/",
}

export function staticDestination(frontend: string): string | undefined {
  return Object.hasOwn(fixedDestinations, frontend) ? fixedDestinations[frontend] : undefined
}

const ruleRevisions = new WeakMap<Settings, { config: Config; revision: string }>()

// Keep the revision independent of presentation settings.
export function ruleRevision(config: Config, options: Settings) {
  const cached = ruleRevisions.get(options)
  if (cached?.config === config) return cached.revision
  const inputs = Object.entries(config.services).map(([name, definition]) => {
    const settings = serviceSettings(options, name)
    if (!settings) return null
    const imageFrontend = selectedFrontend(settings, "image", definition)
    return [
      settings.enabled,
      settings.frontend,
      settings.embedFrontend,
      !!settings.desktopProtocol,
      settings.redirectType,
      settings.unsupportedUrls,
      settings.redirectOnlyInIncognito,
      settings.redirectGoogle,
      settings.disableTwimg,
      settings.instance,
      configuredInstances(options, settings.frontend),
      priorityInstance(options, settings.frontend),
      imageFrontend !== settings.frontend && configuredInstances(options, imageFrontend),
      imageFrontend !== settings.frontend && priorityInstance(options, imageFrontend),
    ]
  })
  const revision = JSON.stringify([
    !!options.redirectOnlyInIncognito,
    options.exceptions?.url ?? [],
    options.exceptions?.regex ?? [],
    inputs,
  ])
  ruleRevisions.set(options, { config, revision })
  return revision
}

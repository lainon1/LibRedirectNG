import type { RedirectType, RequestType, RouteTarget, ServiceDefinition, ServiceSettings } from "./types.ts"

const patterns = new Map<string, RegExp>()
const normalizedTargets = new WeakMap<ServiceDefinition, { index: number; target: RouteTarget }[]>()

export function exceptionUrl(value: URL | string) {
  const url = typeof value === "string" ? URL.parse(value) : value
  return url?.protocol === "http:" || url?.protocol === "https:" ? url : undefined
}
function matches(pattern: string, href: string) {
  let compiled = patterns.get(pattern)
  if (!compiled) {
    compiled = new RegExp(pattern)
    patterns.set(pattern, compiled)
  }
  return compiled.test(href)
}

function domainMatches(hostname: string, domain: string) {
  return hostname === domain || hostname.endsWith(`.${domain}`)
}

export function matchesTarget(url: URL, target: RouteTarget) {
  const hostname = url.hostname
  return (
    (!target.includeDomains || target.includeDomains.some(domain => domainMatches(hostname, domain))) &&
    !target.excludeDomains?.some(domain => domainMatches(hostname, domain)) &&
    matches(target.pattern, url.href) &&
    !target.excludeUrls?.some(pattern => matches(pattern, url.href))
  )
}

export function serviceTargets(
  service: string,
  definition: ServiceDefinition,
  settings?: ServiceSettings,
  frontend?: string
) {
  let targets = normalizedTargets.get(definition)
  if (!targets) {
    targets = definition.targets.map((entry, index) => ({
      index,
      target: typeof entry === "string" ? { pattern: entry } : entry,
    }))
    normalizedTargets.set(definition, targets)
  }
  if (!frontend) return targets
  const excluded =
    service === "search" && settings?.redirectGoogle ? undefined : definition.frontends[frontend]?.excludeTargets
  const disableTwimg = service === "twitter" && settings?.disableTwimg
  if (!excluded?.length && !disableTwimg) return targets
  return targets.filter(
    ({ index, target }) => !excluded?.includes(index) && !(disableTwimg && target.pattern.includes("twimg"))
  )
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
    return settings.embedFrontend ?? settings.frontend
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

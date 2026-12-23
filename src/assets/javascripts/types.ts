export type FrameType = "main_frame" | "sub_frame"
export type RedirectType = FrameType | "both"
export type RequestType = FrameType | "image"
export type UnsupportedUrls = "bypass" | "block"

export interface ServiceSettings {
  enabled: boolean
  frontend: string
  redirectType?: RedirectType
  embedFrontend?: string
  unsupportedUrls?: UnsupportedUrls
  redirectOnlyInIncognito?: boolean
  redirectGoogle?: boolean | "www"
  desktopProtocol?: string
  openEmbedsInFreeTube?: boolean
  disableTwimg?: boolean
  instance?: string
}

export interface FrontendDefinition {
  name: string
  url: string
  instanceList?: boolean
  fixedInstance?: string
  embeddable?: boolean
  desktopApp?: boolean
  localhost?: boolean
  excludeTargets?: number[]
  targetExclusions?: Record<number, string[]>
  targets?: (string | RouteTarget)[]
  imageType?: string
}

export interface RouteTarget {
  pattern: string
  includeDomains?: string[]
  excludeDomains?: string[]
  excludeUrls?: string[]
}

export interface ServiceDefinition {
  name: string
  nameMessage?: string
  url: string
  imageType?: string
  embeddable?: boolean
  mainFrameOnly?: boolean
  targets: (string | RouteTarget)[]
  frontends: Record<string, FrontendDefinition>
  options: ServiceSettings
}

export interface Config {
  services: Record<string, ServiceDefinition>
  networks: Record<string, { name: string; tld: string }>
}

// Storage and settings exports use a flat object keyed by service and frontend.
export interface Settings extends Record<string, unknown> {
  exceptions: { url: string[]; regex: string[] }
  theme: string
  popupServices: string[]
  fetchInstances: string
  redirectOnlyInIncognito: boolean
  linkContextMenu?: boolean
  priorityInstances?: Record<string, string | null>
}

export type InstanceLists = Record<string, Record<string, string[]>>
export type InstanceBlacklist = Record<string, string[]>
export type InstanceChallenge = "anubis" | "cloudflare" | "go-away"
export interface PingResult {
  color?: string
  value?: string
  challenge?: InstanceChallenge
}
export type PingCache = Record<string, PingResult>

export function serviceSettings(settings: Settings, service: string): ServiceSettings {
  return settings[service] as ServiceSettings
}

export function configuredInstances(settings: Settings, frontend: string): string[] | undefined {
  const instances = settings[frontend]
  return Array.isArray(instances) ? instances : undefined
}

export function priorityInstance(
  settings: Settings,
  frontend: string,
  instances = configuredInstances(settings, frontend)
) {
  const value = settings.priorityInstances?.[frontend]
  return typeof value === "string" && instances?.includes(value) ? value : undefined
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export interface NavigationResponse {
  url?: string
  blocked?: boolean
  requireClick?: boolean
  retryable?: true
}

export type RedirectAvailability = { ready: boolean; requiresInstance?: true; sameOrigin?: true }

export type RuleStatus = "active" | "partial" | "unavailable" | "incognito" | "error"
export type RuleStatuses = Partial<Record<string, RuleStatus>>
export type RuleStatusSnapshot = { revision: string; status: RuleStatuses; retryRequired?: true }
export const ruleStatusKey = "dynamicRuleStatuses"
export const privateRuleStatusKey = "privateRuleStatuses"

export type ExceptionCoverage = {
  navigationOnly: string[]
  navigationOnlyUrls: string[]
  unavailableUrls: string[]
}

export type InstancePickContext = { generation?: string; source: string }
export type RedirectInstanceChoice = { frontend: string; instance: string }

export interface InstanceSwitchRequest {
  service?: string
  frontend?: string
  previousInstance?: string
  preferredInstance?: string
  addPreferredInstance?: boolean
  removeCurrent?: boolean
  pickContext?: InstancePickContext
}

export type PreviousInstance = Required<Pick<InstanceSwitchRequest, "service" | "frontend" | "previousInstance">>

export type NavigationMessage =
  | { message: "resolveNavigation"; routerId?: string }
  | { message: "openOriginalFromNotice" }
  | { message: "getRuleStatus" }
  | { message: "getExceptionCoverage" }
  | { message: "getPreviousInstance"; tabId: number; expectedUrl: string }
  | { message: "getRedirectAvailability"; tabId: number; expectedUrl: string }
  | {
      message: "retryNavigation"
      url: string
      enable?: boolean
      picked?: { frontend: string; instance: string; context?: InstancePickContext }
    }
  | { message: "validateRuleBudget"; settings: Settings }
  | { message: "addException"; field: "url" | "regex"; value: string }
  | { message: "saveRuleSetting"; section: string; field?: string; value: string | boolean | null }
  | {
      message: "editInstances"
      frontend: string
      add: readonly string[]
      remove: readonly string[] | "all"
      pickContext?: InstancePickContext
    }
  | { message: "reverse"; tabId: number; expectedUrl: string }
  | { message: "redirect"; tabId: number; expectedUrl: string; instanceChoice?: RedirectInstanceChoice }
  | ({ message: "switchInstance"; tabId: number; expectedUrl: string } & InstanceSwitchRequest)

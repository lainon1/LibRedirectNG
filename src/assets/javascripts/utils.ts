import rawConfig from "../../config.json"
import { readSettings } from "./settings.ts"
import type { Config, InstanceBlacklist, InstanceChallenge, InstanceLists } from "./types.ts"
import { isRecord } from "./types.ts"

function getRandomInstance<T>(instances: readonly T[]): T | undefined {
  return instances[~~(instances.length * Math.random())]
}

export function instanceUrl(value: string) {
  const url = URL.parse(value)
  return (url?.protocol === "http:" || url?.protocol === "https:") && !/[?#]/.test(url.href) ? url : undefined
}

export function instanceInputUrl(value: string) {
  const input = value.trim()
  const direct = instanceUrl(input)
  if (direct) return direct
  // A host with an optional port or base path can be pasted without a scheme.
  if (/^(?:\[[\da-f:]+\]|[^\s:/\\@?#]+)(?::\d+)?(?:\/|$)/i.test(input)) {
    return instanceUrl(`https://${input}`)
  }
}

const instanceBases = new Map<string, { origin: string; path: string; prefix: string }>()

function instanceBase(instance: string) {
  const cached = instanceBases.get(instance)
  if (cached) return cached
  const url = instanceUrl(instance)
  if (!url) return
  const path = url.pathname.replace(/\/+$/, "")
  const base = { origin: url.origin, path, prefix: `${path}/` }
  // Retain parsed strings across settings changes without retaining old instance lists.
  if (instanceBases.size >= 512) {
    const oldest = instanceBases.keys().next().value
    if (oldest !== undefined) instanceBases.delete(oldest)
  }
  instanceBases.set(instance, base)
  return base
}

export function hasInstanceOrigin(instances: readonly string[], origin: string) {
  return instances.some(instance => instanceBase(instance)?.origin === origin)
}

function relativeInstancePath(origin: string, pathname: string, instance: string) {
  const base = instanceBase(instance)
  if (!base || origin !== base.origin) return
  if (pathname === base.path) return "/"
  if (pathname.startsWith(base.prefix)) return pathname.slice(base.path.length)
}

export function instancePath(url: URL, instance: string) {
  return relativeInstancePath(url.origin, url.pathname, instance)
}

export function findInstance(url: URL, instances: readonly string[]) {
  const { origin, pathname } = url
  let match: { index: number; path: string } | undefined
  for (let index = 0; index < instances.length; index++) {
    const path = relativeInstancePath(origin, pathname, instances[index])
    if (path === "/") return { index, path }
    if (path !== undefined && (!match || path.length < match.path.length)) match = { index, path }
  }
  return match
}

function protocolHost(url: URL) {
  return url.href.replace(/\/+$/, "")
}

export const bundledConfig = rawConfig as Config
const config = Promise.resolve(bundledConfig)
function getConfig() {
  return config
}

const instanceSources = {
  github: "https://raw.githubusercontent.com/libredirect/instances/main",
  codeberg: "https://codeberg.org/LibRedirect/instances/raw/branch/main",
}
type InstanceSource = keyof typeof instanceSources
const instanceAliases = [
  ["invidiousMusic", "invidious"],
  ["vividMusic", "vivid"],
  ["typetypeMusic", "typetype"],
  ["ytifyMusic", "ytify"],
  ["tuboSoundcloud", "tubo"],
  ["tuboYoutube", "tubo"],
] as const
const directoryFrontends = new Set<string>(instanceAliases.map(([, frontend]) => frontend))
for (const service of Object.values(bundledConfig.services)) {
  for (const [frontend, definition] of Object.entries(service.frontends)) {
    if (definition.instanceList) directoryFrontends.add(frontend)
  }
}
const directoryMaxAge = 24 * 60 * 60 * 1000
const directoryRetryDelay = 5 * 60 * 1000
const directoryRevisionHeader = "x-libredirect-directory-revision"
const directoryOriginsHeader = "x-libredirect-directory-origins"
const directoryListRetryHeader = "x-libredirect-directory-list-retry"
const directoryWarningRefreshHeader = "x-libredirect-directory-warning-refresh"

type DirectoryRequest = { refresh?: boolean; signal?: AbortSignal; listOnly?: boolean }
export type InstanceDirectory = {
  list: InstanceLists
  blacklist?: InstanceBlacklist
  updatedAt: number
}

async function readDirectory(response?: Response): Promise<InstanceDirectory | undefined> {
  if (!response) return
  const data: unknown = await response.json()
  if (!isRecord(data) || !isRecord(data.list) || typeof data.updatedAt !== "number" || !Number.isFinite(data.updatedAt))
    return
  let usable = false
  for (const [frontend, networks] of Object.entries(data.list)) {
    if (!isRecord(networks)) return
    for (const urls of Object.values(networks)) {
      if (!Array.isArray(urls) || urls.some(url => typeof url !== "string")) return
      usable ||= directoryFrontends.has(frontend) && urls.length > 0
    }
  }
  if (!usable) return
  return {
    list: data.list as InstanceLists,
    blacklist: normalizeBlacklist(isRecord(data.blacklist) ? data.blacklist : undefined),
    updatedAt: data.updatedAt,
  }
}

type DirectoryOrigins = Map<string, Map<string, string[]>>
const directoryOrigins = new Map<string, { revision: string | null; index: Promise<DirectoryOrigins> }>()

function* directoryInstances(list: InstanceLists) {
  for (const [frontend, networks] of Object.entries(list)) {
    for (const instances of Object.values(networks)) {
      for (const instance of instances) {
        const url = instanceUrl(instance)
        if (url) yield { frontend, instance, origin: url.origin }
      }
    }
  }
}

async function indexDirectory(response: Response): Promise<DirectoryOrigins> {
  const directory = await readDirectory(response)
  const origins: DirectoryOrigins = new Map()
  for (const { frontend, instance, origin } of directoryInstances(directory?.list ?? {})) {
    let frontends = origins.get(origin)
    if (!frontends) {
      frontends = new Map()
      origins.set(origin, frontends)
    }
    let matches = frontends.get(frontend)
    if (!matches) {
      matches = []
      frontends.set(frontend, matches)
    }
    matches.push(instance)
  }
  return origins
}

async function getCachedInstancesForOrigin(source: string, origin: string) {
  if (source !== "github" && source !== "codeberg") return
  try {
    const cache = await globalThis.caches?.open("public-instances-v1")
    const response = await cache?.match(`${instanceSources[source]}/data.json`)
    if (!response) {
      directoryOrigins.delete(source)
      return
    }
    const revision = response.headers.get(directoryRevisionHeader)
    const cached = directoryOrigins.get(source)
    if (revision !== null && cached?.revision === revision) {
      void response.body?.cancel().catch(() => {})
      return (await cached.index).get(origin)
    }
    const origins = response.headers.get(directoryOriginsHeader)
    if (origins !== null && !` ${origins} `.includes(` ${origin} `)) {
      void response.body?.cancel().catch(() => {})
      return
    }
    const index = indexDirectory(response)
    directoryOrigins.set(source, { revision, index })
    try {
      return (await index).get(origin)
    } catch (error) {
      if (directoryOrigins.get(source)?.index === index) directoryOrigins.delete(source)
      throw error
    }
  } catch {
    // Some private contexts do not expose the cache.
  }
}

async function fetchInstancesFile(url: string, signal?: AbortSignal) {
  try {
    const timeout = AbortSignal.timeout(10000)
    const response = await fetch(url, {
      cache: "reload",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (response.ok) {
      const data: unknown = await response.json()
      if (isRecord(data)) return data
    }
  } catch {
    return undefined
  }
}

function normalizeInstanceList(raw: Record<string, unknown>) {
  const list: InstanceLists = Object.create(null)
  for (const [frontend, network] of Object.entries(raw)) {
    if (!directoryFrontends.has(frontend) || !isRecord(network)) continue
    const groups = new Map<string, Set<string>>()
    for (const [name, urls] of Object.entries(network)) {
      if (!Object.hasOwn(bundledConfig.networks, name) || !Array.isArray(urls)) continue
      const values: unknown[] = urls
      for (const value of values) {
        const url = typeof value === "string" ? instanceUrl(value) : undefined
        if (!url || url.username || url.password || url.hostname.endsWith(".loki")) continue
        const group = url.hostname.endsWith(".ygg") ? "ygg" : name
        let instances = groups.get(group)
        if (!instances) {
          instances = new Set()
          groups.set(group, instances)
        }
        instances.add(protocolHost(url))
      }
    }
    if (groups.size) {
      list[frontend] = Object.fromEntries(Array.from(groups, ([name, urls]) => [name, [...urls]]))
    }
  }
  for (const [alias, frontend] of instanceAliases) {
    if (!list[alias] && list[frontend]) list[alias] = list[frontend]
  }
  return list
}

function normalizeBlacklist(raw: Record<string, unknown> | undefined): InstanceBlacklist | undefined {
  if (!raw) return
  const blacklist: InstanceBlacklist = Object.create(null)
  for (const [provider, urls] of Object.entries(raw)) {
    if (!Array.isArray(urls)) return
    if (provider !== "anubis" && provider !== "cloudflare" && provider !== "go-away") continue
    const instances = new Set<string>()
    const values: unknown[] = urls
    for (const value of values) {
      const url = typeof value === "string" ? instanceUrl(value) : undefined
      if (url && !url.username && !url.password) instances.add(protocolHost(url))
    }
    if (urls.length && !instances.size) return
    blacklist[provider] = [...instances]
  }
  return blacklist
}

async function readCachedDirectory(url: string) {
  let cache: Cache | undefined
  let cached: Response | undefined
  let previous: InstanceDirectory | undefined
  try {
    // Keep the directory outside storage.local so settings reads stay small.
    cache = await globalThis.caches?.open("public-instances-v1")
    cached = await cache?.match(url)
    previous = await readDirectory(cached)
  } catch {
    // CacheStorage can be unavailable in some browsing contexts.
  }
  return { cache, cached, previous }
}

function canUseCachedList(directory: InstanceDirectory | undefined, retryAt: number, now: number) {
  return (
    !!directory &&
    directory.updatedAt <= now &&
    (now - directory.updatedAt < directoryMaxAge || (retryAt > now && retryAt <= now + directoryRetryDelay))
  )
}

async function loadInstanceDirectory(
  source: InstanceSource,
  request: DirectoryRequest
): Promise<InstanceDirectory | undefined> {
  if (request.signal?.aborted) return
  const base = instanceSources[source]
  const url = `${base}/data.json`
  const { cache, cached, previous } = await readCachedDirectory(url)
  if (request.signal?.aborted) return
  const now = Date.now()
  const listRetry = Number(cached?.headers.get(directoryListRetryHeader) ?? 0)
  const warningRefresh = Number(cached?.headers.get(directoryWarningRefreshHeader) ?? 0)
  const fetchList = request.refresh || !canUseCachedList(previous, listRetry, now)
  const fetchWarnings =
    !request.listOnly &&
    (request.refresh || !previous || !(warningRefresh > now && warningRefresh <= now + directoryMaxAge))
  if (!fetchList && !fetchWarnings) return previous
  const [raw, blocked] = await Promise.all([
    fetchList ? fetchInstancesFile(url, request.signal) : undefined,
    fetchWarnings ? fetchInstancesFile(`${base}/blacklist.json`, request.signal) : undefined,
  ])
  if (request.signal?.aborted) return
  const list = raw && normalizeInstanceList(raw)
  const receivedAt = Date.now()
  const updatedList = list && Object.keys(list).length ? { list, updatedAt: receivedAt } : undefined
  const available = updatedList ?? previous
  if (!available) return
  const warnings = normalizeBlacklist(blocked)
  const directory = { ...available, blacklist: warnings ?? previous?.blacklist }
  const nextListRetry = fetchList ? (updatedList ? 0 : receivedAt + directoryRetryDelay) : listRetry
  const nextWarningRefresh = fetchWarnings
    ? receivedAt + (warnings ? directoryMaxAge : directoryRetryDelay)
    : warningRefresh
  try {
    if (cache) {
      const previousHeaders = updatedList ? undefined : cached?.headers
      let origins = previousHeaders?.get(directoryOriginsHeader)
      if (origins == null) {
        const distinct = new Set<string>()
        for (const entry of directoryInstances(directory.list)) distinct.add(entry.origin)
        origins = [...distinct].join(" ")
      }
      await cache.put(
        url,
        Response.json(directory, {
          headers: {
            [directoryRevisionHeader]: previousHeaders?.get(directoryRevisionHeader) ?? crypto.randomUUID(),
            [directoryOriginsHeader]: origins,
            [directoryListRetryHeader]: String(nextListRetry),
            [directoryWarningRefreshHeader]: String(nextWarningRefresh),
          },
        })
      )
    }
  } catch {
    // The fetched directory remains usable even if it could not be saved.
  }
  if (!request.signal?.aborted && (!request.refresh || updatedList)) return directory
}

const directoryRequests = new Map<InstanceSource, Promise<InstanceDirectory | undefined>>()

async function getInstanceDirectory(
  source: string,
  request: DirectoryRequest = {}
): Promise<InstanceDirectory | undefined> {
  if ((source !== "github" && source !== "codeberg") || request.signal?.aborted) return
  if (request.listOnly && !request.refresh) {
    const { cached, previous } = await readCachedDirectory(`${instanceSources[source]}/data.json`)
    if (request.signal?.aborted) return
    const listRetry = Number(cached?.headers.get(directoryListRetryHeader) ?? 0)
    if (canUseCachedList(previous, listRetry, Date.now())) return previous
  }
  const load = () => loadInstanceDirectory(source, request)
  const locks = globalThis.navigator?.locks
  if (locks) {
    try {
      return await locks.request(`libredirect-public-instances-${source}`, { signal: request.signal }, load)
    } catch {
      if (request.signal?.aborted) return
    }
  }
  const pending = directoryRequests.get(source)
  const next = pending ? pending.then(load, load) : load()
  directoryRequests.set(source, next)
  try {
    return await next
  } finally {
    if (directoryRequests.get(source) === next) directoryRequests.delete(source)
  }
}

export type ProbeResult =
  | { kind: "ok"; time: number; protection?: InstanceChallenge }
  | { kind: "challenge"; provider: InstanceChallenge }
  | { kind: "http-error"; status: number }
  | { kind: "redirect" }
  | { kind: "unreachable" }

async function inspectProbeHtml(
  response: Response,
  signal: AbortSignal
): Promise<InstanceChallenge | "incomplete" | undefined> {
  if (!response.headers.get("content-type")?.toLowerCase().startsWith("text/html")) return
  if (!response.body) return "incomplete"
  // Sample the start of the page. A streaming body must not use up the retry window.
  const prefix = new Uint8Array(8192)
  const reader = response.body.getReader()
  const cancel = () => {
    void reader.cancel().catch(() => {})
  }
  const sampleWindow = 750
  let timer = response.ok ? undefined : setTimeout(cancel, sampleWindow)
  signal.addEventListener("abort", cancel, { once: true })
  let offset = 0
  try {
    while (offset < prefix.length) {
      const { value, done } = await reader.read()
      if (done) break
      const chunk = value.subarray(0, prefix.length - offset)
      prefix.set(chunk, offset)
      offset += chunk.length
      // A successful HTML response must deliver some data before it can be
      // considered reachable. Start its sampling window after those bytes.
      if (offset > 0) timer ??= setTimeout(cancel, sampleWindow)
    }
  } catch (error) {
    // A deadline can end sampling after the server has already responded.
    if (!signal.aborted || !offset) throw error
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", cancel)
    reader.releaseLock()
  }
  if (!offset) return "incomplete"
  const html = new TextDecoder().decode(prefix.subarray(0, offset))
  if (
    /Protected by\s+<a href=["']https:\/\/git\.gammaspectra\.live\/git\/go-away["']>go-away<\/a>\s*::\s*Request Id/i.test(
      html
    )
  )
    return "go-away"
  if (/<script id="anubis_challenge" type="application\/json">\s*\{/.test(html)) return "anubis"
}

function isGoAwayUrl(url: URL) {
  return /^\/\.well-known\/\.(?:go-away|git\.gammaspectra\.live\/git\/go-away\/cmd\/go-away)(?:\/|$)/.test(url.pathname)
}

function hasGoAwayProxy(headers: Headers) {
  const via = headers.get("via")
  return !!via && /(?:^|,)\s*[\w/.]+\s+(?:[\w./-]+\/)?go-away(?:@[^\s,()]+)?(?=\s*(?:\(|,|$))/i.test(via)
}

const redirectStatuses = new Set([301, 302, 303, 307, 308])
export function isRedirectStatus(status: number) {
  return redirectStatuses.has(status)
}

type ProbeFetch = (url: URL, signal: AbortSignal) => Promise<{ response: Response; location?: string }>

export async function fetchProbe(url: URL, signal: AbortSignal) {
  const response = await fetch(url, {
    redirect: "manual",
    cache: "no-store",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    signal,
  })
  return { response }
}

async function ping(href: string, signal?: AbortSignal, request: ProbeFetch = fetchProbe): Promise<ProbeResult> {
  const base = instanceUrl(href)
  if (!base || base.username || base.password) return { kind: "unreachable" }
  const controller = new AbortController()
  const timeout = AbortSignal.timeout(5000)
  const deadline = AbortSignal.any(signal ? [controller.signal, timeout, signal] : [controller.signal, timeout])
  const started = performance.now()
  const visited = new Set([base.href])
  let url = base
  let retried = false
  let protection: InstanceChallenge | undefined
  try {
    while (!deadline.aborted) {
      const result = await request(url, deadline).catch(() => undefined)
      if (deadline.aborted) return { kind: "unreachable" }
      if (!result) {
        if (retried) return { kind: "unreachable" }
        retried = true
        continue
      }
      const { response } = result
      if (response.headers.get("x-anubis-action")?.toLowerCase() === "challenge")
        return { kind: "challenge", provider: "anubis" }
      if (response.headers.get("cf-mitigated")?.toLowerCase() === "challenge")
        return { kind: "challenge", provider: "cloudflare" }
      if (hasGoAwayProxy(response.headers)) {
        if (response.status === 418) return { kind: "challenge", provider: "go-away" }
        protection = "go-away"
      }
      const refresh = response.headers.get("refresh")?.match(/^\s*\d+(?:\.\d+)?\s*;\s*url\s*=\s*(.+)$/i)?.[1]
      const refreshTarget = refresh && URL.parse(refresh.replace(/^["']|["']$/g, ""), url)
      if (refreshTarget && refreshTarget.origin === base.origin && isGoAwayUrl(refreshTarget))
        return { kind: "challenge", provider: "go-away" }
      if (response.type === "opaqueredirect" || isRedirectStatus(response.status)) {
        const location = response.headers.get("location") ?? result.location
        let next = location ? URL.parse(location, url) : null
        // Browsers hide Location on manual redirects. Try the other slash
        // form of the same base path without following an unverified target.
        if (!location && visited.size === 1 && base.pathname !== "/") {
          next = new URL(base)
          next.pathname = base.pathname.endsWith("/") ? base.pathname.slice(0, -1) : `${base.pathname}/`
        }
        if (!next || next.protocol !== base.protocol || next.origin !== base.origin || next.username || next.password)
          return { kind: "redirect" }
        if (isGoAwayUrl(next)) return { kind: "challenge", provider: "go-away" }
        next.hash = ""
        if (visited.size >= 4 || visited.has(next.href)) return { kind: "redirect" }
        void response.body?.cancel().catch(() => {})
        visited.add(next.href)
        url = next
        continue
      }
      const sample = await inspectProbeHtml(response, deadline).catch(() => "incomplete" as const)
      if (signal?.aborted) return { kind: "unreachable" }
      if (sample && sample !== "incomplete") return { kind: "challenge", provider: sample }
      if (response.ok && sample !== "incomplete") {
        const time = Math.trunc(performance.now() - started)
        return protection ? { kind: "ok", time, protection } : { kind: "ok", time }
      }
      if (deadline.aborted) return { kind: "unreachable" }
      if (!retried && (response.ok || response.status === 408 || response.status >= 500)) {
        void response.body?.cancel().catch(() => {})
        retried = true
        continue
      }
      return response.ok ? { kind: "unreachable" } : { kind: "http-error", status: response.status }
    }
  } catch {
    return { kind: "unreachable" }
  } finally {
    controller.abort()
  }
  return { kind: "unreachable" }
}

function prefsEncoded(prefs: Record<string, string>) {
  return new URLSearchParams(prefs).toString()
}

type InstancePick = { instance: string } | { error: InstancePickError }
export type InstancePickError =
  | "publicInstancesDisabled"
  | "publicInstancesUnavailable"
  | "noPublicInstances"
  | "autoPickNoAlternatives"
  | "autoPickFailed"
  | "autoPickTimedOut"

type InstanceProbe = (instance: string, signal?: AbortSignal) => Promise<ProbeResult>

async function autoPickInstance(
  clearnet: readonly string[],
  signal?: AbortSignal,
  probe: InstanceProbe = ping
): Promise<InstancePick> {
  if (!clearnet.length) return { error: "autoPickNoAlternatives" }
  const candidates = [...new Set(clearnet)]
  const stop = new AbortController()
  const timeout = AbortSignal.timeout(20000)
  const deadline = AbortSignal.any(signal ? [stop.signal, timeout, signal] : [stop.signal, timeout])
  let next = 0
  let winner: string | undefined
  await Promise.all(
    Array.from({ length: Math.min(5, candidates.length) }, async () => {
      while (!deadline.aborted && next < candidates.length) {
        const index = next++
        const pick = index + Math.floor(Math.random() * (candidates.length - index))
        const candidate = candidates[pick]
        candidates[pick] = candidates[index]
        candidates[index] = candidate
        try {
          if ((await probe(candidate, deadline)).kind === "ok" && !deadline.aborted) {
            winner = candidate
            stop.abort()
          }
        } catch {
          // A failed probe does not rule out the other candidates.
        }
      }
    })
  )
  return winner ? { instance: winner } : { error: timeout.aborted ? "autoPickTimedOut" : "autoPickFailed" }
}

async function pickPublicInstance(
  source: string,
  frontend: string,
  {
    current,
    excluded = [],
    signal,
    probe,
  }: {
    current?: URL
    excluded?: readonly string[]
    signal?: AbortSignal
    probe?: InstanceProbe
  } = {}
): Promise<InstancePick> {
  if (source === "disable") return { error: "publicInstancesDisabled" }
  const directory = await getInstanceDirectory(source, { signal, listOnly: true })
  if (!directory) return { error: "publicInstancesUnavailable" }
  const clearnet = directory.list[frontend]?.clearnet
  if (!clearnet?.length) return { error: "noPublicInstances" }
  const currentIndex = current && findInstance(current, clearnet)?.index
  const skip = new Set(excluded)
  const candidates = clearnet.filter((instance, index) => index !== currentIndex && !skip.has(instance))
  return autoPickInstance(candidates, signal, probe)
}

export function style(dark: boolean) {
  const vars = cssVariables(dark)
  return `color-scheme: ${dark ? "dark" : "light"};
  --text: ${vars.text};
  --muted: ${vars.muted};
  --bg-main: ${vars.bgMain};
  --bg-panel: ${vars.bgPanel};
  --bg-secondary: ${vars.bgSecondary};
  --border-color: ${vars.border};
  --active: ${vars.active};
  --accent-fill: ${vars.accentFill};
  --accent-ink: #281a06;
  --success: ${vars.success};
  --danger: ${vars.danger};
  --light-grey: ${vars.lightGrey};`
}

function cssVariables(darkTheme: boolean) {
  const dark = {
    text: "#f1f2f4",
    muted: "#b1b4bc",
    bgMain: "#15161a",
    bgPanel: "#1e2025",
    bgSecondary: "#292b31",
    border: "#3c3f48",
    active: "#ffd178",
    accentFill: "#f4bc5c",
    success: "#80d2a0",
    danger: "#ff969b",
    lightGrey: "#767983",
  }

  const light = {
    text: "#23252b",
    muted: "#585e6a",
    bgMain: "#f5f5f7",
    bgPanel: "#fff",
    bgSecondary: "#eceef2",
    border: "#d9dce2",
    active: "#854600",
    accentFill: "#f4bc5c",
    success: "#226840",
    danger: "#a32e37",
    lightGrey: "#737782",
  }
  return darkTheme ? dark : light
}

export default {
  getRandomInstance,
  protocolHost,
  getInstanceDirectory,
  getCachedInstancesForOrigin,
  getConfig,
  getOptions: readSettings,
  ping,
  prefsEncoded,
  style,
  autoPickInstance,
  pickPublicInstance,
}

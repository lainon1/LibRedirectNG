import rawConfig from "../../config.json"
import { readSettings } from "./settings.ts"
import type { Config, InstanceBlacklist, InstanceChallenge, InstanceLists, PingCache } from "./types.ts"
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

export function instancePath(url: URL, instance: string) {
  const base = instanceUrl(instance)
  if (!base || url.origin !== base.origin) return
  const path = base.pathname.replace(/\/+$/, "")
  if (url.pathname === path) return "/"
  if (url.pathname.startsWith(`${path}/`)) return url.pathname.slice(path.length)
}

export function findInstance(url: URL, instances: readonly string[]) {
  let match: { index: number; path: string } | undefined
  for (const [index, instance] of instances.entries()) {
    const path = instancePath(url, instance)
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

async function getPingCache(): Promise<PingCache> {
  const { pingCache } = await globalThis.chrome.storage.local.get("pingCache")
  return (pingCache as PingCache | undefined) ?? {}
}

const instanceSources = {
  github: "https://raw.githubusercontent.com/libredirect/instances/main",
  codeberg: "https://codeberg.org/LibRedirect/instances/raw/branch/main",
}
const directoryMaxAge = 24 * 60 * 60 * 1000

type DirectoryRequest = { refresh?: boolean; signal?: AbortSignal }
export type InstanceDirectory = {
  list: InstanceLists
  blacklist?: InstanceBlacklist
  updatedAt: number
}

async function readDirectory(cache: Cache | undefined, url: string): Promise<InstanceDirectory | undefined> {
  const response = await cache?.match(url)
  if (!response) return
  const data: unknown = await response.json()
  if (isRecord(data) && isRecord(data.list) && typeof data.updatedAt === "number") return data as InstanceDirectory
}

async function getCachedInstanceDirectory(source: string) {
  if (source !== "github" && source !== "codeberg") return
  try {
    const cache = await globalThis.caches?.open("public-instances-v1")
    return await readDirectory(cache, `${instanceSources[source]}/data.json`)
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
    if (!isRecord(network)) continue
    const groups = new Map<string, Set<string>>()
    for (const [name, urls] of Object.entries(network)) {
      if (!Object.hasOwn(bundledConfig.networks, name) || !Array.isArray(urls)) continue
      if (!groups.has(name)) groups.set(name, new Set())
      const values: unknown[] = urls
      for (const value of values) {
        const url = typeof value === "string" ? instanceUrl(value) : undefined
        if (!url || url.username || url.password || url.hostname.endsWith(".loki")) continue
        const group = url.hostname.endsWith(".ygg") ? "ygg" : name
        if (!groups.has(group)) groups.set(group, new Set())
        groups.get(group)?.add(protocolHost(url))
      }
    }
    if (groups.size) {
      list[frontend] = Object.fromEntries(Array.from(groups, ([name, urls]) => [name, [...urls]]))
    }
  }
  for (const [alias, frontend] of [
    ["invidiousMusic", "invidious"],
    ["vividMusic", "vivid"],
    ["typetypeMusic", "typetype"],
    ["ytifyMusic", "ytify"],
    ["tuboSoundcloud", "tubo"],
    ["tuboYoutube", "tubo"],
  ]) {
    if (!list[alias] && list[frontend]) list[alias] = list[frontend]
  }
  return list
}

function normalizeBlacklist(raw: Record<string, unknown> | undefined): InstanceBlacklist | undefined {
  if (!raw) return
  const blacklist: InstanceBlacklist = Object.create(null)
  for (const provider of ["anubis", "cloudflare", "go-away"]) {
    const urls = raw[provider]
    if (!Array.isArray(urls)) continue
    const instances = new Set<string>()
    const values: unknown[] = urls
    for (const value of values) {
      const url = typeof value === "string" ? instanceUrl(value) : undefined
      if (url) instances.add(protocolHost(url))
    }
    blacklist[provider] = [...instances]
  }
  return blacklist
}

async function getInstanceDirectory(
  source: string,
  request: DirectoryRequest = {}
): Promise<InstanceDirectory | undefined> {
  if (source !== "github" && source !== "codeberg") return
  const base = instanceSources[source]
  const url = `${base}/data.json`
  let cache: Cache | undefined
  let previous: InstanceDirectory | undefined
  try {
    // Keep the directory outside storage.local so settings reads stay small.
    cache = await globalThis.caches?.open("public-instances-v1")
    previous = await readDirectory(cache, url)
  } catch {
    // CacheStorage can be unavailable in some browsing contexts.
  }
  if (request.signal?.aborted) return
  const age = previous ? Date.now() - previous.updatedAt : Infinity
  if (!request.refresh && age >= 0 && age < directoryMaxAge) return previous
  const [raw, blocked] = await Promise.all([
    fetchInstancesFile(url, request.signal),
    fetchInstancesFile(`${base}/blacklist.json`, request.signal),
  ])
  if (request.signal?.aborted) return
  const list = raw && normalizeInstanceList(raw)
  if (!list || !Object.keys(list).length) return request.refresh ? undefined : previous
  const directory = { list, blacklist: normalizeBlacklist(blocked) ?? previous?.blacklist, updatedAt: Date.now() }
  try {
    await cache?.put(url, Response.json(directory))
  } catch {
    // The fetched directory remains usable even if it could not be saved.
  }
  return directory
}

export type ProbeResult =
  | { kind: "ok"; time: number; protection?: InstanceChallenge }
  | { kind: "challenge"; provider: InstanceChallenge }
  | { kind: "http-error"; status: number }
  | { kind: "redirect" }
  | { kind: "unreachable" }

async function htmlChallenge(response: Response): Promise<InstanceChallenge | undefined> {
  if (!response.body || !response.headers.get("content-type")?.toLowerCase().startsWith("text/html")) return
  // The challenge payload is in the document head. Bound the amount of HTML we inspect.
  const prefix = new Uint8Array(8192)
  const reader = response.body.getReader()
  let offset = 0
  try {
    while (offset < prefix.length) {
      const { value, done } = await reader.read()
      if (done) break
      const chunk = value.subarray(0, prefix.length - offset)
      prefix.set(chunk, offset)
      offset += chunk.length
    }
  } finally {
    reader.releaseLock()
  }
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
      if (!result) {
        if (retried || deadline.aborted) return { kind: "unreachable" }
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
      const challenge = await htmlChallenge(response)
      if (challenge) return { kind: "challenge", provider: challenge }
      if (response.ok) {
        const time = Math.trunc(performance.now() - started)
        return protection ? { kind: "ok", time, protection } : { kind: "ok", time }
      }
      if (!retried && (response.status === 408 || response.status >= 500)) {
        void response.body?.cancel().catch(() => {})
        retried = true
        continue
      }
      return { kind: "http-error", status: response.status }
    }
  } catch {
    return { kind: "unreachable" }
  } finally {
    controller.abort()
  }
  return { kind: "unreachable" }
}

function getQuery(url: URL) {
  let query: string | null = ""
  if (url.searchParams.has("q")) query = url.searchParams.get("q")
  else if (url.searchParams.has("query")) query = url.searchParams.get("query")
  return query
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
        if ((await probe(candidate, deadline)).kind === "ok" && !deadline.aborted) {
          winner = candidate
          stop.abort()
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
  const directory = await getInstanceDirectory(source, { signal })
  if (!directory) return { error: "publicInstancesUnavailable" }
  const clearnet = directory.list[frontend]?.clearnet
  if (!clearnet?.length) return { error: "noPublicInstances" }
  const skip = new Set(excluded)
  const candidates = clearnet.filter(instance => !skip.has(instance) && (!current || !instancePath(current, instance)))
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
  getCachedInstanceDirectory,
  getConfig,
  getOptions: readSettings,
  getPingCache,
  ping,
  getQuery,
  prefsEncoded,
  style,
  autoPickInstance,
  pickPublicInstance,
}

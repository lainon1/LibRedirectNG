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

async function fetchInstancesFile(url: string, { refresh, signal }: DirectoryRequest) {
  try {
    const timeout = AbortSignal.timeout(10000)
    const response = await fetch(url, {
      cache: refresh ? "reload" : "default",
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
  if (list.invidious) list.invidiousMusic = list.invidious
  return list
}

function normalizeBlacklist(raw: Record<string, unknown> | undefined): InstanceBlacklist | undefined {
  if (!raw) return
  const blacklist: InstanceBlacklist = Object.create(null)
  for (const provider of ["anubis", "cloudflare"]) {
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
  if (previous && !request.refresh) return previous
  const [raw, blocked] = await Promise.all([
    fetchInstancesFile(url, request),
    fetchInstancesFile(`${base}/blacklist.json`, request),
  ])
  if (!raw || request.signal?.aborted) return
  const list = normalizeInstanceList(raw)
  if (!Object.keys(list).length) return
  const directory = { list, blacklist: normalizeBlacklist(blocked) ?? previous?.blacklist, updatedAt: Date.now() }
  try {
    await cache?.put(url, Response.json(directory))
  } catch {
    // The fetched directory remains usable even if it could not be saved.
  }
  return directory
}

type ProbeResult =
  | { kind: "ok"; time: number }
  | { kind: "challenge"; provider: InstanceChallenge }
  | { kind: "http-error"; status: number }
  | { kind: "unreachable" }

async function hasAnubisChallenge(response: Response) {
  if (!response.body || !response.headers.get("content-type")?.toLowerCase().startsWith("text/html")) return false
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
  return /<script id="anubis_challenge" type="application\/json">\s*\{/.test(
    new TextDecoder().decode(prefix.subarray(0, offset))
  )
}

async function pingOnce(href: string, inspectBody: boolean): Promise<ProbeResult> {
  const controller = new AbortController()
  const started = performance.now()
  try {
    const url = new URL(href)
    url.searchParams.set("_", String(Date.now()))
    const response = await fetch(url, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) })
    if (response.redirected && URL.parse(response.url)?.origin !== url.origin) return { kind: "unreachable" }
    if (response.headers.get("x-anubis-action")?.toLowerCase() === "challenge")
      return { kind: "challenge", provider: "anubis" }
    if (response.headers.get("cf-mitigated")?.toLowerCase() === "challenge")
      return { kind: "challenge", provider: "cloudflare" }
    if (inspectBody && (await hasAnubisChallenge(response))) return { kind: "challenge", provider: "anubis" }
    return response.ok
      ? { kind: "ok", time: performance.now() - started }
      : { kind: "http-error", status: response.status }
  } catch {
    return { kind: "unreachable" }
  } finally {
    controller.abort()
  }
}

async function ping(href: string): Promise<ProbeResult> {
  let average = 0
  for (let i = 0; i < 3; i++) {
    const result = await pingOnce(href, i === 0)
    if (result.kind !== "ok") return result
    if (i > 0) average += result.time
  }
  return { kind: "ok", time: Math.trunc(average / 2) }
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

function sampleInstances(instances: readonly string[], count: number, excludedIndex: number) {
  const size = instances.length - (excludedIndex >= 0 ? 1 : 0)
  const sample: string[] = []
  const moved = new Map<number, number>()
  // Track only the positions swapped by a partial Fisher-Yates shuffle.
  for (let i = 0; i < Math.min(count, size); i++) {
    const pick = i + Math.floor(Math.random() * (size - i))
    const index = moved.get(pick) ?? pick
    moved.set(pick, moved.get(i) ?? i)
    sample.push(instances[excludedIndex >= 0 && index >= excludedIndex ? index + 1 : index])
  }
  return sample
}

async function autoPickInstance(clearnet: readonly string[], url?: URL) {
  const excludedIndex = url ? (findInstance(url, clearnet)?.index ?? -1) : -1
  const candidates = new Set(sampleInstances(clearnet, 5, excludedIndex))
  const results = await Promise.all(
    Array.from(candidates, async instance => ({ instance, probe: await ping(instance) }))
  )
  let fastest: { instance: string; time: number } | undefined
  for (const { instance, probe } of results) {
    if (probe.kind === "ok" && (!fastest || probe.time < fastest.time)) fastest = { instance, time: probe.time }
  }
  return fastest?.instance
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
}

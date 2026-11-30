import rawConfig from "../../config.json"
import { readSettings } from "./settings.ts"
import type { Config, InstanceBlacklist, InstanceLists, PingCache, Settings } from "./types.ts"
import { isRecord } from "./types.ts"

const browser = globalThis.chrome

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
  const pathname = url.pathname.replace(/\/+$/, "")

  // workaround
  if (pathname == "/TekstoLibre" && url.host.endsWith("github.io"))
    return `${url.protocol}//${url.host}${pathname.slice(0, -1)}`

  if (url.username && url.password) return `${url.protocol}//${url.username}:${url.password}@${url.host}${pathname}`

  return `${url.protocol}//${url.host}${pathname}`
}

export const bundledConfig = rawConfig as Config
const config = Promise.resolve(bundledConfig)
function getConfig() {
  return config
}

async function getPingCache(): Promise<PingCache> {
  const { pingCache } = await browser.storage.local.get("pingCache")
  return (pingCache as PingCache | undefined) ?? {}
}

async function getInstancesFile<T>(
  options: Pick<Settings, "fetchInstances">,
  filename: "blacklist" | "data",
  signal?: AbortSignal
): Promise<T | "disabled" | undefined> {
  const sources: Record<string, string> = {
    github: "https://raw.githubusercontent.com/libredirect/instances/main",
    codeberg: "https://codeberg.org/LibRedirect/instances/raw/branch/main",
  }
  const base = sources[options.fetchInstances]
  if (!base) return "disabled"
  try {
    const timeout = AbortSignal.timeout(10000)
    const response = await fetch(`${base}/${filename}.json`, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (response.ok) {
      const data: unknown = await response.json()
      if (isRecord(data)) return data as T
    }
  } catch {
    return undefined
  }
}

function getBlacklist(options: Pick<Settings, "fetchInstances">, signal?: AbortSignal) {
  return getInstancesFile<InstanceBlacklist>(options, "blacklist", signal)
}

async function getList(options: Pick<Settings, "fetchInstances">, signal?: AbortSignal) {
  const raw = await getInstancesFile<Record<string, unknown>>(options, "data", signal)
  if (!raw || raw === "disabled") return raw
  const list: InstanceLists = Object.create(null)
  for (const [frontend, network] of Object.entries(raw)) {
    if (!isRecord(network)) continue
    const instances: Record<string, string[]> = Object.create(null)
    for (const [name, urls] of Object.entries(network)) {
      if (!Array.isArray(urls)) continue
      instances[name] = [...new Set(urls.filter(url => typeof url === "string" && instanceUrl(url)))]
    }
    list[frontend] = instances
  }
  if (list.invidious) list.invidiousMusic = list.invidious
  return list
}

async function pingOnce(href: string) {
  const controller = new AbortController()
  const started = performance.now()
  try {
    const url = new URL(href)
    url.searchParams.set("_", String(Date.now()))
    const response = await fetch(url, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) })
    return response.ok ? performance.now() - started : 5000 + response.status
  } catch {
    return 5000
  } finally {
    controller.abort()
  }
}

async function ping(href: string): Promise<number> {
  let average = 0
  for (let i = 0; i < 3; i++) {
    const time = await pingOnce(href)
    if (i === 0) continue
    if (time >= 5000) return time
    average += time
  }
  return Math.trunc(average / 2)
}

async function addressToLatLng(address?: string | null): Promise<{ coordinate?: string; boundingbox?: string }> {
  if (!address) return {}
  const literal = /^\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*,\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*$/.exec(address)
  if (literal) {
    const lat = Number(literal[1])
    const lon = Number(literal[2])
    if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
      const bounds = [
        Math.max(-180, lon - 0.01),
        Math.max(-90, lat - 0.01),
        Math.min(180, lon + 0.01),
        Math.min(90, lat + 0.01),
      ]
      return { coordinate: `${lat},${lon}`, boundingbox: bounds.join(",") }
    }
    return {}
  }
  const query = new URLSearchParams({ q: address, format: "json", limit: "1" })
  try {
    const response = await fetch(`https://nominatim.openstreetmap.org/search?${query}`, {
      signal: AbortSignal.timeout(5000),
    })
    if (response.ok) {
      const [result] = (await response.json()) as {
        lat: string
        lon: string
        boundingbox: [string, string, string, string]
      }[]
      if (result) {
        const [south, north, west, east] = result.boundingbox
        return { coordinate: `${result.lat},${result.lon}`, boundingbox: `${west},${north},${east},${south}` }
      }
    }
  } catch {
    return {}
  }
  return {}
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

function convertMapCentreGoogle(url: URL) {
  let [lon, lat, zoom]: (string | null)[] = [null, null, null]
  const reg = url.pathname.match(/@(-?\d[0-9.]*),(-?\d[0-9.]*),(\d{1,2})[.z]/)
  if (reg) {
    ;[, lon, lat, zoom] = reg
  } else if (url.searchParams.has("center")) {
    // Set map centre if present
    ;[lat, lon] = url.searchParams.get("center")?.split(",") ?? []
    zoom = url.searchParams.get("zoom") ?? "17"
  }
  return { zoom, lon, lat }
}

function convertMapCentre(url: URL) {
  let [lat, lon, zoom]: (string | null)[] = [null, null, null]
  const reg = url.pathname.match(/@(-?\d[0-9.]*),(-?\d[0-9.]*),(\d{1,2})[.z]/)
  if (reg) {
    ;[, lat, lon, zoom] = reg
  } else if (url.searchParams.has("center")) {
    // Set map centre if present
    ;[lat, lon] = url.searchParams.get("center")?.split(",") ?? []
    zoom = url.searchParams.get("zoom") ?? "17"
  }
  return { zoom, lon, lat }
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
  const times = await Promise.all(Array.from(candidates, async instance => ({ instance, time: await ping(instance) })))
  let fastest: (typeof times)[number] | undefined
  for (const result of times) {
    if (result.time < 5000 && (!fastest || result.time < fastest.time)) fastest = result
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
  getList,
  getBlacklist,
  getConfig,
  getOptions: readSettings,
  getPingCache,
  ping,
  addressToLatLng,
  getQuery,
  prefsEncoded,
  convertMapCentre,
  convertMapCentreGoogle,
  style,
  autoPickInstance,
}

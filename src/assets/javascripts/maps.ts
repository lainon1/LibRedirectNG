import { isRecord } from "./types.ts"

const coordinatePair = /^\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*,\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*$/

export function parseCoordinates(value?: string | null) {
  const pair = value && coordinatePair.exec(value)
  if (!pair) return
  const lat = Number(pair[1])
  const lon = Number(pair[2])
  if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) return { lat, lon }
}

export function coordinateBounds({ lat, lon }: { lat: number; lon: number }, radius = 0.01) {
  return [
    Math.max(-180, lon - radius),
    Math.max(-90, lat - radius),
    Math.min(180, lon + radius),
    Math.min(90, lat + radius),
  ].join(",")
}

export function mapCentre(url: URL) {
  const path = /@([^,/]+,[^,/]+),(\d{1,2})(?:\.\d+)?z(?=[,/]|$)/.exec(url.pathname)
  const point = parseCoordinates(path?.[1] ?? url.searchParams.get("center"))
  const zoom = path?.[2] ?? url.searchParams.get("zoom") ?? "17"
  if (point && /^\d{1,2}$/.test(zoom)) return { ...point, zoom }
}

export function googleMapPin(url: URL) {
  if (!url.pathname.includes("/place/")) return
  const data = url.searchParams.get("data") ?? url.pathname
  // Place data encodes the pin separately from the camera's @lat,lon position.
  const marker = /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)(?=!|\/|$)/.exec(data)
  if (marker) return parseCoordinates(`${marker[1]},${marker[2]}`)
}

export function appleMapUrl(url: URL, frontend: string, embedded: boolean) {
  const params = url.searchParams
  const path = url.pathname.replace(/\/$/, "")
  const map = new URL("https://maps.libredirect.invalid/")
  const output = map.searchParams
  if (path === "/directions" || (path === "" && (params.has("daddr") || params.has("saddr")))) {
    const source = params.get("source") ?? params.get("saddr")
    const destination = params.get("destination") ?? params.get("daddr")
    const mode = params.get("mode") ?? params.get("dirflg") ?? "driving"
    if (frontend !== "osm" || !destination || params.has("waypoint") || params.has("avoid") || params.has("start"))
      return
    const travelmode =
      mode === "d" || mode === "driving"
        ? "driving"
        : mode === "w" || mode === "walking"
          ? "walking"
          : mode === "cycling"
            ? "bicycling"
            : undefined
    if (!travelmode) return
    map.pathname = "/dir/"
    if (source) output.set("origin", source)
    output.set("destination", destination)
    output.set("travelmode", travelmode)
    return map
  }

  if (path !== "" && path !== "/frame" && path !== "/place" && path !== "/search") return
  const embedFrame = path === "/frame" && embedded && frontend === "osm"
  const query = params.get("query") ?? params.get("address") ?? params.get("q")
  const pin = parseCoordinates(params.get("coordinate")) ?? parseCoordinates(params.get("ll"))
  const queryPoint = parseCoordinates(query)
  const centre = pin ?? parseCoordinates(params.get("center")) ?? parseCoordinates(params.get("sll")) ?? queryPoint
  if (centre) {
    output.set("center", `${centre.lat},${centre.lon}`)
    const zoom = params.get("z")
    if (zoom && /^\d{1,2}$/.test(zoom)) output.set("zoom", zoom)
  }
  if (embedFrame) {
    map.pathname = "/embed"
    const marker = pin ?? queryPoint
    if (marker) output.set("ll", `${marker.lat},${marker.lon}`)
  }
  if (query && !queryPoint && (path === "/search" || !pin) && !(embedFrame && centre)) output.set("q", query)
  if (output.size || (path === "" && !params.size)) return map
}

export function mapPosition(url: URL) {
  const pin = googleMapPin(url)
  if (pin) return { ...pin, zoom: mapCentre(url)?.zoom ?? "17" }
  const centre = mapCentre(url)
  if (centre) return centre
  const query = url.searchParams
  const point = parseCoordinates(query.get("ll") ?? query.get("viewpoint") ?? query.get("q") ?? query.get("query"))
  if (point) return { ...point, zoom: "17" }
}

export function decodeMapText(value: string) {
  try {
    return decodeURIComponent(value.replaceAll("+", " "))
  } catch {
    return undefined
  }
}

export async function addressToLatLng(address?: string | null): Promise<{ coordinate?: string; boundingbox?: string }> {
  if (!address) return {}
  const point = parseCoordinates(address)
  if (point) {
    const { lat, lon } = point
    return { coordinate: `${lat},${lon}`, boundingbox: coordinateBounds(point) }
  }
  if (coordinatePair.test(address)) return {}
  const query = new URLSearchParams({ q: address, format: "json", limit: "1" })
  try {
    const response = await fetch(`https://nominatim.openstreetmap.org/search?${query}`, {
      signal: AbortSignal.timeout(5000),
    })
    if (response.ok) {
      const results: unknown = await response.json()
      const result: unknown = Array.isArray(results) ? results[0] : undefined
      if (!isRecord(result) || typeof result.lat !== "string" || typeof result.lon !== "string") return {}
      const coordinate = `${result.lat},${result.lon}`
      if (!parseCoordinates(coordinate)) return {}
      const bounds: unknown[] = Array.isArray(result.boundingbox) ? result.boundingbox : []
      const [south, north, west, east] = bounds
      if (
        typeof south === "string" &&
        typeof north === "string" &&
        typeof west === "string" &&
        typeof east === "string" &&
        parseCoordinates(`${south},${west}`) &&
        parseCoordinates(`${north},${east}`)
      ) {
        return { coordinate, boundingbox: `${west},${south},${east},${north}` }
      }
      return { coordinate }
    }
  } catch {
    return {}
  }
  return {}
}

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

function mapCamera(url: URL) {
  const segment = /\/@([^/]+)/.exec(url.pathname)?.[1]
  return segment && decodeMapText(segment)
}

function googleMapData(url: URL) {
  const queryData = url.searchParams.get("data")
  if (queryData !== null) return queryData
  const pathData = /\/data=([^/]+)/.exec(url.pathname)?.[1]
  return pathData && decodeMapText(pathData)
}

export function hasUnsupportedGoogleMapView(url: URL) {
  const camera = mapCamera(url)
  // Street View and aerial links describe a camera instead of a map zoom level.
  if (camera && /^[^,]+,[^,]+,\d+(?:\.\d+)?[am](?:,|$)/.test(camera)) return true

  // A link can also select satellite imagery in its saved map data.
  return /!3m1!1e3(?:!|$)/.test(googleMapData(url) ?? "")
}

export function mapCentre(url: URL) {
  const camera = mapCamera(url)
  const view = camera && /^([^,]+,[^,]+),(\d{1,2})(?:\.\d+)?z(?=,|$)/.exec(camera)
  if (view) {
    const point = parseCoordinates(view[1])
    if (point) return { ...point, zoom: view[2] }
  }
  const point = parseCoordinates(url.searchParams.get("center"))
  const zoom = url.searchParams.get("zoom") ?? "17"
  if (point && /^\d{1,2}$/.test(zoom)) return { ...point, zoom }
}

export function isMapEmbed(url: URL) {
  return /^\/(?:maps\/)?embed(?:\/|$)/.test(url.pathname)
}

export function googleMapPin(url: URL) {
  if (!url.pathname.includes("/place/")) return
  const data = googleMapData(url)
  // Place data encodes the pin separately from the camera's @lat,lon position.
  const marker = data && /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)(?=!|\/|$)/.exec(data)
  if (marker) return parseCoordinates(`${marker[1]},${marker[2]}`)
}

const unsupportedAppleDirections = [
  "source-place-id",
  "destination-place-id",
  "waypoint",
  "waypoint-place-id",
  "avoid",
  "transit-preferences",
  "start",
]
const unsupportedAppleView = ["place-id", "span", "distance", "spn", "sspn"]

export function appleMapUrl(url: URL, frontend: string, embedded: boolean) {
  const params = url.searchParams
  const path = url.pathname.replace(/\/$/, "")
  const mapType = params.get("map") ?? "explore"
  const legacyType = params.get("t") ?? "m"
  if (mapType !== "explore" || legacyType !== "m") return
  const map = new URL("https://maps.libredirect.invalid/")
  const output = map.searchParams
  if (path === "/directions" || (path === "" && (params.has("daddr") || params.has("saddr")))) {
    const source = params.get("source") ?? params.get("saddr")
    const destination = params.get("destination") ?? params.get("daddr")
    const mode = params.get("mode") ?? params.get("dirflg") ?? "driving"
    if (frontend !== "osm" || !destination || unsupportedAppleDirections.some(key => params.has(key))) return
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
  if (
    (params.get("mode") ?? "none") !== "none" ||
    Number(params.get("heading")) !== 0 ||
    Number(params.get("pitch")) !== 0 ||
    unsupportedAppleView.some(key => params.has(key))
  )
    return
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
  } else if (path === "/place" && frontend === "osm" && pin) {
    output.set("marker", `${pin.lat},${pin.lon}`)
  }
  if (query && !queryPoint && (path === "/search" || !pin) && !(embedFrame && centre)) output.set("q", query)
  if (output.size || (path === "" && !params.size)) return map
}

export function mapSearchQuery(url: URL) {
  const query = url.searchParams.get("q") ?? url.searchParams.get("query")
  if (query !== null) return query

  const term = /^\/(?:maps\/)?search\/([^/]+)/.exec(url.pathname)?.[1]
  if (term && !term.startsWith("@") && !term.startsWith("data=")) return decodeMapText(term)
}

export function mapPosition(url: URL, query: string | undefined) {
  const pin = googleMapPin(url)
  if (pin) return { ...pin, zoom: mapCentre(url)?.zoom ?? "17" }
  const centre = mapCentre(url)
  if (centre) return centre
  const point = parseCoordinates(url.searchParams.get("ll") ?? url.searchParams.get("viewpoint") ?? query)
  if (point) return { ...point, zoom: "17" }
}

export function decodeMapText(value: string) {
  try {
    return decodeURIComponent(value.replaceAll("+", " "))
  } catch {
    return undefined
  }
}

const unsupportedDirectionsOptions = [
  "avoid",
  "dir_action",
  "origin_place_id",
  "destination_place_id",
  "waypoints",
  "waypoint_place_ids",
]

const savedTravelModes = ["driving", "bicycling", "walking"] as const
type TravelMode = (typeof savedTravelModes)[number]

function savedRouteMode(data: string, points: readonly ReturnType<typeof parseCoordinates>[]) {
  // Shared Google Maps URLs encode nested messages as a count of the following fields.
  const [prefix, ...fields] = data.split("!")
  if (prefix !== "" || !fields.length) return null
  let index = fields[0] === "3m1" && fields[1] === "4b1" ? 2 : 0
  if (fields[index]?.startsWith("4m")) {
    const remaining = fields.length - index
    if (fields[index] !== `4m${remaining - 1}` || fields[index + 1] !== `4m${remaining - 2}`) return null
    index += 2
  }
  let travelMode: TravelMode | undefined
  let endpoint = 0
  while (index < fields.length) {
    const field = fields[index++]
    const mode = /^3e([0-2])$/.exec(field)
    if (mode) {
      if (travelMode) return null
      travelMode = savedTravelModes[Number(mode[1])]
      continue
    }
    // A simple endpoint has no extra fields, or specifies its literal coordinates.
    if (endpoint >= points.length || (field !== "1m0" && field !== "1m3" && field !== "1m5")) return null
    const expected = points[endpoint++]
    if (field === "1m0") continue
    if (field === "1m5" && (fields[index++] !== "1m1" || !fields[index++]?.startsWith("1s"))) return null
    const [pair, lon, lat] = fields.slice(index, index + 3)
    if (pair !== "2m2" || !lon?.startsWith("1d") || !lat?.startsWith("2d") || !expected) return null
    const saved = parseCoordinates(`${lat.slice(2)},${lon.slice(2)}`)
    if (saved?.lat !== expected.lat || saved.lon !== expected.lon) return null
    index += 3
  }
  return travelMode
}

export function mapDirections(url: URL) {
  const path = /^\/(?:maps\/)?dir(?:\/(.*))?$/.exec(url.pathname)
  if (!path) return undefined
  const params = url.searchParams
  if (unsupportedDirectionsOptions.some(key => params.has(key))) return null

  const stops = path[1]?.split("/") ?? []
  const metadata = stops.findIndex(part => part.startsWith("@") || part.startsWith("data="))
  let data = params.get("data")
  if (metadata !== -1) {
    let pathData: string | undefined
    for (const part of stops.splice(metadata)) {
      if (!part || part.startsWith("@")) continue
      if (!part.startsWith("data=") || pathData !== undefined) return null
      pathData = decodeMapText(part.slice("data=".length))
      if (pathData === undefined || (data !== null && data !== pathData)) return null
      data = pathData
    }
  }
  while (stops.at(-1) === "") stops.pop()
  if (stops.length > 2) return null
  const [start, end] = stops
  const originText = start ? decodeMapText(start) : params.get("origin")
  const destinationText = end ? decodeMapText(end) : params.get("destination")
  if (originText === undefined || destinationText === undefined) return null
  const origin = parseCoordinates(originText)
  const destination = parseCoordinates(destinationText)
  if ((originText && !origin) || (destinationText && !destination) || (!origin && !destination)) return null
  const mode = params.get("travelmode")
  const requestedMode = savedTravelModes.find(supported => supported === mode)
  if (mode !== null && !requestedMode) return null
  const storedMode = data === null ? undefined : savedRouteMode(data, [origin, destination])
  if (storedMode === null || (storedMode && requestedMode && storedMode !== requestedMode)) return null
  return { origin, destination, travelMode: requestedMode ?? storedMode }
}

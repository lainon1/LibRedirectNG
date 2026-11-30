const coordinatePair = /^\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*,\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*$/

export function parseCoordinates(value?: string | null) {
  const pair = value && coordinatePair.exec(value)
  if (!pair) return
  const lat = Number(pair[1])
  const lon = Number(pair[2])
  if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) return { lat, lon }
}

export function mapCentre(url: URL) {
  const path = /@([^,/]+,[^,/]+),(\d{1,2})(?:\.\d+)?z(?=[,/]|$)/.exec(url.pathname)
  const point = parseCoordinates(path?.[1] ?? url.searchParams.get("center"))
  const zoom = path?.[2] ?? url.searchParams.get("zoom") ?? "17"
  if (point && /^\d{1,2}$/.test(zoom)) return { ...point, zoom }
}

export async function addressToLatLng(address?: string | null): Promise<{ coordinate?: string; boundingbox?: string }> {
  if (!address) return {}
  const point = parseCoordinates(address)
  if (point) {
    const { lat, lon } = point
    const bounds = [
      Math.max(-180, lon - 0.01),
      Math.max(-90, lat - 0.01),
      Math.min(180, lon + 0.01),
      Math.min(90, lat + 0.01),
    ]
    return { coordinate: `${lat},${lon}`, boundingbox: bounds.join(",") }
  }
  if (coordinatePair.test(address)) return {}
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

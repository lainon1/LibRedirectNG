import { getDefaults, initDefaults, processUpdate } from "./preferences.ts"
import { customDesktopDestination, desktopVideoSource } from "./desktop-apps.ts"
import {
  addressToLatLng,
  appleMapUrl,
  coordinateBounds,
  decodeMapText,
  googleMapPin,
  mapCentre,
  mapPosition,
  parseCoordinates,
} from "./maps.ts"
import {
  canRedirect,
  findServiceFrontend,
  instanceSwitchPlan,
  originalUrl,
  planRedirect,
  previousInstanceRequest,
  regexArray,
  soundCloudWidgetTarget,
  tabActions,
} from "./service-selection.ts"
import {
  domainMatches,
  exceptionUrl,
  isTwitterWidgetHost,
  noInstanceOrigin,
  redditImageHost,
  staticDestination,
  twitterEmbedInstance,
  twitterTrackingParams,
} from "./targets.ts"
import { instancePath } from "./utils.ts"
import utils from "./utils.ts"
import { configuredInstances, priorityInstance, serviceSettings } from "./types.ts"
import type { Config, InstanceSwitchRequest, RequestType, Settings } from "./types.ts"

function searchQuery(url: URL): string {
  const params = url.searchParams
  for (const key of params.keys()) {
    if (key === "q") continue
    const retained = new URLSearchParams()
    for (const value of params.getAll("q")) retained.append("q", value)
    const query = retained.toString()
    return query ? `?${query}` : ""
  }
  return url.search
}

function twitterQuery(url: URL) {
  const params = new URLSearchParams(url.search)
  for (const key of twitterTrackingParams) params.delete(key)
  const query = params.toString()
  return query ? `?${query}` : ""
}

function shortOrLiveVideoId(url: URL) {
  if (url.hostname === "youtu.be" || url.hostname === "www.youtu.be") {
    return /^\/([\w-]+)\/?$/.exec(url.pathname)?.[1]
  }
  if (domainMatches(url.hostname, "youtube.com")) {
    return /^\/live\/([\w-]+)\/?$/.exec(url.pathname)?.[1]
  }
}

async function rewrite(
  url: URL,
  originUrl: URL | null,
  frontend: string,
  randomInstance: string | undefined,
  type: RequestType,
  config: Config
): Promise<string | null | undefined> {
  switch (frontend) {
    case "hyperpipe":
      return `${randomInstance}${url.pathname}${searchQuery(url)}`.replace(/\/search\?q=.*/, query =>
        query.replace("?q=", "/")
      )
    case "searxng":
      return `${randomInstance}/${searchQuery(url)}`
    case "degoog":
    case "websurfx":
    case "whoogle":
      return `${randomInstance}/search${searchQuery(url)}`
    case "4get": {
      const s = url.searchParams.get("q")
      if (s !== null) return `${randomInstance}/web?s=${encodeURIComponent(s)}`
      return randomInstance
    }
    case "librey":
      return `${randomInstance}/search.php${searchQuery(url)}`
    case "yattee":
      url.searchParams.delete("si")
      return url.href.replace(/^https?:\/{2}/, "yattee://")
    case "freetube":
      url.searchParams.delete("si")
      return "freetube://" + url.href
    case "opentubex":
      url.searchParams.delete("si")
      return "opentubex://" + url.href
    case "freetubePwa":
      url.searchParams.delete("si")
      return "freetube://" + url.href
    case "poketube": {
      url.searchParams.delete("si")
      const channel = /^\/channel\/([^/]+)(?:\/|$)/.exec(url.pathname)
      if (channel) {
        const query = new URLSearchParams(url.search)
        query.set("id", channel[1])
        return `${randomInstance}/channel?${query}`
      }
      if (/\/@[a-z]+\//.exec(url.pathname)) return randomInstance
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "gelbooru-go": {
      const postId = url.searchParams.get("id")
      if (
        url.pathname === "/index.php" &&
        url.searchParams.get("page") === "post" &&
        url.searchParams.get("s") === "view" &&
        postId
      ) {
        return `${randomInstance}/post/${postId}`
      }
      if (/^(img\d+\.)?gelbooru\.com$/.test(url.hostname) && /^\/(images|samples|thumbnails)\//.test(url.pathname)) {
        // gelbooru-go only proxies https URLs
        url.protocol = "https:"
        return `${randomInstance}/proxy?url=${encodeURIComponent(url.href)}`
      }
      if (
        url.pathname === "/index.php" &&
        url.searchParams.get("page") === "post" &&
        url.searchParams.get("s") === "list"
      ) {
        const tags = url.searchParams.get("tags")?.trim()
        const pid = parseInt(url.searchParams.get("pid") ?? "", 10)
        const params = []
        if (tags && tags !== "all") params.push(`tags=${encodeURIComponent(tags)}`)
        // The instance maps the post offset onto its own page size
        if (pid > 0) params.push(`pid=${pid}`)
        const queryString = params.length > 0 ? `?${params.join("&")}` : ""
        return `${randomInstance}/${queryString}`
      }
      if (url.pathname === "/index.php" && url.searchParams.get("page") === "wiki") {
        const search = url.searchParams.get("search")?.trim()
        if (url.searchParams.get("s") === "list" && search)
          return `${randomInstance}/wiki/${encodeURIComponent(search.replace(/\s+/g, "_"))}`
        const id = parseInt(url.searchParams.get("id") ?? "", 10)
        if (url.searchParams.get("s") === "view" && id > 0) return `${randomInstance}/wiki?id=${id}`
      }
      return randomInstance
    }
    case "booruview": {
      // Mirror of Gelbooru's CDN with optimized files
      const media = /^\/(images|samples)\/([0-9a-f]{2})\/([0-9a-f]{2})\/((?:sample_)?[0-9a-f]+)\.(\w+)$/.exec(
        url.pathname
      )
      if (media) {
        const [, kind, dir1, dir2, name, extension] = media
        const ext = kind === "samples" || /^(jpe?g|png|bmp)$/.test(extension) ? "webp" : extension
        return `https://media.booruview.com/${dir1}/${dir2}/${name}.${ext}`
      }
      // Thumbnails aren't mirrored
      if (/^\/(images|samples|thumbnails)\//.test(url.pathname)) return
      if (
        url.pathname === "/index.php" &&
        url.searchParams.get("page") === "post" &&
        url.searchParams.get("s") === "list"
      ) {
        const tags = (url.searchParams.get("tags") ?? "").split(/\s+/).filter(tag => tag && tag !== "all")
        // BooruView shows 100 posts per page, 1-indexed, up to page 200
        const pid = parseInt(url.searchParams.get("pid") ?? "", 10)
        const page = pid > 0 ? Math.min(Math.floor(pid / 100) + 1, 200) : 1
        return `${randomInstance}/search/${page}/${tags.map(encodeURIComponent).join(",")}`
      }
      if (
        url.pathname === "/index.php" &&
        url.searchParams.get("page") === "post" &&
        url.searchParams.get("s") === "view"
      ) {
        return randomInstance
      }
      return randomInstance
    }
    case "small":
    case "libMedium":
    case "freedium":
    case "scribe": {
      const regex = url.hostname.match(/^(link|cdn-images-\d+|.*)\.medium\.com/)
      if (regex && regex.length > 1) {
        const subdomain = regex[1]
        if (subdomain != "link" || !subdomain.startsWith("cdn-images")) {
          return `${randomInstance}/@${subdomain}${url.pathname}${url.search}`
        }
      }
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "translite":
    case "simplyTranslate":
      return `${randomInstance}/${url.search}`
    case "send":
    case "patchy":
    case "mozhi":
    case "rens":
      return randomInstance
    case "soprano":
    case "mezzo":
      if (url.hostname === "media.tenor.com" || url.hostname === "media1.tenor.com") {
        return frontend === "soprano"
          ? `${randomInstance}/proxy?url=${encodeURIComponent(url.href)}`
          : `${randomInstance}/media/${url.hostname}${url.pathname}`
      }
      return `${randomInstance}${url.pathname}${url.search}`
    case "libreTranslate": {
      const query = new URLSearchParams()
      for (const [key, value] of url.searchParams) {
        const name = key === "sl" ? "source" : key === "tl" ? "target" : key === "text" ? "q" : key
        query.append(name, value)
      }
      return query.size ? `${randomInstance}/?${query.toString()}` : `${randomInstance}/`
    }
    case "cartes":
    case "wikimapia": {
      if (url.pathname.includes("/dir") || url.pathname.includes("/embed")) return
      const query = utils.getQuery(url)
      if (query && !parseCoordinates(query)) return
      const point = mapPosition(url)
      if (!point) return
      const { lat, lon, zoom } = point
      return frontend === "cartes"
        ? `${randomInstance}/#${zoom}/${lat}/${lon}`
        : `${randomInstance}/#lat=${lat}&lon=${lon}&z=${zoom}&m=w`
    }
    case "osm": {
      if (originUrl && originUrl.host === "earth.google.com") return randomInstance

      const prefs: Record<string, string> = { layers: "mapnik" }

      const centre = mapCentre(url)
      const fragment = centre ? `#map=${centre.zoom}/${centre.lat}/${centre.lon}` : ""

      if (url.pathname.includes("/embed")) {
        const query = utils.getQuery(url)
        const location = query ? await addressToLatLng(query) : undefined
        const embed = new URLSearchParams({ layer: "mapnik" })
        const bbox =
          location?.boundingbox ?? (centre && coordinateBounds(centre, 180 / 2 ** Math.min(Number(centre.zoom), 22)))
        if (bbox) embed.set("bbox", bbox)
        const pin = parseCoordinates(url.searchParams.get("ll"))
        const marker = location?.coordinate ?? (pin && `${pin.lat},${pin.lon}`)
        if (marker) embed.set("marker", marker)
        return `${randomInstance}/export/embed.html?${embed}`
      }

      if (url.pathname.includes("/dir")) {
        if (url.searchParams.has("travelmode")) {
          const travelModes: Record<string, string> = {
            driving: "fossgis_osrm_car",
            walking: "fossgis_osrm_foot",
            bicycling: "fossgis_osrm_bike",
            transit: "fossgis_osrm_car", // not implemented on OSM, default to car.
          }
          const mode = url.searchParams.get("travelmode") ?? ""
          if (Object.hasOwn(travelModes, mode)) prefs.engine = travelModes[mode]
        }
        const regex1 = /\/dir\/([^@/]+)\/([^@/]+)\/@-?\d[0-9.]*,-?\d[0-9.]*,\d{1,2}[.z]/.exec(url.pathname)
        const regex2 = /\/dir\/([^@/]+)\//.exec(url.pathname)
        const originQuery = regex1 || regex2 ? decodeMapText((regex1 ?? regex2)![1]) : url.searchParams.get("origin")
        const destinationQuery = regex1 ? decodeMapText(regex1[2]) : regex2 ? null : url.searchParams.get("destination")
        if (originQuery === undefined || destinationQuery === undefined || (!originQuery && !destinationQuery)) return
        const origin = (await addressToLatLng(originQuery)).coordinate
        if (originQuery && !origin) return
        const destination =
          originQuery === destinationQuery ? origin : (await addressToLatLng(destinationQuery)).coordinate
        if (destinationQuery && !destination) return
        prefs.route = `${origin ?? ""};${destination ?? ""}`
        return `${randomInstance}/directions?${utils.prefsEncoded(prefs)}${fragment}`
      }

      const pin = googleMapPin(url)
      if (pin) {
        const params = new URLSearchParams({ mlat: String(pin.lat), mlon: String(pin.lon) })
        return `${randomInstance}/?${params}#map=${centre?.zoom ?? "17"}/${pin.lat}/${pin.lon}`
      }
      const place = /\/place\/([^/]+)(?:\/|$)/.exec(url.pathname)
      if (place) {
        // https://www.google.com/maps/place/H%C3%B4tel+de+Londres+Eiffel/@40.9845265,28.7081268,14z
        const query = decodeMapText(place[1])
        return query ? `${randomInstance}/search?${new URLSearchParams({ query })}${fragment}` : undefined
      }

      const location = url.searchParams.get("ll") ?? url.searchParams.get("viewpoint")
      if (location !== null) {
        const point = parseCoordinates(location)
        return point ? `${randomInstance}/search?query=${point.lat}%2C${point.lon}` : undefined
      }

      const query = utils.getQuery(url)
      if (query) return `${randomInstance}/search?${new URLSearchParams({ query, ...prefs })}${fragment}`
      return `${randomInstance}/?${utils.prefsEncoded(prefs)}${fragment}`
    }
    case "geo": {
      if (originUrl && originUrl.host === "earth.google.com") return null

      if (url.hostname === "consent.google.com") {
        const innerUrl = URL.parse(url.searchParams.get("continue") ?? "")
        if (
          !innerUrl ||
          innerUrl.hostname === "consent.google.com" ||
          innerUrl.hostname === "maps.libredirect.invalid" ||
          !regexArray("maps", innerUrl, config)
        )
          return null
        const point =
          parseCoordinates(innerUrl.searchParams.get("q")?.split("(", 1)[0]) ??
          parseCoordinates(innerUrl.searchParams.get("ll"))
        return point ? `geo:${point.lat},${point.lon}?z=15` : null
      }

      const centre = mapCentre(url)
      const fallback = centre ? `geo:${centre.lat},${centre.lon}?z=${centre.zoom}` : null

      if (url.pathname.includes("/embed")) {
        const query = utils.getQuery(url)
        const { coordinate } = await addressToLatLng(query)
        if (coordinate) {
          const [lat, lon] = coordinate.split(",")
          return `geo:${lat},${lon}?z=15`
        }
        return fallback
      }

      if (url.pathname.includes("/dir")) {
        const regex1 = /\/dir\/([^@/]+)\/([^@/]+)\/@-?\d[0-9.]*,-?\d[0-9.]*,\d{1,2}[.z]/.exec(url.pathname)
        const regex2 = /\/dir\/([^@/]+)\//.exec(url.pathname)
        if (regex1) {
          const origin = (await addressToLatLng(decodeMapText(regex1[1]))).coordinate ?? ""
          if (origin) {
            const [lat, lon] = origin.split(",")
            return `geo:${lat},${lon}?z=15`
          }
        } else if (regex2) {
          const origin = (await addressToLatLng(decodeMapText(regex2[1]))).coordinate ?? ""
          if (origin) {
            const [lat, lon] = origin.split(",")
            return `geo:${lat},${lon}?z=15`
          }
        } else {
          const origin = (await addressToLatLng(url.searchParams.get("origin"))).coordinate ?? ""
          if (origin) {
            const [lat, lon] = origin.split(",")
            return `geo:${lat},${lon}?z=15`
          }
        }
        return fallback
      }

      const pin = googleMapPin(url)
      if (pin) return `geo:${pin.lat},${pin.lon}?z=${centre?.zoom ?? "17"}`
      const place = /\/place\/([^/]+)(?:\/|$)/.exec(url.pathname)
      if (place) {
        const query = place[1]
        const { coordinate } = await addressToLatLng(decodeMapText(query))
        if (coordinate) {
          const [lat, lon] = coordinate.split(",")
          return `geo:${lat},${lon}?z=15`
        }
        return fallback
      }

      const point = parseCoordinates(
        url.searchParams.get("ll") ?? url.searchParams.get("viewpoint") ?? url.searchParams.get("q")?.split("(", 1)[0]
      )
      return point ? `geo:${point.lat},${point.lon}?z=15` : fallback
    }
    case "phantom":
    case "breezeWiki": {
      let wiki,
        urlpath = ""
      if (url.hostname.match(/^[a-zA-Z0-9-]+\.(?:fandom|wikia)\.com/)) {
        wiki = url.hostname.match(/^[a-zA-Z0-9-]+(?=\.(?:fandom|wikia)\.com)/)?.[0]
        if (wiki == "www" || !wiki) wiki = ""
        else wiki = `/${wiki}`
        urlpath = url.pathname
      } else {
        wiki = url.pathname.match(/(?<=wiki\/w:c:)[a-zA-Z0-9-]+(?=:)/)?.[0]
        if (!wiki) wiki = ""
        else {
          wiki = "/" + wiki + "/wiki/"
          urlpath = url.pathname.match(/(?<=wiki\/w:c:[a-zA-Z0-9-]+:).+/)?.[0] ?? ""
        }
      }
      if (url.href.search(/Special:Search\?query/) > -1) {
        return `${randomInstance}${wiki}${urlpath}${url.search}`
          .replace(/Special:Search\?query/, "search?q")
          .replace(/\/wiki/, "")
      }
      return `${randomInstance}${wiki}${urlpath}${url.search}`
    }
    case "rimgo":
      if (url.href.search(/^https?:\/{2}(?:[im]\.)?stack\./) > -1)
        return `${randomInstance}/stack${url.pathname}${url.search}`
      return `${randomInstance}${url.pathname}${url.search}`
    case "downdoot":
    case "redlib":
    case "libreddit": {
      const subdomain = url.hostname.match(/^(?:((?:external-)?preview|i)\.)?redd\.it/)
      if (!subdomain) return `${randomInstance}${url.pathname}${url.search}`
      switch (subdomain[1]) {
        case "preview":
          return `${randomInstance}/preview/pre${url.pathname}${url.search}`
        case "external-preview":
          return `${randomInstance}/preview/external-pre${url.pathname}${url.search}`
        case "i":
          return `${randomInstance}/img${url.pathname}`
      }
      return `${randomInstance}/comments${url.pathname}`
    }
    case "kddit":
      if (redditImageHost.test(url.hostname)) return `${randomInstance}/proxy/${url.href}`
      if (url.hostname === "redd.it") return `${randomInstance}/comments${url.pathname}${url.search}`
      return `${randomInstance}${url.pathname}${url.search}`
    case "teddit":
      if (/^(?:(?:external-)?preview|i)\.redd\.it/.test(url.hostname)) {
        if (url.search == "") return `${randomInstance}${url.pathname}?teddit_proxy=${url.hostname}`
        else return `${randomInstance}${url.pathname}${url.search}&teddit_proxy=${url.hostname}`
      }
      return `${randomInstance}${url.pathname}${url.search}`
    case "eddrit":
      if (/^(?:(?:external-)?preview|i)\.redd\.it/.test(url.hostname)) return randomInstance
      return `${randomInstance}${url.pathname}${url.search}`
    case "neuters": {
      const p = url.pathname
      if (p.startsWith("/article/") || p.startsWith("/pf/") || p.startsWith("/arc/") || p.startsWith("/resizer/")) {
        return randomInstance
      }
      return `${randomInstance}${p}`
    }
    case "dumb":
      if (url.pathname.endsWith("-lyrics")) return `${randomInstance}${url.pathname}`
      return `${randomInstance}${url.pathname}${url.search}`
    case "intellectual":
      return `${randomInstance}${url.pathname}${url.search}`
    case "ruralDictionary":
      if (!url.pathname.includes("/define.php") && !url.pathname.includes("/random.php") && url.pathname != "/")
        return randomInstance
      return `${randomInstance}${url.pathname}${url.search}`
    case "sdict": {
      const path = url.pathname === "/" ? "/" : url.pathname.replace(/\/$/, "")
      if (path.startsWith("/examples/")) {
        return `${randomInstance}/translate/${path.slice("/examples/".length)}${url.search}#examples`
      }
      return `${randomInstance}${path}${url.search}${url.hash}`
    }
    case "anonymousOverflow": {
      if (url.hostname == "stackoverflow.com") {
        const threadID = /^\/a\/(\d+)\/?/.exec(url.pathname)
        if (threadID) return `${randomInstance}/questions/${threadID[1]}${url.search}`
        return `${randomInstance}${url.pathname}${url.search}`
      }
      if (url.pathname == "/" || url.pathname == "") {
        // https://stackexchange.com or https://superuser.com
        return `${randomInstance}${url.pathname}${url.search}`
      }
      const regex = url.href.match(/https?:\/{2}(?:([a-zA-Z0-9-]+)\.(meta\.)?)?stackexchange\.com\//)
      if (regex && regex.length > 1) {
        if (regex[2]) {
          return `${randomInstance}/exchange/${url.hostname}${url.pathname}${url.search}`
        }
        const subdomain = regex[1]
        return `${randomInstance}/exchange/${subdomain}${url.pathname}${url.search}`
      }
      const notExchangeRegex = url.hostname.match(
        /(?:[a-zA-Z]+\.)?(?:askubuntu\.com|mathoverflow\.net|serverfault\.com|stackapps\.com|superuser\.com|stackoverflow\.com)/
      )
      if (notExchangeRegex) {
        return `${randomInstance}/exchange/${notExchangeRegex[0]}${url.pathname}${url.search}`
      }
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "biblioReads":
      return `${randomInstance}${url.pathname}${url.search}`
    case "wikiviewer":
      return `${randomInstance}${url.pathname}${url.search}${url.hash}`
    case "wikimore": {
      if (url.pathname.includes("wiki")) {
        return `${randomInstance}/${url.host}${url.pathname}${url.search}${url.hash}`
      }
      return `${randomInstance}${url.pathname}${url.search}${url.hash}`
    }
    case "wikiless": {
      const hostSplit = url.host.split(".")
      // wikiless doesn't have mobile view support yet
      if (hostSplit[0] != "wikipedia" && hostSplit[0] != "www") {
        if (hostSplit[0] == "m") url.searchParams.append("mobileaction", "toggle_view_mobile")
        else url.searchParams.append("lang", hostSplit[0])
        if (hostSplit[1] == "m") url.searchParams.append("mobileaction", "toggle_view_mobile")
      }
      return `${randomInstance}${url.pathname}${url.search}${url.hash}`
    }
    case "offtiktok":
    case "proxiTok":
      if (url.pathname.startsWith("/email")) return randomInstance
      return `${randomInstance}${url.pathname}${url.search}`
    case "waybackClassic": {
      const regex = /^\/\web\/(?:[0-9]+)?\*\/(.*)/.exec(url.pathname)
      if (regex) {
        const link = regex[1]
        return `${randomInstance}/cgi-bin/history.cgi?utf8=✓&q=${encodeURIComponent(link)}`
      }
      const regex2 = /(^\/\web\/([0-9]+)\/.*)/.exec(url.pathname)
      if (regex2) {
        let link = regex2[1]
        link = link.replace(regex2[2], regex2[2] + "if_")
        return `https://web.archive.org${link}`
      }
      return
    }
    case "gothub":
      if (url.hostname == "gist.github.com") return `${randomInstance}/gist${url.pathname}${url.search}`
      if (url.hostname == "raw.githubusercontent.com") return `${randomInstance}/raw${url.pathname}${url.search}`
      return `${randomInstance}${url.pathname}${url.search}`
    case "mikuInvidiousApicalshark":
    case "mikuInvidious":
      if (url.hostname == "space.bilibili.com") return `${randomInstance}/space${url.pathname}${url.search}`
      return `${randomInstance}${url.pathname}${url.search}`
    case "tent": {
      if (url.hostname == "bandcamp.com" && url.pathname == "/search") {
        const query = url.searchParams.get("q")
        return `${randomInstance}/search.php?query=${encodeURIComponent(String(query))}`
      }
      const artist = /^(.*)\.bandcamp\.com$/.exec(url.hostname)?.[1]
      if (artist) {
        if (url.pathname === "/" || url.pathname === "/music") {
          return `${randomInstance}/artist.php?name=${artist}`
        }
        const release = /^\/(album|track)\/([^/]+)\/?$/.exec(url.pathname)
        if (release) {
          const [, type, slug] = release
          try {
            const query = new URLSearchParams({ artist, type, name: decodeURIComponent(slug) })
            return `${randomInstance}/release.php?${query}`
          } catch {
            return
          }
        }
      }
      if (url.hostname === "f4.bcbits.com") {
        const image = /\/img\/(.*)/.exec(url.pathname)?.[1]
        if (image) return `${randomInstance}/image.php?file=${image}`
      }
      if (url.hostname == "t4.bcbits.com") {
        const regex = /\/stream\/(.*)\/(.*)\/(.*)/.exec(url.pathname)
        if (regex) {
          const directory = regex[1]
          const format = regex[2]
          const file = regex[3]
          const token = url.searchParams.get("token")
          return `${randomInstance}/audio.php/?directory=${directory}&format=${format}&file=${file}&token=${encodeURIComponent(String(token))}`
        }
      }
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "binternet":
      if (url.hostname == "i.pinimg.com") return `${randomInstance}/image_proxy.php?url=${encodeURIComponent(url.href)}`
      return `${randomInstance}${url.pathname}${url.search}`
    case "painterest": {
      if (url.hostname == "i.pinimg.com") return `${randomInstance}/_/proxy?url=${encodeURIComponent(url.href)}`
      const regex = /^\/pin\/[^/]+/.exec(url.pathname)
      if (regex) return `${randomInstance}${regex[0]}`
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "pinless":
      if (url.hostname == "i.pinimg.com") return `${randomInstance}/image?url=${encodeURIComponent(url.href)}`
      return `${randomInstance}${url.pathname}${url.search}`
    case "quetre": {
      const regex = /([a-z]+)\.quora\.com/.exec(url.hostname)
      if (regex) {
        const lang = regex[1]
        url.searchParams.append("lang", lang)
        return `${randomInstance}${url.pathname}${url.search}`
      }
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "pixivViewer":
    case "liteXiv":
    case "pixivFe": {
      const regex = /\/[a-z]{1,3}\/(.*)/.exec(url.pathname)
      if (regex) {
        const path = regex[1]
        return `${randomInstance}/${path}${url.search}`
      }
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "vixipy": {
      const regex = /\/[a-z]{1,3}\/(.*)/.exec(url.pathname)
      if (regex) {
        let path = regex[1]
        if (path.startsWith("tags/")) path = path.replace(/tags/, "tag")
        return `${randomInstance}/${path}${url.search}`
      }
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "vividMusic":
    case "vivid":
    case "typetype":
    case "typetypeMusic": {
      const vivid = frontend === "vivid" || frontend === "vividMusic"
      if (!vivid && type === "sub_frame") return
      url.searchParams.delete("si")
      if (url.hostname === "youtu.be" || url.hostname === "www.youtu.be") {
        const video = /^\/([\w-]+)(?:\/|$)/.exec(url.pathname)
        if (video) {
          url.pathname = "/watch"
          url.searchParams.set("v", video[1])
        }
      } else {
        const video = /^\/(shorts|live|embed)\/([\w-]+)(?:\/|$)/.exec(url.pathname)
        if (video && (!vivid || video[1] !== "embed")) {
          url.pathname = "/watch"
          url.searchParams.set("v", video[2])
        }
      }
      if (vivid) {
        const path = url.pathname.replace(/^(\/channel\/[^/]+)\/.*$/, "$1")
        return `${randomInstance}/#${path}${url.search}`
      }
      if (url.pathname === "/results" || url.pathname === "/search") {
        const query = url.searchParams.get("search_query") ?? url.searchParams.get("q") ?? ""
        return `${randomInstance}/search?${new URLSearchParams({ q: query })}`
      }
      const channel = /^\/(?:channel\/)?(UC[\w-]{22}|@[^/]+)(?:\/|$)/.exec(url.pathname)
      if (channel) return `${randomInstance}/channel/${channel[1]}`
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "invidious": {
      // tracker
      url.searchParams.delete("si")

      if (type === "sub_frame") url.searchParams.set("autoplay", "0")

      const watch = shortOrLiveVideoId(url)
      if (watch) {
        url.searchParams.set("v", watch)
        return `${randomInstance}/watch${url.search}`
      }
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "freetubeMusic": {
      const watch = shortOrLiveVideoId(url)
      if (watch) return `freetube://youtube.com/watch?v=${watch}`
      return "freetube://" + url.href
    }
    case "invidiousMusic": {
      const watch = shortOrLiveVideoId(url)
      if (watch) return `${randomInstance}/watch?v=${watch}`
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "materialious": {
      url.searchParams.delete("si")
      const video = shortOrLiveVideoId(url)
      if (video) return `${randomInstance}/watch/${video}${url.search}`
      if (domainMatches(url.hostname, "youtube.com")) {
        if (url.pathname.startsWith("/watch")) {
          if (url.searchParams.has("v")) {
            const watch = url.searchParams.get("v")
            url.searchParams.delete("v")
            return `${randomInstance}/watch/${encodeURIComponent(watch ?? "")}${url.search}`
          }
          return `${randomInstance}/watch/${url.search}`
        }
        if (url.pathname.startsWith("/results")) {
          if (url.searchParams.has("search_query")) {
            const search = url.searchParams.get("search_query")
            url.searchParams.delete("search_query")
            return `${randomInstance}/search/${encodeURIComponent(search ?? "")}${url.search}`
          }
          return `${randomInstance}/search/${url.search}`
        }
      }
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "libremdb": {
      if (/\/((?:name|title)\/\w+)\/?$/.exec(url.pathname)) {
        return `${randomInstance}${url.pathname}${url.search}`
      }
      return randomInstance
    }
    case "tuboYoutube":
      url.searchParams.delete("si")
      if (url.pathname.startsWith("/channel")) return `${randomInstance}/channel?url=${encodeURIComponent(url.href)}`
      if (url.pathname.startsWith("/watch")) return `${randomInstance}/stream?url=${encodeURIComponent(url.href)}`
      return randomInstance
    case "tuboSoundcloud":
      if (url.pathname === "/") return `${randomInstance}/kiosk?serviceId=1`
      if (url.pathname.match(/^\/[^/]+(\/$|$)/)) return `${randomInstance}/channel?url=${encodeURIComponent(url.href)}`
      if (url.pathname.match(/^\/[^/]+\/[^/]+/)) return `${randomInstance}/stream?url=${encodeURIComponent(url.href)}`
      return randomInstance
    case "twineo":
    case "safetwitch":
      if (url.hostname.startsWith("clips.")) return `${randomInstance}/clip${url.pathname}${url.search}`
      return `${randomInstance}${url.pathname}${url.search}`

    case "tekstoLibre":
      return `${randomInstance}/?${url.pathname.slice(1)}`
    case "skyview":
      if (url.pathname == "/") return randomInstance
      return `${randomInstance}?url=${encodeURIComponent(url.href)}`
    case "twitterViewer":
    case "teapot":
      return `${randomInstance}${url.pathname}${twitterQuery(url)}${url.hash}`
    case "shitter":
    case "nitter": {
      const search = twitterQuery(url)

      if (isTwitterWidgetHost(url.hostname)) {
        return `${randomInstance}${url.pathname}${search}${url.hash}`
      }
      if (url.host.split(".")[0] === "pbs" || url.host.split(".")[0] === "video") {
        const match = search.match(/(.*)\?format=(.*)&(.*)/)
        if (match) {
          const [, id, format, extra] = match
          const query = encodeURIComponent(`${id}.${format}?${extra}`)
          return `${randomInstance}/pic${url.pathname}${query}`
        }
        return `${randomInstance}/pic${url.pathname}${search}`
      }
      if (url.pathname.split("/").includes("tweets"))
        return `${randomInstance}${url.pathname.replace("/tweets", "")}${search}`
      return `${randomInstance}${url.pathname}${search}#m`
    }
    case "priviblur": {
      if (url.hostname == "www.tumblr.com") return `${randomInstance}${url.pathname}${url.search}`
      if (url.hostname.startsWith("assets")) return `${randomInstance}/tblr/assets${url.pathname}${url.search}`
      if (url.hostname.startsWith("static")) return `${randomInstance}/tblr/static${url.pathname}${url.search}`

      const reg = /^([0-9]+)\.media\.tumblr\.com/.exec(url.hostname) // *.media.tumblr.com
      if (reg) return `${randomInstance}/tblr/media/${reg[1]}${url.pathname}${url.search}`

      const blogregex = /^(?:www\.)?([a-z\d-]+)\.tumblr\.com/.exec(url.hostname) // <blog>.tumblr.com
      if (blogregex) {
        const blog_name = blogregex[1]
        // Under the <blog>.tumblr.com domain posts are under a /post path
        if (url.pathname.startsWith("/post"))
          return `${randomInstance}/${blog_name}${url.pathname.slice(5)}${url.search}`
        else return `${randomInstance}/${blog_name}${url.pathname}${url.search}`
      }
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "freetar":
      if (url.pathname.startsWith("/search.php")) {
        url.searchParams.set("search_term", String(url.searchParams.get("value")))
        url.searchParams.delete("value")
        url.searchParams.delete("search_type")
        return `${randomInstance}/search${url.search}`
      }
      if (url.pathname.startsWith("/artist")) return
      return `${randomInstance}${url.pathname}${url.search}`
    case "ratAintTieba":
      url.searchParams.delete("ie")
      return `${randomInstance}${url.pathname}${url.search}`
    case "shoelace": {
      const post = /^\/(?:t|@[^/]+\/post)\/([\w-]+)\/?$/.exec(url.pathname)
      if (post) return `${randomInstance}/t/${post[1]}${url.search}`
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "skunkyArt": {
      if (url.pathname === "/search" || url.pathname.startsWith("/search/")) {
        const search = new URLSearchParams(url.search)
        search.set("type", "all")
        return `${randomInstance}${url.pathname}?${search}`
      }

      const artReg = /^\/(.*?)\/art\/(.*)\/?/.exec(url.pathname)
      if (artReg) return `${randomInstance}/post/${artReg[1]}/${artReg[2]}${url.search}`

      const userReg = /^\/([^/]+)$/.exec(url.pathname)
      if (userReg) return `${randomInstance}/group_user?q=${userReg[1]}&type=about`

      const galleryReg = /^\/(.*?)\/gallery(\/$|$)$/.exec(url.pathname)
      if (galleryReg) return `${randomInstance}/group_user?q=${galleryReg[1]}&type=gallery`

      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "ytifyMusic":
    case "ytify": {
      if (url.pathname.startsWith("/watch"))
        return `${randomInstance}/?s=${encodeURIComponent(String(url.searchParams.get("v")))}`

      const channelReg = /\/channel\/([^/]+)/.exec(url.pathname)
      if (channelReg) return `${randomInstance}/list?channel=${channelReg[1]}`

      if (url.pathname.startsWith("/playlist"))
        return `${randomInstance}/list?playlists=${encodeURIComponent(String(url.searchParams.get("list")))}`
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "koub": {
      if (url.pathname === "/") {
        return randomInstance
      }
      if (
        url.pathname === "/view" ||
        url.pathname.startsWith("/view/") ||
        url.pathname === "/stories" ||
        url.pathname.startsWith("/stories/") ||
        url.pathname === "/community" ||
        url.pathname.startsWith("/community/")
      ) {
        return `${randomInstance}${url.pathname}${url.search}`
      }
      if (url.pathname === "/search") {
        const q = url.searchParams.get("q")
        if (q !== null) {
          url.searchParams.delete("q")
          url.searchParams.set("query", q)
        }
        return `${randomInstance}/search${url.search}`
      }
      if (url.pathname === "/tags" || url.pathname.startsWith("/tags/")) {
        return `${randomInstance}/tag${url.pathname.slice(5)}${url.search}`
      }
      const match = url.pathname.match(/^\/([^/?#]+)/)
      if (match) {
        return `${randomInstance}/account/${match[1]}${url.search}`
      }
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "duckDuckGoAiChat":
    case "protonLumo":
      return staticDestination(frontend)

    case "soundcloak":
      if (url.hostname === "w.soundcloud.com") {
        const track = soundCloudWidgetTarget(url)
        if (track) return `${randomInstance}/w/player?${new URLSearchParams({ url: track })}`
        return
      }
      if (url.pathname.startsWith("/feed") || url.pathname.startsWith("/stream")) {
        // this feature requires authentication and is unsupported, so just redirect to main page
        return randomInstance
      }

      if (url.pathname.startsWith("/search")) {
        if (!url.search) {
          return randomInstance
        }

        let type = ""
        if (url.pathname.startsWith("/search/sounds")) {
          type = "tracks"
        } else if (url.pathname.startsWith("/search/people")) {
          type = "users"
        } else if (url.pathname.startsWith("/search/albums") || url.pathname.startsWith("/search/sets")) {
          type = "playlists"
        }

        if (type) {
          type = "&type=" + type
        } else {
          return randomInstance // fallback for unsupported search types (searching for anything for example)
        }

        return `${randomInstance}/search${url.search}${type}`
      }

      if (url.host == "on.soundcloud.com") {
        return `${randomInstance}/on${url.pathname}`
      }

      return `${randomInstance}${url.pathname}${url.search}`
    case "piped":
    case "pipedMaterial":
    case "cloudtube":
    case "lightTube":
    case "viewtube":
      url.searchParams.delete("si")
    // falls through
    default:
      return `${randomInstance}${url.pathname}${url.search}`
  }
}

async function redirect(
  url: URL,
  type: RequestType,
  originUrl: URL | null,
  documentUrl: URL | null,
  incognito: boolean | undefined,
  forceRedirection: boolean,
  options: Settings,
  config: Config
): Promise<string | null | undefined> {
  const plan = planRedirect(url, type, documentUrl, incognito, forceRedirection, options, config)
  if (!plan || plan === "CANCEL") return plan
  const { frontend, info, localhost } = plan
  const youtube = serviceSettings(options, "youtube")
  if (type === "main_frame" && frontend === "customDesktopApp") {
    return customDesktopDestination(url, youtube?.desktopProtocol)
  }
  if (type === "main_frame" && frontend === "mpv") {
    const source = desktopVideoSource(url)
    if (source) return `mpv://${encodeURIComponent(source)}`
    return
  }
  if (type === "sub_frame" && youtube?.openEmbedsInFreeTube && regexArray("youtube", url, config, options)) {
    const video = /^\/embed\/([\w-]{11})\/?$/.exec(url.pathname)
    if (video) return `freetube:https://www.youtube.com/watch?v=${video[1]}`
  }
  let rewriteUrl = url
  if (url.hostname === "maps.apple.com" || url.hostname === "www.maps.apple.com") {
    const normalized = appleMapUrl(url, frontend, type === "sub_frame")
    if (!normalized) return
    rewriteUrl = normalized
  }
  const instanceList = configuredInstances(options, frontend)
  const preferred = priorityInstance(options, frontend, instanceList)
  const fixedInstance = info?.fixedInstance
  const localInstance = info?.localhost && localhost ? `http://${frontend}.localhost:8080` : undefined
  let randomInstance = fixedInstance
  if (type === "sub_frame" && isTwitterWidgetHost(url.hostname) && (frontend === "nitter" || frontend === "shitter")) {
    const instance = twitterEmbedInstance(frontend, instanceList ?? [], !!localInstance, preferred)
    if (!instance) return
    randomInstance = utils.protocolHost(instance)
  }
  if (!randomInstance && instanceList) {
    if (localInstance) randomInstance = localInstance
    else if (!instanceList.length) {
      return `${noInstanceOrigin}/?${new URLSearchParams({ frontend, url: url.href })}`
    } else {
      randomInstance = preferred ?? utils.getRandomInstance(instanceList)
    }
  }
  if (
    originUrl &&
    (fixedInstance
      ? instancePath(originUrl, fixedInstance) !== undefined
      : originUrl.origin === localInstance ||
        instanceList?.some(instance => URL.parse(instance)?.origin === originUrl.origin))
  )
    return null
  return rewrite(rewriteUrl, originUrl, frontend, randomInstance, type, config)
}

async function redirectAsync(
  url: URL,
  type: RequestType,
  originUrl: URL | null,
  documentUrl: URL | null,
  incognito: boolean | undefined,
  forceRedirection: boolean
) {
  const [config, options] = await Promise.all([utils.getConfig(), utils.getOptions()])
  if (options) return redirect(url, type, originUrl, documentUrl, incognito, forceRedirection, options, config)
}

async function computeServiceFrontend(url: URL): Promise<{ service: string; frontend: string | null } | undefined> {
  const [config, options] = await Promise.all([utils.getConfig(), utils.getOptions()])
  return findServiceFrontend(url, options, config)
}

async function switchInstance(url: URL, request: InstanceSwitchRequest = {}) {
  const [options, config] = await Promise.all([utils.getOptions(), utils.getConfig()])
  if (!options) return
  const direct = instanceSwitchPlan(url, options, config, request)
  if (direct || request.service) return direct
  const known = await previousInstanceRequest(url, options, config)
  if (known) return instanceSwitchPlan(url, options, config, known)
}

async function reverse(url: URL): Promise<string | undefined> {
  const [options, config] = await Promise.all([utils.getOptions(), utils.getConfig()])
  if (options) return originalUrl(url, options, config)
}

async function copyRaw(url: URL) {
  const newUrl = await reverse(url)
  if (newUrl) await navigator.clipboard.writeText(newUrl)
}

const exceptionCache = new WeakMap<Settings, { exact: Set<string>; patterns: RegExp[] }>()

function isException(url: URL | string | null, options: Settings) {
  if (!url || !options.exceptions) return false
  const { url: exactUrls = [], regex = [] } = options.exceptions
  if (!exactUrls.length && !regex.length) return false
  let compiled = exceptionCache.get(options)
  if (!compiled) {
    const exact = new Set<string>()
    const patterns: RegExp[] = []
    for (const item of exactUrls) {
      const normalized = exceptionUrl(item)
      if (normalized) exact.add(normalized.href)
    }
    for (const pattern of regex) {
      try {
        patterns.push(new RegExp(pattern))
      } catch {
        // Ignore malformed regexes in imported settings.
      }
    }
    compiled = { exact, patterns }
    exceptionCache.set(options, compiled)
  }
  const href = typeof url === "string" ? url : url.href
  return (
    (compiled.exact.size > 0 && compiled.exact.has(exceptionUrl(url)?.href ?? "")) ||
    compiled.patterns.some(pattern => pattern.test(href))
  )
}

export default {
  redirect,
  canRedirect,
  getDefaults,
  regexArray,
  redirectAsync,
  computeServiceFrontend,
  reverse,
  initDefaults,
  processUpdate,
  copyRaw,
  switchInstance,
  tabActions,
  isException,
}

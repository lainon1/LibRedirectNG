import { getDefaults, initDefaults, processUpdate } from "./preferences.ts"
import { customDesktopDestination, desktopVideoSource } from "./desktop-apps.ts"
import {
  appleMapUrl,
  coordinateBounds,
  decodeMapText,
  googleMapPin,
  hasUnsupportedGoogleMapView,
  isMapEmbed,
  mapCentre,
  mapDirections,
  mapPosition,
  mapSearchQuery,
  parseCoordinates,
} from "./maps.ts"
import {
  canRedirect,
  findServiceFrontend,
  instanceSwitchPlan,
  planRedirect,
  previousInstanceRequest,
  regexArray,
  soundCloudWidgetTarget,
  tabActions,
} from "./service-selection.ts"
import {
  booruViewMediaOrigin,
  domainMatches,
  compileExceptionPattern,
  exceptionUrl,
  isTwitterWidgetHost,
  noInstanceOrigin,
  pinterestMediaPaths,
  quoraLanguage,
  redditImageHost,
  stackExchangePostPath,
  staticDestination,
  tenorMediaHost,
  twitterEmbedInstance,
  twitterImageHost,
  twitterTrackingParams,
} from "./targets.ts"
import { hasInstanceOrigin, instanceUrl } from "./utils.ts"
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
  if (!twitterTrackingParams.some(key => url.searchParams.has(key))) return url.search
  const params = new URLSearchParams(url.searchParams)
  for (const key of twitterTrackingParams) params.delete(key)
  const query = params.toString()
  return query ? `?${query}` : ""
}

function youtubeShareVideoId(url: URL) {
  if (url.hostname === "youtu.be" || url.hostname === "www.youtu.be") {
    return /^\/([\w-]+)\/?$/.exec(url.pathname)?.[1]
  }
}

function youtubePathVideoId(url: URL) {
  if (domainMatches(url.hostname, "youtube.com")) {
    return /^\/(?:shorts|live)\/([\w-]+)\/?$/.exec(url.pathname)?.[1]
  }
  return youtubeShareVideoId(url)
}

function setYoutubeWatchUrl(url: URL, video?: string) {
  if (!video) return
  url.hostname = "www.youtube.com"
  url.pathname = "/watch"
  url.searchParams.set("v", video)
}

const soundCloakSearchTypes: Readonly<Record<string, string>> = {
  "/search": "any",
  "/search/sounds": "tracks",
  "/search/people": "users",
  "/search/albums": "playlists",
  "/search/sets": "playlists",
}

function rewrite(
  url: URL,
  originUrl: URL | null,
  frontend: string,
  randomInstance: string | undefined,
  type: RequestType
): string | null | undefined {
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
      setYoutubeWatchUrl(url, youtubeShareVideoId(url))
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
        return `${booruViewMediaOrigin}/${dir1}/${dir2}/${name}.${ext}`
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
      const subdomain = /^([a-z\d-]+)\.medium\.com$/.exec(url.hostname)?.[1]
      if (subdomain && subdomain !== "www" && subdomain !== "link" && !subdomain.startsWith("cdn-images")) {
        return `${randomInstance}/@${subdomain}${url.pathname}${url.search}`
      }
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "translite":
    case "simplyTranslate":
      return `${randomInstance}/${url.search}`
    case "mozhi": {
      const query = new URLSearchParams()
      const from = url.searchParams.get("sl")
      const to = url.searchParams.get("tl")
      const text = url.searchParams.get("text") ?? url.searchParams.get("q")
      if (from) query.set("from", from)
      if (to) query.set("to", to)
      if (text) query.set("text", text)
      if (!query.size) return randomInstance
      query.set("engine", "google")
      return `${randomInstance}/?${query}`
    }
    case "send":
    case "patchy":
    case "rens":
      return randomInstance
    case "soprano":
    case "mezzo":
      if (tenorMediaHost.test(url.hostname)) {
        return frontend === "soprano"
          ? `${randomInstance}/proxy?url=${encodeURIComponent(url.href)}`
          : `${randomInstance}/media/${url.hostname}${url.pathname}`
      }
      return `${randomInstance}${url.pathname}${url.search}`
    case "libreTranslate": {
      const query = new URLSearchParams()
      for (const [key, value] of url.searchParams) {
        if (key === "text" || key === "q") continue
        const name = key === "sl" ? "source" : key === "tl" ? "target" : key
        query.append(name, value)
      }
      const text = url.searchParams.get("text") ?? url.searchParams.get("q")
      const search = query.size ? `?${query}` : ""
      const fragment = text ? `#q=${encodeURIComponent(text)}` : ""
      return `${randomInstance}/${search}${fragment}`
    }
    case "cartes":
    case "wikimapia": {
      if (isMapEmbed(url) || mapDirections(url) !== undefined) return
      const query = mapSearchQuery(url)
      if (query && !parseCoordinates(query)) return
      const point = mapPosition(url, query)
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
      const query = mapSearchQuery(url)

      if (isMapEmbed(url)) {
        const point = parseCoordinates(query)
        if (query && !point) return
        const pin = point ?? parseCoordinates(url.searchParams.get("ll"))
        const bbox = point
          ? coordinateBounds(point)
          : centre
            ? coordinateBounds(centre, 180 / 2 ** Math.min(Number(centre.zoom), 22))
            : pin && coordinateBounds(pin)
        if (!bbox) return
        const embed = new URLSearchParams({ layer: "mapnik", bbox })
        if (pin) embed.set("marker", `${pin.lat},${pin.lon}`)
        return `${randomInstance}/export/embed.html?${embed}`
      }

      const directions = mapDirections(url)
      if (directions !== undefined) {
        if (!directions) return
        if (directions.travelMode) {
          const travelModes = {
            driving: "fossgis_osrm_car",
            walking: "fossgis_osrm_foot",
            bicycling: "fossgis_osrm_bike",
          }
          prefs.engine = travelModes[directions.travelMode]
        }
        const { origin, destination } = directions
        const start = origin ? `${origin.lat},${origin.lon}` : ""
        const end = destination ? `${destination.lat},${destination.lon}` : ""
        prefs.route = `${start};${end}`
        return `${randomInstance}/directions?${utils.prefsEncoded(prefs)}${fragment}`
      }

      const pin =
        googleMapPin(url) ??
        (url.hostname === "maps.libredirect.invalid" ? parseCoordinates(url.searchParams.get("marker")) : undefined)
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
      if (query && (location === null || !parseCoordinates(query)))
        return `${randomInstance}/search?${new URLSearchParams({ query, ...prefs })}${fragment}`
      if (location !== null) {
        const point = parseCoordinates(location)
        return point ? `${randomInstance}/search?query=${point.lat}%2C${point.lon}` : undefined
      }

      return `${randomInstance}/?${utils.prefsEncoded(prefs)}${fragment}`
    }
    case "geo": {
      if (originUrl && originUrl.host === "earth.google.com") return null

      const centre = mapCentre(url)
      const fallback = centre ? `geo:${centre.lat},${centre.lon}?z=${centre.zoom}` : null
      const query = mapSearchQuery(url)

      if (isMapEmbed(url)) {
        if (!query) return fallback
        const point = parseCoordinates(query)
        if (point) return `geo:${point.lat},${point.lon}?z=15`
        return
      }

      // A geo URI represents one location and cannot carry the original route.
      if (mapDirections(url) !== undefined) return

      const pin = googleMapPin(url)
      if (pin) return `geo:${pin.lat},${pin.lon}?z=${centre?.zoom ?? "17"}`
      const place = /\/place\/([^/]+)(?:\/|$)/.exec(url.pathname)
      if (place) {
        const point = parseCoordinates(decodeMapText(place[1]))
        if (point) return `geo:${point.lat},${point.lon}?z=15`
        return
      }

      const queryPoint = parseCoordinates(query?.split("(", 1)[0])
      if (query && !queryPoint) return null
      const location = url.searchParams.get("ll") ?? url.searchParams.get("viewpoint")
      const point = location === null ? queryPoint : parseCoordinates(location)
      return point ? `geo:${point.lat},${point.lon}?z=15` : fallback
    }
    case "phantom":
    case "breezeWiki": {
      const subdomain = /^([a-z\d-]+)\.(?:fandom|wikia)\.com$/i.exec(url.hostname)?.[1]
      const central = (!subdomain || subdomain === "www") && /^\/wiki\/w:c:([a-z\d-]+):(.+)$/i.exec(url.pathname)
      const wiki = central ? `/${central[1]}` : subdomain && subdomain !== "www" ? `/${subdomain}` : ""
      const path = central ? `/wiki/${central[2]}` : url.pathname
      if (path === "/wiki/Special:Search" && url.searchParams.has("query")) {
        const query = new URLSearchParams(url.search)
        query.set("q", query.get("query") ?? "")
        query.delete("query")
        return `${randomInstance}${wiki}/search?${query}${url.hash}`
      }
      return `${randomInstance}${wiki}${path}${url.search}${url.hash}`
    }
    case "rimgo":
      if (url.href.search(/^https?:\/{2}(?:[im]\.)?stack\./) > -1)
        return `${randomInstance}/stack${url.pathname}${url.search}`
      return `${randomInstance}${url.pathname}${url.search}`
    case "downdoot":
    case "redlib":
    case "libreddit": {
      const suffix = `${url.pathname}${url.search}${url.hash}`
      switch (url.hostname) {
        case "preview.redd.it":
          return `${randomInstance}/preview/pre${suffix}`
        case "external-preview.redd.it":
          return `${randomInstance}/preview/external-pre${suffix}`
        case "i.redd.it":
          return `${randomInstance}/img${url.pathname}${url.hash}`
        case "redd.it":
          return `${randomInstance}/comments${suffix}`
        default:
          return `${randomInstance}${suffix}`
      }
    }
    case "ryomi":
    case "freddit":
      return `${randomInstance}${url.pathname}${url.search}${url.hash}`
    case "kddit":
      if (redditImageHost.test(url.hostname)) return `${randomInstance}/proxy/${url.href}`
      if (url.hostname === "redd.it") return `${randomInstance}/comments${url.pathname}${url.search}${url.hash}`
      return `${randomInstance}${url.pathname}${url.search}${url.hash}`
    case "teddit":
      if (redditImageHost.test(url.hostname)) {
        if (url.searchParams.has("teddit_proxy")) url.searchParams.delete("teddit_proxy")
        const query = url.search ? url.search + "&" : "?"
        return `${randomInstance}${url.pathname}${query}teddit_proxy=${url.hostname}${url.hash}`
      }
      return `${randomInstance}${url.pathname}${url.search}${url.hash}`
    case "eddrit":
      if (redditImageHost.test(url.hostname)) return randomInstance
      return `${randomInstance}${url.pathname}${url.search}${url.hash}`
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
      if (!url.pathname.includes("/define.php") && !url.pathname.includes("/random.php") && url.pathname !== "/")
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
      if (url.pathname === "/") return `${randomInstance}/${url.search}`
      if (!stackExchangePostPath.test(url.pathname)) return
      const path = `${url.pathname}${url.search}${url.hash}`
      if (url.hostname === "stackoverflow.com" || url.hostname === "www.stackoverflow.com")
        return `${randomInstance}${path}`
      const exchange = /^([a-z\d-]+)\.stackexchange\.com$/.exec(url.hostname)
      return `${randomInstance}/exchange/${exchange?.[1] ?? url.hostname}${path}`
    }
    case "biblioReads":
      return `${randomInstance}${url.pathname}${url.search}`
    case "wikiviewer":
      return `${randomInstance}${url.pathname}${url.search}${url.hash}`
    case "wikimore": {
      if (url.pathname === "/w/index.php") {
        const title = url.searchParams.get("title")?.trim()
        const action = url.searchParams.get("action")
        if (
          !title ||
          title === "." ||
          title === ".." ||
          (action && action !== "view") ||
          url.searchParams.has("oldid") ||
          url.searchParams.has("diff")
        )
          return
        const query = new URLSearchParams(url.search)
        query.delete("title")
        query.delete("action")
        const search = query.size ? `?${query}` : ""
        return `${randomInstance}/${url.host}/wiki/${encodeURIComponent(title.replaceAll(" ", "_"))}${search}${url.hash}`
      }
      if (url.pathname.startsWith("/wiki/")) {
        return `${randomInstance}/${url.host}${url.pathname}${url.search}${url.hash}`
      }
      return `${randomInstance}${url.pathname}${url.search}${url.hash}`
    }
    case "wikiless": {
      const [language, subdomain] = url.hostname.split(".")
      if (language !== "wikipedia" && language !== "www" && language !== "m") url.searchParams.set("lang", language)
      if (language === "m" || subdomain === "m") url.searchParams.set("mobileaction", "toggle_view_mobile")
      return `${randomInstance}${url.pathname}${url.search}${url.hash}`
    }
    case "offtiktok":
    case "proxiTok":
      if (url.pathname.startsWith("/email")) return randomInstance
      return `${randomInstance}${url.pathname}${url.search}`
    case "waybackClassic": {
      const history = /^\/web\/\d*\*\/(.+)$/.exec(url.pathname)
      if (history) {
        const link = `${history[1]}${url.search}${url.hash}`
        return `${randomInstance}/cgi-bin/history.cgi?utf8=✓&q=${encodeURIComponent(link)}`
      }
      const snapshot = /^\/web\/(\d+)\/(.+)$/.exec(url.pathname)
      if (snapshot) {
        return `https://web.archive.org/web/${snapshot[1]}if_/${snapshot[2]}${url.search}${url.hash}`
      }
      return
    }
    case "gothub":
      if (url.hostname === "gist.github.com") return `${randomInstance}/gist${url.pathname}${url.search}${url.hash}`
      if (url.hostname === "raw.githubusercontent.com")
        return `${randomInstance}/raw${url.pathname}${url.search}${url.hash}`
      return `${randomInstance}${url.pathname}${url.search}${url.hash}`
    case "mikuInvidiousApicalshark":
    case "mikuInvidious":
      if (url.hostname === "space.bilibili.com") return `${randomInstance}/space${url.pathname}${url.search}`
      return `${randomInstance}${url.pathname}${url.search}`
    case "tent": {
      const mainSite = url.hostname === "bandcamp.com" || url.hostname === "www.bandcamp.com"
      if (mainSite && (url.pathname === "/search" || url.pathname === "/search/")) {
        const query = url.searchParams.get("q") ?? ""
        return `${randomInstance}/search.php?query=${encodeURIComponent(query)}`
      }
      const artist = !mainSite && /^(.*)\.bandcamp\.com$/.exec(url.hostname)?.[1]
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
      if (url.hostname === "t4.bcbits.com") {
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
    case "painterest":
    case "pinless": {
      if (url.hostname === "i.pinimg.com")
        return `${randomInstance}${pinterestMediaPaths[frontend]}?url=${encodeURIComponent(url.href)}`
      if (frontend === "painterest") {
        const pin = /^\/pin\/[^/]+/.exec(url.pathname)
        if (pin) return `${randomInstance}${pin[0]}`
      }
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "quetre": {
      const language = /^([^.]+)\.quora\.com$/.exec(url.hostname)?.[1]
      if (language && quoraLanguage.test(language)) url.searchParams.set("lang", language)
      return `${randomInstance}${url.pathname}${url.search}${url.hash}`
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

      const watch = youtubePathVideoId(url)
      if (watch) {
        url.searchParams.set("v", watch)
        return `${randomInstance}/watch${url.search}`
      }
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "freetubeMusic": {
      setYoutubeWatchUrl(url, youtubePathVideoId(url))
      url.searchParams.delete("si")
      return "freetube://" + url.href
    }
    case "invidiousMusic": {
      setYoutubeWatchUrl(url, youtubePathVideoId(url))
      url.searchParams.delete("si")
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "materialious": {
      url.searchParams.delete("si")
      const video = youtubePathVideoId(url)
      if (video) {
        url.searchParams.delete("v")
        return `${randomInstance}/watch/${video}${url.search}`
      }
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
      setYoutubeWatchUrl(url, youtubePathVideoId(url))
      if (url.pathname.startsWith("/channel") || /^\/@[^/]/.test(url.pathname)) {
        return `${randomInstance}/channel?url=${encodeURIComponent(url.href)}`
      }
      if (url.pathname.startsWith("/watch")) return `${randomInstance}/stream?url=${encodeURIComponent(url.href)}`
      return randomInstance
    case "tuboSoundcloud":
      if (url.pathname === "/") return `${randomInstance}/kiosk?serviceId=1`
      if (url.pathname.match(/^\/[^/]+(\/$|$)/)) return `${randomInstance}/channel?url=${encodeURIComponent(url.href)}`
      if (url.pathname.match(/^\/[^/]+\/[^/]+/)) return `${randomInstance}/stream?url=${encodeURIComponent(url.href)}`
      return randomInstance
    case "twineo":
    case "safetwitch": {
      if (url.hostname.startsWith("clips.")) {
        if (url.pathname === "/embed" || url.pathname === "/embed/") {
          const clip = url.searchParams.get("clip")
          if (!clip || !/^[a-z\d_-]+$/i.test(clip)) return
          url.searchParams.delete("clip")
          url.searchParams.delete("parent")
          return `${randomInstance}/clip/${clip}${url.search}`
        }
        return `${randomInstance}/clip${url.pathname}${url.search}`
      }
      return `${randomInstance}${url.pathname}${url.search}`
    }

    case "tekstoLibre":
      return `${randomInstance}/?${url.pathname.slice(1)}`
    case "skyview":
      if (url.pathname === "/") return randomInstance
      return `${randomInstance}?url=${encodeURIComponent(url.href)}`
    case "twitterViewer":
    case "teapot":
      return `${randomInstance}${url.pathname}${twitterQuery(url)}${url.hash}`
    case "shitter":
    case "nitter": {
      const search = twitterQuery(url)

      if (isTwitterWidgetHost(url.hostname)) {
        if (url.pathname === "/widgets/tweet" || url.pathname === "/widgets/tweet.html") {
          if (!/^\d{1,20}$/.test(url.searchParams.get("id") ?? "")) return
          return `${randomInstance}/embed/Tweet.html${search}${url.hash}`
        }
        return `${randomInstance}${url.pathname}${search}${url.hash}`
      }
      if (url.hostname === twitterImageHost) {
        const source = `https://${twitterImageHost}${url.pathname}${search}`
        return `${randomInstance}/pic/${encodeURIComponent(source)}${url.hash}`
      }
      if (url.pathname.split("/").includes("tweets"))
        return `${randomInstance}${url.pathname.replace("/tweets", "")}${search}`
      return `${randomInstance}${url.pathname}${search}#m`
    }
    case "priviblur": {
      if (url.hostname === "www.tumblr.com") return `${randomInstance}${url.pathname}${url.search}`
      if (url.hostname === "assets.tumblr.com") return `${randomInstance}/tblr/assets${url.pathname}${url.search}`
      if (url.hostname === "static.tumblr.com") return `${randomInstance}/tblr/static${url.pathname}${url.search}`

      const reg = /^([0-9]+)\.media\.tumblr\.com/.exec(url.hostname) // *.media.tumblr.com
      if (reg) return `${randomInstance}/tblr/media/${reg[1]}${url.pathname}${url.search}`

      const blogregex = /^(?:www\.)?([a-z\d-]+)\.tumblr\.com/.exec(url.hostname) // <blog>.tumblr.com
      if (blogregex) {
        const blog_name = blogregex[1]
        // Under the <blog>.tumblr.com domain posts are under a /post path
        if (url.pathname.startsWith("/post/"))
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
      const video = youtubePathVideoId(url) ?? (url.pathname === "/watch" ? url.searchParams.get("v") : null)
      if (video) return `${randomInstance}/?s=${encodeURIComponent(video)}`
      if (url.pathname === "/watch") return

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
      if (url.hostname === "on.soundcloud.com") {
        return `${randomInstance}/on${url.pathname}${url.search}${url.hash}`
      }
      if (/^\/(?:feed|stream)(?:\/|$)/.test(url.pathname)) {
        // this feature requires authentication and is unsupported, so just redirect to main page
        return randomInstance
      }

      if (url.pathname === "/search" || url.pathname.startsWith("/search/")) {
        const type = soundCloakSearchTypes[url.pathname.replace(/\/$/, "")]
        if (!url.search || !type) return randomInstance
        url.searchParams.set("type", type)
        return `${randomInstance}/search${url.search}${url.hash}`
      }

      return `${randomInstance}${url.pathname}${url.search}${url.hash}`
    case "piped":
    case "pipedMaterial":
    case "cloudtube":
    case "lightTube":
    case "viewtube":
      url.searchParams.delete("si")
      setYoutubeWatchUrl(url, youtubeShareVideoId(url))
      return `${randomInstance}${url.pathname}${url.search}`
    default:
      return `${randomInstance}${url.pathname}${url.search}`
  }
}

async function redirect(
  url: URL,
  type: RequestType,
  originUrl: URL | null,
  documentUrl: URL | null | (() => Promise<URL | null>),
  incognito: boolean | undefined,
  forceRedirection: boolean,
  options: Settings,
  config: Config,
  sourceDocument?: () => Promise<URL | null>
): Promise<string | null | undefined> {
  const readDocument = typeof documentUrl === "function" ? documentUrl : undefined
  const document = typeof documentUrl === "function" ? null : documentUrl
  const plan = planRedirect(url, type, document, incognito, forceRedirection, options, config)
  if (!plan || plan === "CANCEL") return plan
  const { service, frontend, info, localhost, redirectType } = plan
  if (type === "sub_frame" && redirectType === "sub_frame" && readDocument) {
    const parent = await readDocument()
    if (parent && regexArray(service, parent, config, options, frontend)) return
  }
  const youtube = serviceSettings(options, "youtube")
  if (type === "main_frame" && frontend === "tubehaus") {
    const id = url.pathname === "/watch" ? url.searchParams.get("v") : youtubePathVideoId(url)
    if (!id || !/^[\w-]{11}$/.test(id)) return
    const source = new URL(url)
    setYoutubeWatchUrl(source, id)
    source.searchParams.delete("si")
    return `tubehaus://${source.hostname}${source.pathname}${source.search}${source.hash}`
  }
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
  if (service === "reddit" && url.pathname.startsWith("/gallery/")) {
    rewriteUrl = new URL(url)
    rewriteUrl.pathname = `/comments${url.pathname.slice("/gallery".length)}`
  } else if (service === "maps") {
    if (url.hostname === "consent.google.com") {
      const inner = URL.parse(url.searchParams.get("continue") ?? "")
      if (
        !inner ||
        inner.username ||
        inner.password ||
        inner.hostname === "consent.google.com" ||
        inner.hostname === "maps.libredirect.invalid" ||
        !regexArray("maps", inner, config)
      )
        return
      rewriteUrl = inner
    }
    if (rewriteUrl.hostname === "maps.apple.com" || rewriteUrl.hostname === "www.maps.apple.com") {
      const normalized = appleMapUrl(rewriteUrl, frontend, type === "sub_frame")
      if (!normalized) return
      rewriteUrl = normalized
    } else {
      const params = rewriteUrl.searchParams
      const action = params.get("map_action")
      const basemap = params.get("basemap") ?? "roadmap"
      const layer = params.get("layer") ?? "none"
      if (
        params.has("query_place_id") ||
        params.has("pano") ||
        hasUnsupportedGoogleMapView(rewriteUrl) ||
        (action !== null && action !== "map") ||
        (action === "map" && (basemap !== "roadmap" || layer !== "none")) ||
        (isMapEmbed(rewriteUrl) &&
          ((params.get("maptype") ?? "roadmap") !== "roadmap" ||
            /^\/(?:maps\/)?embed\/v1\/(?:directions|streetview)\/?$/.test(rewriteUrl.pathname)))
      )
        return
    }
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
  randomInstance ??= localInstance
  const missingInstance = !randomInstance && instanceList?.length === 0
  if (!randomInstance && instanceList) {
    randomInstance = missingInstance ? noInstanceOrigin : (preferred ?? utils.getRandomInstance(instanceList))
  }
  if (
    originUrl &&
    (fixedInstance
      ? instanceUrl(fixedInstance)?.origin === originUrl.origin
      : originUrl.origin === localInstance || (instanceList && hasInstanceOrigin(instanceList, originUrl.origin)))
  ) {
    // Browser web-request events commonly supply an origin without the page path.
    const source =
      originUrl.pathname !== "/" || originUrl.search || originUrl.hash ? originUrl : await sourceDocument?.()
    if (!source || source.origin !== originUrl.origin) return null
    const selection = findServiceFrontend(source, options, config)
    if (selection?.frontend === frontend) return null
  }
  // Try the rewrite before offering an instance so unsupported links can stay on the original site.
  const destination = rewrite(
    missingInstance ? new URL(rewriteUrl) : rewriteUrl,
    originUrl,
    frontend,
    randomInstance,
    type
  )
  if (missingInstance && destination && URL.parse(destination)?.origin === noInstanceOrigin) {
    return `${noInstanceOrigin}/?${new URLSearchParams({ frontend, url: url.href })}`
  }
  return destination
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

async function switchInstance(url: URL, request: InstanceSwitchRequest = {}, snapshot?: Settings) {
  const [options, config] = await Promise.all([snapshot ?? utils.getOptions(), utils.getConfig()])
  if (!options) return
  const previous = request.previousInstance ? undefined : await previousInstanceRequest(url, options, config)
  const recovered =
    previous &&
    (!request.service || request.service === previous.service) &&
    (!request.frontend || request.frontend === previous.frontend)
      ? previous
      : undefined
  const resolved = recovered ? { ...request, ...recovered } : request
  if (request.addPreferredInstance) {
    const { service, frontend, preferredInstance } = request
    if (!service || !frontend || !preferredInstance) return
    const instance = instanceUrl(preferredInstance)
    if (!instance || instance.username || instance.password || utils.protocolHost(instance) !== preferredInstance)
      return
    const selection = findServiceFrontend(url, options, config, service)
    if (
      (!recovered && selection?.frontend !== frontend) ||
      !config.services[service]?.frontends[frontend]?.instanceList
    )
      return
    return instanceSwitchPlan(url, options, config, resolved, selection, preferredInstance)
  }
  return instanceSwitchPlan(url, options, config, resolved)
}

async function reverse(url: URL): Promise<string | undefined> {
  const [options, config] = await Promise.all([utils.getOptions(), utils.getConfig()])
  if (options) return tabActions(url, options, config, await previousInstanceRequest(url, options, config)).original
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
    for (const source of regex) {
      const pattern = compileExceptionPattern(source)
      if (pattern) patterns.push(pattern)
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

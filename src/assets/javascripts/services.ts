import { replaceSettings } from "./settings.ts"
import {
  effectiveRedirectType,
  exceptionUrl,
  matchesTarget,
  selectedFrontend,
  serviceTargets,
  staticDestination,
} from "./targets.ts"
import { findInstance, instancePath, instanceUrl } from "./utils.ts"
import utils from "./utils.ts"
import { configuredInstances, isRecord, serviceSettings } from "./types.ts"
import type { Config, InstanceSwitchRequest, RequestType, Settings } from "./types.ts"

const redditImageHost = /^(?:(?:external-)?preview|i)\.redd\.it$/

function regexArray(service: string, url: URL, config: Config, options?: Settings, frontend?: string) {
  const definition = config.services[service]
  const settings = options ? serviceSettings(options, service) : undefined
  return serviceTargets(service, definition, settings, frontend).some(({ target }) => matchesTarget(url, target))
}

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

async function rewrite(
  url: URL,
  originUrl: URL | null,
  frontend: string,
  randomInstance: string | undefined,
  type: RequestType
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
      for (const key in url.searchParams.keys()) if (key != "q") url.searchParams.delete(key)
      return `${randomInstance}/search.php${url.search}`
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
      if (url.pathname.startsWith("/channel")) {
        const reg = /\/channel\/(.*)\/?$/.exec(url.pathname)
        if (reg) {
          const id = reg[1]
          return `${randomInstance}/channel?id=${id}${url.search}`
        }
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
        let params = []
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
        let [, kind, dir1, dir2, name, ext] = media
        if (kind === "samples" || /^(jpe?g|png|bmp)$/.test(ext)) ext = "webp"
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
    case "libreTranslate":
      return `${randomInstance}/${url.search.replace("sl", "source").replace("tl", "target").replace("text", "q")}`
    case "osm": {
      if (originUrl && originUrl.host === "earth.google.com") return randomInstance

      const prefs: Record<string, string> = { layers: "mapnik" }

      let mapCentre = "#"
      const mapCentreData = utils.convertMapCentreGoogle(url)
      if (mapCentreData.zoom && mapCentreData.lon && mapCentreData.lat) {
        mapCentre = `#map=${mapCentreData.zoom}/${mapCentreData.lon}/${mapCentreData.lat}`
      }

      if (url.pathname.includes("/embed")) {
        // https://www.google.com/maps/embed/v1/place?key=AIzaSyD4iE2xVSpkLLOXoyqT-RuPwURN3ddScAI&q=Eiffel+Tower,Paris+France
        const query = utils.getQuery(url)
        let { coordinate, boundingbox } = await utils.addressToLatLng(query)
        if (coordinate && boundingbox) {
          prefs.bbox = boundingbox
          prefs.marker = coordinate
        }
        return `${randomInstance}/export/embed.html?${utils.prefsEncoded(prefs)}`
      }

      if (url.pathname.includes("/dir")) {
        if (url.searchParams.has("travelmode")) {
          const travelModes: Record<string, string> = {
            driving: "fossgis_osrm_car",
            walking: "fossgis_osrm_foot",
            bicycling: "fossgis_osrm_bike",
            transit: "fossgis_osrm_car", // not implemented on OSM, default to car.
          }
          prefs.engine = String(travelModes[url.searchParams.get("travelmode") ?? ""])
        }
        const regex1 = /\/dir\/([^@/]+)\/([^@/]+)\/@-?\d[0-9.]*,-?\d[0-9.]*,\d{1,2}[.z]/.exec(url.pathname)
        const regex2 = /\/dir\/([^@/]+)\//.exec(url.pathname)
        if (regex1) {
          // https://www.google.com/maps/dir/92+Rue+Moncey,+69003+Lyon,+France/M%C3%A9dip%C3%B4le+Lyon-Villeurbanne/@45.760254,4.8486298,13z?travelmode=bicycling
          const origin = (await utils.addressToLatLng(decodeURIComponent(regex1[1]))).coordinate ?? ""
          const destination = (await utils.addressToLatLng(decodeURIComponent(regex1[2]))).coordinate ?? ""
          prefs.route = `${origin};${destination}`
        } else if (regex2) {
          // https://www.google.com/maps/dir/92+Rue+Moncey,+69003+Lyon,+France/@45.760254,4.8486298,13z?travelmode=bicycling
          const origin = (await utils.addressToLatLng(decodeURIComponent(regex2[1]))).coordinate ?? ""
          prefs.route = `${origin};`
        } else {
          // https://www.google.com/maps/dir/?api=1&origin=Space+Needle+Seattle+WA&destination=Pike+Place+Market+Seattle+WA&travelmode=bicycling
          const origin = (await utils.addressToLatLng(url.searchParams.get("origin"))).coordinate ?? ""
          const destination = (await utils.addressToLatLng(url.searchParams.get("destination"))).coordinate ?? ""
          prefs.route = `${origin};${destination}`
        }
        return `${randomInstance}/directions?${utils.prefsEncoded(prefs)}${mapCentre}`
      }

      const place = /\/place\/(.*?)\//.exec(url.pathname)
      if (place) {
        // https://www.google.com/maps/place/H%C3%B4tel+de+Londres+Eiffel/@40.9845265,28.7081268,14z
        const query = place[1]
        return `${randomInstance}/search?query=${query}${mapCentre}`
      }

      if (url.searchParams.has("ll")) {
        // https://maps.google.com/?ll=38.882147,-76.99017
        const [mlat, mlon] = url.searchParams.get("ll")!.split(",")
        return `${randomInstance}/search?query=${mlat}%2C${mlon}`
      }

      if (url.searchParams.has("viewpoint")) {
        // https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=48.857832,2.295226&heading=-45&pitch=38&fov=80
        const [mlat, mlon] = url.searchParams.get("viewpoint")!.split(",")
        return `${randomInstance}/search?query=${mlat}%2C${mlon}`
      }

      const query = utils.getQuery(url)
      if (query)
        return `${randomInstance}/search?query=${encodeURIComponent(query)}${mapCentre}&${utils.prefsEncoded(prefs)}`
      return `${randomInstance}/${mapCentre}&${utils.prefsEncoded(prefs)}`
    }
    case "geo": {
      if (originUrl && originUrl.host === "earth.google.com") return null

      // Manejo especial para URLs de consent.google.com
      if (url.host.includes("consent.google.com") && url.searchParams.has("continue")) {
        const continueUrl = decodeURIComponent(url.searchParams.get("continue")!)
        try {
          const innerUrl = new URL(continueUrl)
          if (innerUrl.searchParams.has("q")) {
            const qParam = innerUrl.searchParams.get("q")
            const coordMatch = qParam?.match(/^(-?\d+\.?\d*),(-?\d+\.?\d*)/)
            if (coordMatch) {
              const [, lat, lon] = coordMatch
              return `geo:${lat},${lon}?z=15`
            }
          }
          if (innerUrl.searchParams.has("ll")) {
            const [lat, lon] = innerUrl.searchParams.get("ll")!.split(",")
            return `geo:${lat},${lon}?z=15`
          }
        } catch (e) {
          // Si no se puede parsear, continuar con la lógica normal
        }
      }

      let mapCentre = ""
      const mapCentreData = utils.convertMapCentre(url)
      if (mapCentreData.zoom && mapCentreData.lon && mapCentreData.lat) {
        mapCentre = `geo:${mapCentreData.lat},${mapCentreData.lon}?z=${mapCentreData.zoom}`
      }

      if (url.pathname.includes("/embed")) {
        const query = utils.getQuery(url)
        let { coordinate } = await utils.addressToLatLng(query)
        if (coordinate) {
          const [lat, lon] = coordinate.split(",")
          return `geo:${lat},${lon}?z=15`
        }
        return mapCentre || null
      }

      if (url.pathname.includes("/dir")) {
        const regex1 = /\/dir\/([^@/]+)\/([^@/]+)\/@-?\d[0-9.]*,-?\d[0-9.]*,\d{1,2}[.z]/.exec(url.pathname)
        const regex2 = /\/dir\/([^@/]+)\//.exec(url.pathname)
        if (regex1) {
          const origin = (await utils.addressToLatLng(decodeURIComponent(regex1[1]))).coordinate ?? ""
          if (origin) {
            const [lat, lon] = origin.split(",")
            return `geo:${lat},${lon}?z=15`
          }
        } else if (regex2) {
          const origin = (await utils.addressToLatLng(decodeURIComponent(regex2[1]))).coordinate ?? ""
          if (origin) {
            const [lat, lon] = origin.split(",")
            return `geo:${lat},${lon}?z=15`
          }
        } else {
          const origin = (await utils.addressToLatLng(url.searchParams.get("origin"))).coordinate ?? ""
          if (origin) {
            const [lat, lon] = origin.split(",")
            return `geo:${lat},${lon}?z=15`
          }
        }
        return mapCentre || null
      }

      const place = /\/place\/(.*?)\//.exec(url.pathname)
      if (place) {
        const query = place[1]
        const { coordinate } = await utils.addressToLatLng(decodeURIComponent(query))
        if (coordinate) {
          const [lat, lon] = coordinate.split(",")
          return `geo:${lat},${lon}?z=15`
        }
        return mapCentre || null
      }

      if (url.searchParams.has("ll")) {
        const [mlat, mlon] = url.searchParams.get("ll")!.split(",")
        return `geo:${mlat},${mlon}?z=15`
      }

      if (url.searchParams.has("viewpoint")) {
        const [mlat, mlon] = url.searchParams.get("viewpoint")!.split(",")
        return `geo:${mlat},${mlon}?z=15`
      }

      if (url.searchParams.has("q")) {
        const qParam = url.searchParams.get("q")
        const coordMatch = qParam?.match(/^(-?\d+\.?\d*),(-?\d+\.?\d*)/)
        if (coordMatch) {
          const [, lat, lon] = coordMatch
          return `geo:${lat},${lon}?z=15`
        }
      }

      return mapCentre || null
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
    case "troddit":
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
      let hostSplit = url.host.split(".")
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
    case "mikuInvidious":
      if (url.hostname == "bilibili.com" || url.hostname == "www.bilibili.com" || url.hostname == "b23.tv")
        return `${randomInstance}${url.pathname}${url.search}`
      if (url.hostname == "space.bilibili.com") return `${randomInstance}/space${url.pathname}${url.search}`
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
        const release = /^\/(.*)\/(.*)/.exec(url.pathname)
        if (release) {
          const [, type, name] = release
          return `${randomInstance}/release.php?artist=${artist}&type=${type}&name=${name}`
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
    }
    case "binternet":
      if (url.hostname == "i.pinimg.com") return `${randomInstance}/image_proxy.php?url=${encodeURIComponent(url.href)}`
      return `${randomInstance}${url.pathname}${url.search}`
    case "painterest":
      if (url.hostname == "i.pinimg.com") return `${randomInstance}/_/proxy?url=${encodeURIComponent(url.href)}`
      const regex = /^\/pin\/[^\/]+/.exec(url.pathname)
      if (regex) return `${randomInstance}${regex[0]}`
      return `${randomInstance}${url.pathname}${url.search}`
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
    case "vivid":
    case "typetype":
    case "typetypeMusic": {
      const vivid = frontend === "vivid"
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

      if (type == "sub_frame") url.searchParams.append("autoplay", "0")

      if (url.hostname == "youtu.be" || (url.hostname.endsWith("youtube.com") && url.pathname.startsWith("/live"))) {
        const watch = url.pathname.substring(url.pathname.lastIndexOf("/") + 1)
        return `${randomInstance}/watch?v=${watch}&${url.search.substring(1)}`
      }
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "freetubeMusic": {
      if (url.hostname == "youtu.be" || (url.hostname.endsWith("youtube.com") && url.pathname.startsWith("/live"))) {
        const watch = url.pathname.substring(url.pathname.lastIndexOf("/") + 1)
        return `freetube://youtube.com/watch?v=${watch}`
      }
      return "freetube://" + url.href
    }
    case "invidiousMusic": {
      if (url.hostname == "youtu.be" || (url.hostname.endsWith("youtube.com") && url.pathname.startsWith("/live"))) {
        const watch = url.pathname.substring(url.pathname.lastIndexOf("/") + 1)
        return `${randomInstance}/watch?v=${watch}`
      }
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "materialious": {
      url.searchParams.delete("si")
      if (url.hostname == "youtu.be" || (url.hostname.endsWith("youtube.com") && url.pathname.startsWith("/live"))) {
        const watch = url.pathname.substring(url.pathname.lastIndexOf("/") + 1)
        return `${randomInstance}/watch/${watch}${url.search}`
      }
      if (url.hostname.endsWith("youtube.com")) {
        if (url.pathname.startsWith("/watch")) {
          if (url.searchParams.has("v")) {
            const watch = url.searchParams.get("v")
            url.searchParams.delete("v")
            return `${randomInstance}/watch/${watch}${url.search}`
          }
          return `${randomInstance}/watch/${url.search}`
        }
        if (url.pathname.startsWith("/results")) {
          if (url.searchParams.has("search_query")) {
            const search = url.searchParams.get("search_query")
            url.searchParams.delete("search_query")
            return `${randomInstance}/search/${search}${url.search}`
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
      if (url.pathname == "/") return `${randomInstance}?kiosk?serviceId=1`
      if (url.pathname.match(/^\/[^\/]+(\/$|$)/)) return `${randomInstance}/channel?url=${encodeURIComponent(url.href)}`
      if (url.pathname.match(/^\/[^\/]+\/[^\/]+/)) return `${randomInstance}/stream?url=${encodeURIComponent(url.href)}`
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
    case "shitter":
    case "nitter": {
      const params = new URLSearchParams(url.search)

      params.delete("ref_src")
      params.delete("ref_url")
      params.delete("s") // type of device that shared the link
      params.delete("t") // some sort of tracking ID

      const queryString = params.toString()
      const search = queryString ? `?${queryString}` : ""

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
      if (url.host == "t.co") {
        if (url.pathname == "/") return randomInstance
        return `${randomInstance}/t.co${url.pathname}`
      }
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
    case "ultimateTab":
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
      const reg = /^\/(?:(?:(?:[^\/])?\/post)|t)\/([^\/])/.exec(url.pathname)
      if (reg) return `${randomInstance}/t/${reg[1]}${url.search}`
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "skunkyArt": {
      if (url.pathname.startsWith("/search")) return `${randomInstance}${url.pathname}${url.search}&type=all`

      const artReg = /^\/(.*?)\/art\/(.*)\/?/.exec(url.pathname)
      if (artReg) return `${randomInstance}/post/${artReg[1]}/${artReg[2]}${url.search}`

      const userReg = /^\/([^\/]+)$/.exec(url.pathname)
      if (userReg) return `${randomInstance}/group_user?q=${userReg[1]}&type=about`

      const galleryReg = /^\/(.*?)\/gallery(\/$|$)$/.exec(url.pathname)
      if (galleryReg) return `${randomInstance}/group_user?q=${galleryReg[1]}&type=gallery`

      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "ytifyMusic":
    case "ytify": {
      if (url.pathname.startsWith("/watch"))
        return `${randomInstance}/?s=${encodeURIComponent(String(url.searchParams.get("v")))}`

      const channelReg = /\/channel\/([^\/]+)/.exec(url.pathname)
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
      const match = url.pathname.match(/^\/([^\/?#]+)/)
      if (match) {
        return `${randomInstance}/account/${match[1]}${url.search}`
      }
      return `${randomInstance}${url.pathname}${url.search}`
    }
    case "duckDuckGoAiChat":
    case "protonLumo":
      return staticDestination(frontend)

    case "soundcloak":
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
    default:
      return `${randomInstance}${url.pathname}${url.search}`
  }
}

function planRedirect(
  url: URL,
  type: RequestType,
  documentUrl: URL | null,
  incognito: boolean | undefined,
  force: boolean,
  options: Settings,
  config: Config
) {
  if (!force && options.redirectOnlyInIncognito && !incognito) return
  for (const [service, definition] of Object.entries(config.services)) {
    const settings = serviceSettings(options, service)
    if (!settings || (!force && (!settings.enabled || (settings.redirectOnlyInIncognito && !incognito)))) continue
    const frontend = selectedFrontend(settings, type, definition)
    if (!regexArray(service, url, config, options, frontend)) continue
    const redirectType = effectiveRedirectType(definition, settings)
    if (
      type !== "main_frame" &&
      documentUrl &&
      redirectType === "sub_frame" &&
      regexArray(service, documentUrl, config, options, frontend)
    )
      return
    if (definition.embeddable && type !== redirectType && redirectType !== "both") {
      return settings.unsupportedUrls === "block" ? "CANCEL" : undefined
    }
    return { frontend, info: definition.frontends[frontend], localhost: settings.instance === "localhost" }
  }
}

function canRedirect(url: URL, options: Settings, config: Config) {
  const plan = planRedirect(url, "main_frame", null, false, true, options, config)
  return !!plan && plan !== "CANCEL"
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
  const instanceList = configuredInstances(options, frontend)
  let randomInstance: string | undefined
  if (instanceList) {
    if (info?.localhost && localhost) randomInstance = `http://${frontend}.localhost:8080`
    else if (!instanceList.length) {
      return `https://no-instance.libredirect.invalid?frontend=${encodeURIComponent(frontend)}&url=${encodeURIComponent(url.href)}`
    } else {
      randomInstance = utils.getRandomInstance(instanceList)
    }
    if (originUrl && instanceList.includes(originUrl.origin)) return type === "main_frame" ? "BYPASSTAB" : null
  }
  return rewrite(url, originUrl, frontend, randomInstance, type)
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

function findServiceFrontend(url: URL, options: Settings | undefined, config: Config, onlyService?: string) {
  for (const service of onlyService ? [onlyService] : Object.keys(config.services)) {
    if (!Object.hasOwn(config.services, service)) continue
    if (regexArray(service, url, config, options)) {
      return { service, frontend: null }
    } else {
      const selected = options && serviceSettings(options, service)?.frontend
      const frontends = Object.keys(config.services[service].frontends)
      if (selected && frontends.includes(selected)) {
        frontends.splice(frontends.indexOf(selected), 1)
        frontends.unshift(selected)
      }
      for (const frontend of frontends) {
        const instances = options ? (configuredInstances(options, frontend) ?? []) : []
        if (findInstance(url, instances)) {
          return { service, frontend }
        }
      }
    }
  }
}

async function switchInstance(url: URL, request: InstanceSwitchRequest = {}) {
  const [options, config] = await Promise.all([utils.getOptions(), utils.getConfig()])
  if (options) return instanceSwitchPlan(url, options, config, request)
}

function instanceSwitchPlan(
  url: URL,
  options: Settings,
  config: Config,
  { service: requestedService, frontend: requestedFrontend, previousInstance }: InstanceSwitchRequest = {},
  selection = findServiceFrontend(url, options, config, requestedService)
) {
  const service = requestedService ?? selection?.service
  if (!service || !Object.hasOwn(config.services, service)) return
  const frontend = requestedFrontend ?? selection?.frontend ?? serviceSettings(options, service)?.frontend
  if (!frontend || !Object.hasOwn(config.services[service].frontends, frontend)) return
  const instances = configuredInstances(options, frontend)
  if (!instances?.length) return
  const match = findInstance(url, instances)
  const previousPath = previousInstance && instancePath(url, previousInstance)
  const current = previousPath ? previousInstance : match && instances[match.index]
  const path = previousPath || match?.path
  if (!requestedService && path === undefined) return
  const candidates = [...new Set(instances)].filter(instance => instance !== current)
  if (candidates.length)
    return { frontend, current, candidates, suffix: `${path ?? url.pathname}${url.search}${url.hash}` }
}

async function reverse(url: URL): Promise<string | undefined> {
  const [options, config] = await Promise.all([utils.getOptions(), utils.getConfig()])
  if (options) return originalUrl(url, options, config)
}

function originalUrl(
  url: URL,
  options: Settings,
  config: Config,
  selection = findServiceFrontend(url, options, config)
) {
  for (const service in config.services) {
    const frontend =
      (selection?.service === service ? selection.frontend : undefined) ?? serviceSettings(options, service)?.frontend
    if (!frontend) continue
    const instances = configuredInstances(options, frontend)
    if (!instances) continue
    const path = findInstance(url, instances)?.path ?? instancePath(url, `http://${frontend}.localhost:8080`)
    if (path === undefined) continue
    url = new URL(url)
    url.pathname = path
    switch (service) {
      case "twitch":
        if (url.pathname.startsWith("/clip/")) {
          return `https://clips.twitch.tv${url.pathname.slice("/clip".length)}${url.search}${url.hash}`
        }
        return `${config.services[service].url}${url.pathname}${url.search}${url.hash}`
      case "youtube":
        if (frontend === "vivid") {
          const route = url.hash.startsWith("#/") ? url.hash.slice(1) : url.pathname + url.search
          return `${config.services.youtube.url}${route}`
        }
        if (frontend === "typetype" && url.pathname === "/search") {
          return `${config.services.youtube.url}/results?${new URLSearchParams({ search_query: url.searchParams.get("q") ?? "" })}`
        }
        return `${config.services.youtube.url}${url.pathname}${url.search}`
      case "youtubeMusic":
        if (frontend === "typetypeMusic") return `${config.services.youtubeMusic.url}${url.pathname}${url.search}`
        return
      case "reddit":
        if (frontend === "kddit" && url.pathname.startsWith("/proxy/")) {
          const original = URL.parse(url.pathname.slice("/proxy/".length) + url.search)
          if (original && redditImageHost.test(original.hostname) && ["http:", "https:"].includes(original.protocol)) {
            return original.href
          }
          return
        }
        return `${config.services.reddit.url}${url.pathname}${url.search}`
      case "spanishDict": {
        const examples = url.hash === "#examples" && url.pathname.startsWith("/translate/")
        const path = examples ? "/examples/" + url.pathname.slice("/translate/".length) : url.pathname
        return `${config.services.spanishDict.url}${path}${url.search}${examples ? "" : url.hash}`
      }
      case "imdb":
      case "imgur":
      case "tiktok":
      case "imdb":
      case "snopes":
      case "urbanDictionary":
      case "quora":
      case "twitter":
      case "medium":
      case "pinterest":
      case "instagram":
        return `${config.services[service].url}${url.pathname}${url.search}`
      case "tumblr": {
        const media = /^\/tblr\/media\/([^/]+)(\/.*)/.exec(url.pathname)
        if (media) return `https://${media[1]}.media.tumblr.com${media[2]}${url.search}`
        const asset = /^\/tblr\/(a|assets|static)(\/.*)/.exec(url.pathname)
        if (asset) return `https://${asset[1]}.tumblr.com${asset[2]}${url.search}`
        return `https://www.tumblr.com${url.pathname}${url.search}`
      }
      case "fandom": {
        let regex = url.pathname.match(/^\/([a-zA-Z0-9-]+)\/wiki\/(.*)/)
        if (regex) return `https://${regex[1]}.fandom.com/wiki/${regex[2]}`
        return
      }
      case "wikipedia": {
        const lang = url.searchParams.get("lang")
        if (lang != null) {
          return `https://${lang}.wikipedia.org${url.pathname}${url.search}${url.hash}`
        }
        return `https://wikipedia.org${url.pathname}${url.search}${url.hash}`
      }
      case "stackOverflow": {
        if (url.pathname.startsWith("/questions/")) {
          return `https://stackoverflow.com${url.pathname}${url.search}`
        }
        if (url.pathname.startsWith("/exchange/")) {
          const regex = /\/exchange\/(.*?)(\/.*)/.exec(url.pathname)
          if (regex) {
            if (regex[1].includes(".")) {
              return `https://${regex[1]}${regex[2]}`
            } else {
              return `https://${regex[1]}.stackexchange.com${regex[2]}`
            }
          }
        }
        return
      }
      case "gelbooru": {
        if (frontend != "gelbooru-go") return
        const base = `${config.services[service].url}/index.php`
        const post = /^\/post\/(\d+)/.exec(url.pathname)
        if (post) return `${base}?page=post&s=view&id=${post[1]}`
        const wikiId = parseInt(url.searchParams.get("id") ?? "", 10)
        if (url.pathname == "/wiki" && wikiId > 0) return `${base}?page=wiki&s=view&id=${wikiId}`
        const wiki = /^\/wiki\/(.+)/.exec(url.pathname)
        if (wiki) {
          try {
            return `${base}?page=wiki&s=list&search=${encodeURIComponent(decodeURIComponent(wiki[1]))}`
          } catch {
            return config.services[service].url
          }
        }
        if (url.pathname.startsWith("/proxy")) {
          try {
            const media = new URL(url.searchParams.get("url") ?? "")
            if (/(^|\.)gelbooru\.com$/.test(media.hostname)) return media.href
          } catch {}
          return config.services[service].url
        }
        if (url.pathname == "/") {
          const tags = url.searchParams.get("tags")?.trim()
          const terms = []
          if (tags && tags !== "all") terms.push(tags)
          const ratings = [...new Set(url.searchParams.getAll("rating"))]
          if (ratings.length === 1) terms.push(`rating:${ratings[0]}`)
          else if (ratings.length > 1) {
            // Gelbooru combines tags with AND; exclude the unselected ratings.
            for (const rating of ["general", "sensitive", "questionable", "explicit"]) {
              if (!ratings.includes(rating)) terms.push(`-rating:${rating}`)
            }
          }
          const sort = url.searchParams.get("sort")
          if (sort) terms.push(`sort:${sort}`)
          const pid = parseInt(url.searchParams.get("pid") ?? "", 10)
          // Converting page would require the instance's configured page size.
          const offset = pid > 0 ? `&pid=${pid}` : ""
          return `${base}?page=post&s=list&tags=${encodeURIComponent(terms.join(" ") || "all")}${offset}`
        }
        return config.services[service].url
      }
      case "tekstowo":
        return `${config.services[service].url}/${url.search.slice(1)}`
      case "goodreads":
        return `https://goodreads.com${url.pathname}${url.search}`
      case "soundcloud":
        if (frontend == "soundcloak") {
          if (url.pathname.includes("/_/")) {
            // soundcloak-specific pages
            return `${config.services[service].url}${url.pathname.split("/_/")[0]}`
          }

          if (url.pathname == "/search") {
            let type = url.searchParams.get("type")
            switch (type) {
              case "playlists":
                type = "sets"
                break
              case "tracks":
                type = "sounds"
                break
              case "users":
                type = "people"
                break
              default:
                type = ""
            }

            url.searchParams.delete("type")
            if (!type) {
              return `${config.services[service].url}/search?${url.searchParams.toString()}`
            } else {
              return `${config.services[service].url}/search/${type}?${url.searchParams.toString()}`
            }
          }

          return `${config.services[service].url}${url.pathname}`
        }
      case "coub": {
        let path = url.pathname
        if (path.startsWith("/account/")) {
          path = "/" + path.slice(9)
        } else if (path.startsWith("/tag/") || path === "/tag") {
          path = "/tags" + path.slice(4)
        } else if (path === "/search") {
          const query = url.searchParams.get("query")
          if (query !== null) {
            url.searchParams.delete("query")
            url.searchParams.set("q", query)
          }
        }
        return `${config.services[service].url}${path}${url.search}`
      }
      default:
        return
    }
  }
  return
}

function tabActions(url: URL, options: Settings, config: Config) {
  const selection = findServiceFrontend(url, options, config)
  return {
    canSwitch: !!instanceSwitchPlan(url, options, config, {}, selection),
    original: originalUrl(url, options, config, selection),
    selection,
  }
}

const defaultInstances = {
  vivid: ["https://vivid.errexe.xyz"],
  typetype: ["https://watch.typetype.video"],
  typetypeMusic: ["https://watch.typetype.video"],
  kddit: ["https://kddit.kalli.st"],
  sdict: ["https://sdict.sloria.fun"],
  materialious: ["https://app.materialio.us"],
  viewtube: ["https://viewtube.io"],
  piped: ["https://pipedapi-libre.kavin.rocks"],
  pipedMaterial: ["https://piped-material.xn--17b.net"],
  cloudtube: ["https://tube.cadence.moe"],
  lightTube: ["https://tube.kuylar.dev"],
  poketube: ["https://poketube.fun"],
  proxiTok: ["https://proxitok.pabloferreiro.es"],
  offtiktok: ["https://www.offtiktok.com"],
  redlib: ["https://safereddit.com"],
  eddrit: ["https://eddrit.com"],
  troddit: ["https://www.troddit.com"],
  scribe: ["https://scribe.rip"],
  libMedium: ["https://md.vern.cc"],
  small: ["https://small.bloat.cat"],
  freedium: ["https://freedium.cfd"],
  quetre: ["https://quetre.iket.me"],
  libremdb: ["https://libremdb.iket.me"],
  simplyTranslate: ["https://simplytranslate.org"],
  translite: ["https://tl.bloat.cat"],
  rens: ["https://ren.maid.zone"],
  mozhi: ["https://mozhi.aryak.me"],
  searxng: ["https://nyc1.sx.ggtyler.dev"],
  "4get": ["https://4get.ca"],
  websurfx: ["https://alamin655-spacex.hf.space"],
  degoog: ["https://degoog.org"],
  rimgo: ["https://rimgo.vern.cc"],
  hyperpipe: ["https://hyperpipe.surge.sh"],
  osm: ["https://www.openstreetmap.org"],
  breezeWiki: ["https://breezewiki.com"],
  neuters: ["https://neuters.de"],
  dumb: ["https://dm.vern.cc"],
  intellectual: ["https://intellectual.insprill.net"],
  ruralDictionary: ["https://rd.vern.cc"],
  anonymousOverflow: ["https://overflow.hostux.net"],
  suds: ["https://sd.vern.cc"],
  unfunny: ["https://uf.vern.cc"],
  soprano: ["https://sp.vern.cc"],
  mezzo: ["https://tenor.fsky.io"],
  meme: ["https://mm.vern.cc"],
  waybackClassic: ["https://wayback-classic.net"],
  tent: ["https://tent.sny.sh"],
  binternet: ["https://bn.bloat.cat"],
  painterest: ["https://pt.bloat.cat"],
  pinless: ["https://pinterest.bunk.im"],
  pixivFe: ["https://pixiv.perennialte.ch"],
  liteXiv: ["https://litexiv.465321.best", "https://litexiv.bloat.cat"],
  pixivViewer: ["https://pixiv.pictures"],
  vixipy: ["https://vx.maid.zone"],
  indestructables: ["https://indestructables.private.coffee"],
  destructables: ["https://ds.vern.cc"],
  structables: ["https://structables.private.coffee"],
  safetwitch: ["https://safetwitch.drgns.space"],
  twineo: ["https://twineo.exozy.me"],
  kittygram: ["https://kittygram.irelephant.net"],
  proxigram: ["https://ig.opnxng.com"],
  tuboYoutube: ["https://tubo.media"],
  tuboSoundcloud: ["https://tubo.media"],
  tekstoLibre: ["https://davilarek.github.io/TekstoLibre"],
  skyview: ["https://skyview.social"],
  skylib: ["https://skylib.coffee"],
  priviblur: ["https://pb.bloat.cat"],
  nitter: ["https://nitter.privacydev.net"],
  shitter: ["https://shitter.thepixora.com"],
  pasted: ["https://pasted.drakeerv.com"],
  pasty: ["https://pasty.lus.pm"],
  freetar: ["https://freetar.de"],
  ultimateTab: ["https://ultimate-tab.com"],
  ratAintTieba: ["https://ti.opnxng.com"],
  shoelace: ["https://shoelace.mint.lgbt"],
  skunkyArt: ["https://skunky.bloat.cat"],
  ytify: ["https://ytify.pp.ua"],
  ytifyMusic: ["https://ytify.pp.ua"],
  nerdsForNerds: ["https://nn.vern.cc"],
  ducksForDucks: ["https://ducksforducks.private.coffee"],
  koub: ["https://koub.bloat.cat"],
  soundcloak: ["https://soundcloak.fly.dev"],
  gocook: ["https://cook.adminforge.de"],
  wikimore: ["https://wikimore.private.coffee"],
  wikiviewer: ["https://wiki.chatoyer.de"],
  libreTranslate: ["https://libretranslate.com"],
  cryptPad: ["https://cryptpad.org"],
  phantom: ["https://phantom.kuuro.net"],
  "gelbooru-go": ["https://gel.bloat.cat", "https://gel.nadeko.net"],
  booruview: ["https://booruview.com"],
}

async function getDefaults(): Promise<Settings> {
  const config = await utils.getConfig()
  const options: Settings = {
    exceptions: { url: [], regex: [] },
    theme: "detect",
    popupServices: ["youtube", "tiktok", "imgur", "reddit", "quora", "translate", "googleLens", "maps"],
    fetchInstances: "github",
    redirectOnlyInIncognito: false,
  }
  for (const [service, definition] of Object.entries(config.services)) {
    options[service] = { ...definition.options }
    for (const [frontend, metadata] of Object.entries(definition.frontends)) {
      if (metadata.instanceList) options[frontend] = []
    }
  }
  return { ...options, ...defaultInstances }
}

async function initDefaults() {
  await replaceSettings(await getDefaults(), true)
}

async function processUpdate(importedOptions?: unknown, beforeSave?: (settings: Settings) => Promise<void>) {
  const [config, defaults, storedOptions] = await Promise.all([utils.getConfig(), getDefaults(), utils.getOptions()])
  const importing = importedOptions !== undefined
  const previous = isRecord(importedOptions) ? importedOptions : (storedOptions ?? {})
  const options = { ...defaults }
  if (importing && (!isRecord(importedOptions) || !Object.keys(defaults).some(key => Object.hasOwn(previous, key)))) {
    throw new Error("No recognized LibRedirect settings.")
  }

  function invalid(field: string) {
    if (importing) throw new Error(`Invalid value for ${field}.`)
  }

  for (const [name, value] of Object.entries(defaults)) {
    if (!Object.hasOwn(previous, name) || isRecord(value)) continue
    const incoming = previous[name]
    if (Array.isArray(value)) {
      if (!Array.isArray(incoming)) {
        invalid(name)
        continue
      }
      const entries = new Set<string>()
      for (const item of incoming) {
        if (typeof item !== "string") {
          invalid(name)
        } else if (name === "popupServices") {
          if (Object.hasOwn(config.services, item)) entries.add(item)
        } else {
          const url = instanceUrl(item)
          if (url) entries.add(url.href.replace(/\/+$/, ""))
          else invalid(name)
        }
      }
      options[name] = [...entries]
    } else if (
      (name === "theme" && (incoming === "detect" || incoming === "dark" || incoming === "light")) ||
      (name === "fetchInstances" && (incoming === "github" || incoming === "codeberg" || incoming === "disable")) ||
      (typeof value === "boolean" && typeof incoming === "boolean")
    ) {
      options[name] = incoming
    } else {
      invalid(name)
    }
  }

  for (const [name, service] of Object.entries(config.services)) {
    if (!Object.hasOwn(previous, name)) continue
    const settings = previous[name]
    if (!isRecord(settings)) {
      invalid(name)
      continue
    }
    const merged: Record<string, unknown> = { ...service.options }
    if (name === "twitter") merged.disableTwimg = false
    for (const [key, defaultValue] of Object.entries(merged)) {
      if (!Object.hasOwn(settings, key)) continue
      const value = settings[key]
      let valid = false
      switch (key) {
        case "frontend":
        case "embedFrontend":
          valid = typeof value === "string" && Object.hasOwn(service.frontends, value)
          break
        case "redirectType":
          valid = value === "main_frame" || value === "sub_frame" || value === "both"
          break
        case "unsupportedUrls":
          valid = value === "bypass" || value === "block"
          break
        case "instance":
          valid = value === "public" || value === "localhost"
          break
        default:
          valid = typeof defaultValue === "boolean" && typeof value === "boolean"
      }
      if (valid) merged[key] = value
      else invalid(`${name}.${key}`)
    }
    options[name] = merged
  }
  if (Object.hasOwn(previous, "exceptions") && !isRecord(previous.exceptions)) invalid("exceptions")
  if (isRecord(previous.exceptions)) {
    for (const category of ["url", "regex"] as const) {
      if (!Object.hasOwn(previous.exceptions, category)) continue
      const entries = previous.exceptions[category]
      if (!Array.isArray(entries)) {
        invalid(`exceptions.${category}`)
        continue
      }
      options.exceptions[category] = entries.filter(item => {
        if (typeof item === "string") {
          if (category === "url") {
            if (exceptionUrl(item)) return true
          } else {
            try {
              new RegExp(item)
              return true
            } catch {}
          }
        }
        invalid(`exceptions.${category}`)
        return false
      })
    }
  }
  await beforeSave?.(options)
  await replaceSettings(options)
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

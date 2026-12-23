import {
  domainMatches,
  effectiveRedirectType,
  matchesTargets,
  pinterestMediaPaths,
  quoraLanguage,
  redditImageHost,
  selectedFrontend,
  serviceTargets,
  stackExchangePostPath,
  tenorMediaHost,
  twitterImageHost,
} from "./targets.ts"
import { configuredInstances, serviceSettings } from "./types.ts"
import type { Config, InstanceSwitchRequest, PreviousInstance, RequestType, Settings } from "./types.ts"
import { removedInstances } from "./settings.ts"
import utils, { findInstance, instancePath } from "./utils.ts"

// These frontends keep the original URL in a query parameter instead of the path.
const embeddedUrlFrontends = new Set(["skyview", "tuboSoundcloud", "tuboYoutube"])
const tuboServiceByFrontend = { tuboYoutube: "youtube", tuboSoundcloud: "soundcloud" } as const

function webUrl(value: string) {
  const url = URL.parse(value)
  if (url && (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) return url
}

function originalTwitterImage(proxy: URL) {
  let image = proxy.pathname.slice("/pic/".length)
  const originalSize = image.startsWith("orig/")
  if (originalSize) image = image.slice("orig/".length)
  if (!image) return
  try {
    if (image.startsWith("enc/")) {
      const bytes = atob(image.slice("enc/".length).replaceAll("-", "+").replaceAll("_", "/"))
      image = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes, char => char.charCodeAt(0)))
    } else {
      image = decodeURIComponent(image)
    }
  } catch {
    return
  }

  const origin = `https://${twitterImageHost}`
  const source = image.startsWith(`${twitterImageHost}/`) ? `https://${image}` : URL.parse(image, origin)?.href
  const media = source && webUrl(source)
  if (!media || media.hostname !== twitterImageHost || media.port || media.pathname === "/") return
  if (!media.search) media.search = proxy.search
  if (originalSize) media.searchParams.set("name", "orig")
  if (!media.hash) media.hash = proxy.hash
  return media.href
}

export function soundCloudWidgetTarget(url: URL) {
  const track = webUrl(url.searchParams.get("url") ?? "")
  if (!track || track.port) return
  const valid =
    track.hostname === "api.soundcloud.com"
      ? /^\/(?:tracks|playlists)\/\d+\/?$/.test(track.pathname)
      : track.hostname === "soundcloud.com" && /^\/[^/]+\/[^/]+\/?$/.test(track.pathname)
  if (valid) return `${track.origin}${track.pathname}`
}

function tuboSourceService(url: URL, path: string, config: Config) {
  if (path === "/kiosk" && url.searchParams.get("serviceId") === "1") return "soundcloud"
  if (!/^\/(?:channel|stream)\/?$/.test(path)) return
  const source = URL.parse(url.searchParams.get("url") ?? "")
  if (!source || source.username || source.password) return
  if (regexArray("youtube", source, config)) return "youtube"
  if (regexArray("soundcloud", source, config)) return "soundcloud"
}

function matchesTuboService(url: URL, path: string, frontend: string, config: Config) {
  if (frontend !== "tuboYoutube" && frontend !== "tuboSoundcloud") return true
  const service = tuboSourceService(url, path, config)
  return !service || service === tuboServiceByFrontend[frontend]
}

function embeddedOriginalUrl(url: URL, frontend: string, config: Config) {
  if (frontend === "tuboSoundcloud" && url.pathname === "/kiosk" && url.searchParams.get("serviceId") === "1") {
    return config.services.soundcloud.url
  }
  const embedded = URL.parse(url.searchParams.get("url") ?? "")
  if (!embedded || embedded.username || embedded.password) return
  if (frontend === "skyview") return regexArray("bluesky", embedded, config) ? embedded.href : undefined
  if (!/^\/(?:channel|stream)\/?$/.test(url.pathname)) return
  // Both Tubo frontends share the same instance and route format.
  if (regexArray("youtube", embedded, config) || regexArray("soundcloud", embedded, config)) return embedded.href
}

function localhostInstance(options: Settings | undefined, config: Config, service: string, frontend: string) {
  const settings = options && serviceSettings(options, service)
  if (
    settings?.instance === "localhost" &&
    settings.frontend === frontend &&
    config.services[service].frontends[frontend]?.localhost
  ) {
    return `http://${frontend}.localhost:8080`
  }
}

export function regexArray(service: string, url: URL, config: Config, options?: Settings, frontend?: string) {
  const definition = config.services[service]
  const settings = options ? serviceSettings(options, service) : undefined
  return matchesTargets(serviceTargets(service, definition, settings, frontend), url.href, url.hostname)
}

export function planRedirect(
  url: URL,
  type: RequestType,
  documentUrl: URL | null,
  incognito: boolean | undefined,
  force: boolean,
  options: Settings,
  config: Config
) {
  if (!force && options.redirectOnlyInIncognito && !incognito) return
  const { href, hostname } = url
  for (const service of Object.keys(config.services)) {
    const definition = config.services[service]
    if (definition.mainFrameOnly && type !== "main_frame") continue
    const settings = serviceSettings(options, service)
    if (!settings || (!force && (!settings.enabled || (settings.redirectOnlyInIncognito && !incognito)))) continue
    const frontend = selectedFrontend(settings, type, definition)
    const targets = serviceTargets(service, definition, settings, frontend)
    if (!matchesTargets(targets, href, hostname)) continue
    const redirectType = effectiveRedirectType(definition, settings)
    if (
      type !== "main_frame" &&
      documentUrl &&
      redirectType === "sub_frame" &&
      matchesTargets(targets, documentUrl.href, documentUrl.hostname)
    )
      return
    if (definition.embeddable && type !== redirectType && redirectType !== "both") {
      return settings.unsupportedUrls === "block" ? "CANCEL" : undefined
    }
    return {
      service,
      frontend,
      info: definition.frontends[frontend],
      localhost: settings.instance === "localhost",
      redirectType,
    }
  }
}

export function canRedirect(url: URL, options: Settings, config: Config) {
  const plan = planRedirect(url, "main_frame", null, false, true, options, config)
  return !!plan && plan !== "CANCEL"
}

export function canChooseRedirectInstance(plan: ReturnType<typeof planRedirect>) {
  return !!(
    plan &&
    plan !== "CANCEL" &&
    plan.info?.instanceList &&
    !plan.info.fixedInstance &&
    !(plan.info.localhost && plan.localhost)
  )
}

export function findServiceFrontend(url: URL, options: Settings | undefined, config: Config, onlyService?: string) {
  if (onlyService && !Object.hasOwn(config.services, onlyService)) return
  const services = onlyService ? [onlyService] : Object.keys(config.services)
  const { href, hostname } = url
  // An original URL has priority over every configured frontend match.
  for (const service of services) {
    if (matchesTargets(serviceTargets(service, config.services[service]), href, hostname))
      return { service, frontend: null }
  }

  let best: { service: string; frontend: string; pathLength: number } | undefined
  for (const service of services) {
    const selected = options && serviceSettings(options, service)?.frontend
    for (const frontend of Object.keys(config.services[service].frontends)) {
      const path = frontendPath(url, options, config, service, frontend)
      if (path === undefined || !matchesTuboService(url, path, frontend, config)) continue
      if (
        !best ||
        path.length < best.pathLength ||
        (path.length === best.pathLength && best.service === service && frontend === selected)
      ) {
        best = { service, frontend, pathLength: path.length }
      }
    }
    if (best?.pathLength === 1) break
  }
  if (best) return { service: best.service, frontend: best.frontend }
}

function frontendPath(url: URL, options: Settings | undefined, config: Config, service: string, frontend: string) {
  const fixed = config.services[service].frontends[frontend].fixedInstance
  if (fixed) return instancePath(url, fixed)
  const instances = options && configuredInstances(options, frontend)
  const configured = instances && findInstance(url, instances)?.path
  const local = localhostInstance(options, config, service, frontend)
  const localPath = local && instancePath(url, local)
  return localPath !== undefined && (configured === undefined || localPath.length < configured.length)
    ? localPath
    : configured
}

export function instanceSwitchPlan(
  url: URL,
  options: Settings,
  config: Config,
  { service: requestedService, frontend: requestedFrontend, previousInstance }: InstanceSwitchRequest = {},
  selection = findServiceFrontend(url, options, config, requestedService),
  additionalCandidate?: string
) {
  const service = requestedService ?? selection?.service
  if (!service || !Object.hasOwn(config.services, service)) return
  const frontend = requestedFrontend ?? selection?.frontend ?? serviceSettings(options, service)?.frontend
  if (!frontend || !Object.hasOwn(config.services[service].frontends, frontend)) return
  const instances = configuredInstances(options, frontend) ?? []
  const match = findInstance(url, instances)
  const local = localhostInstance(options, config, service, frontend)
  const previous = previousInstance ?? local
  const previousPath = previous && instancePath(url, previous)
  const usePrevious = previousPath !== undefined && (!match || previousPath.length < match.path.length)
  const current = usePrevious ? previous : match && instances[match.index]
  const path = usePrevious ? previousPath : match?.path
  if (path === undefined) return
  const candidates = new Set(instances)
  if (additionalCandidate) candidates.add(additionalCandidate)
  if (current) candidates.delete(current)
  if (candidates.size)
    return { frontend, current, candidates: [...candidates], suffix: `${path}${url.search}${url.hash}` }
}

function knownInstanceSwitchRequest(
  url: URL,
  options: Settings,
  config: Config,
  removed: Record<string, string[]>,
  directory: ReadonlyMap<string, readonly string[]> | undefined,
  pathLimit: number
) {
  let match: PreviousInstance | undefined
  for (const [service, definition] of Object.entries(config.services)) {
    for (const frontend of Object.keys(definition.frontends)) {
      const listed = configuredInstances(options, frontend)?.length ? directory?.get(frontend) : undefined
      for (const previousInstance of [...(removed[frontend] ?? []), ...(listed ?? [])]) {
        const path = instancePath(url, previousInstance)
        if (path && path.length < pathLimit && matchesTuboService(url, path, frontend, config)) {
          match = { service, frontend, previousInstance }
          pathLimit = path.length
        }
      }
    }
  }
  return match
}

function previousPathLimit(
  url: URL,
  settings: Settings,
  config: Config,
  selection: ReturnType<typeof findServiceFrontend>
) {
  if (!selection) return Infinity
  const { service, frontend } = selection
  if (!frontend || config.services[service].frontends[frontend].fixedInstance) return 0
  return frontendPath(url, settings, config, service, frontend)?.length ?? Infinity
}

export async function previousInstanceRequest(url: URL, settings: Settings, config: Config) {
  if (url.protocol !== "http:" && url.protocol !== "https:") return
  const selection = findServiceFrontend(url, settings, config)
  const pathLimit = previousPathLimit(url, settings, config, selection)
  if (pathLimit <= 1) return
  // A broad configured base can cover a narrower, previously saved base.
  // Only local removal history can override a configured match.
  const [removed, cached] = await Promise.all([
    removedInstances(url.origin),
    selection ? undefined : utils.getCachedInstancesForOrigin(settings.fetchInstances, url.origin),
  ])
  return knownInstanceSwitchRequest(url, settings, config, removed, cached, pathLimit)
}

export function originalUrl(
  url: URL,
  options: Settings,
  config: Config,
  selection = findServiceFrontend(url, options, config),
  previousPath?: string
) {
  const service = selection?.service
  const frontend = selection?.frontend
  if (!service || !frontend) return
  const definition = config.services[service]
  const path = previousPath ?? frontendPath(url, options, config, service, frontend)
  if (path === undefined) return
  if (definition.frontends[frontend].fixedInstance) {
    // Map coordinates are shared by multiple source sites.
    if (service === "maps") return
    const original = new URL(definition.url)
    original.pathname = path
    original.search = url.search
    original.hash = url.hash
    if (regexArray(service, original, config, options, frontend)) return original.href
    return
  }
  url = new URL(url)
  url.pathname = path
  if (embeddedUrlFrontends.has(frontend)) return embeddedOriginalUrl(url, frontend, config)
  if (frontend === "ytify" || frontend === "ytifyMusic") {
    const params = url.searchParams
    if (path === "/") {
      const video = params.get("s")
      if (video !== null) return /^[\w-]{11}$/.test(video) ? `${definition.url}/watch?v=${video}` : undefined
    } else if (path === "/list" || path === "/list/") {
      const playlist = params.get("playlists")
      const channel = params.get("channel")
      if (playlist && !channel && /^[\w-]+$/.test(playlist)) return `${definition.url}/playlist?list=${playlist}`
      if (channel && !playlist && /^[\w-]+$/.test(channel)) return `${definition.url}/channel/${channel}`
      return
    }
  }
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
      if (frontend === "typetype") {
        if (url.pathname === "/search") {
          return `${config.services.youtube.url}/results?${new URLSearchParams({ search_query: url.searchParams.get("q") ?? "" })}`
        }
        if (url.pathname.startsWith("/channel/@")) {
          return `${config.services.youtube.url}${url.pathname.slice("/channel".length)}${url.search}${url.hash}`
        }
      }
      if (frontend === "poketube" && (url.pathname === "/channel" || url.pathname === "/channel/")) {
        const id = url.searchParams.get("id")
        if (!id || !/^[\w-]+$/.test(id)) return
        url.searchParams.delete("id")
        return `${config.services.youtube.url}/channel/${id}${url.search}${url.hash}`
      }
      if (frontend === "materialious") {
        const route = /^\/(watch|search)\/([^/]+)\/?$/.exec(url.pathname)
        if (route) {
          const [, kind, value] = route
          try {
            const params = new URLSearchParams(url.search)
            params.set(kind === "watch" ? "v" : "search_query", decodeURIComponent(value))
            return `${config.services.youtube.url}/${kind === "watch" ? "watch" : "results"}?${params}${url.hash}`
          } catch {
            return
          }
        }
      }
      return `${config.services.youtube.url}${url.pathname}${url.search}`
    case "youtubeMusic":
      if (frontend === "vividMusic" && url.hash.startsWith("#/")) {
        const route = URL.parse(url.hash.slice(1), config.services.youtubeMusic.url)
        if (route?.origin === new URL(config.services.youtubeMusic.url).origin) return route.href
      }
      if (frontend === "typetypeMusic" || frontend === "invidiousMusic") {
        return `${definition.url}${url.pathname}${url.search}${url.hash}`
      }
      return
    case "reddit":
      if (frontend === "redlib" || frontend === "libreddit" || frontend === "downdoot") {
        const media = /^\/(img|preview\/pre|preview\/external-pre)(\/.+)$/.exec(url.pathname)
        if (media) {
          const subdomain = media[1] === "img" ? "i" : media[1] === "preview/pre" ? "preview" : "external-preview"
          return `https://${subdomain}.redd.it${media[2]}${url.search}${url.hash}`
        }
      }
      if (frontend === "kddit" && url.pathname.startsWith("/proxy/")) {
        const original = webUrl(url.pathname.slice("/proxy/".length) + url.search + url.hash)
        if (original && !original.port && redditImageHost.test(original.hostname)) {
          return original.href
        }
        return
      }
      if (frontend === "teddit" && url.searchParams.has("teddit_proxy")) {
        const host = url.searchParams.get("teddit_proxy") ?? ""
        if (!redditImageHost.test(host)) return
        const query = url.search
          .slice(1)
          .split("&")
          .filter(part => !new URLSearchParams(part).has("teddit_proxy"))
          .join("&")
        return `https://${host}${url.pathname}${query ? "?" + query : ""}${url.hash}`
      }
      return `${config.services.reddit.url}${url.pathname}${url.search}${url.hash}`
    case "github": {
      const proxy = /^\/(gist|raw)(\/[^/]+\/[^/]+.*)$/.exec(url.pathname)
      const host =
        proxy?.[1] === "gist"
          ? "https://gist.github.com"
          : proxy?.[1] === "raw"
            ? "https://raw.githubusercontent.com"
            : config.services.github.url
      return `${host}${proxy?.[2] ?? url.pathname}${url.search}${url.hash}`
    }
    case "spanishDict": {
      const examples = url.hash === "#examples" && url.pathname.startsWith("/translate/")
      const path = examples ? "/examples/" + url.pathname.slice("/translate/".length) : url.pathname
      return `${config.services.spanishDict.url}${path}${url.search}${examples ? "" : url.hash}`
    }
    case "imdb":
    case "imgur":
    case "tiktok":
    case "snopes":
    case "urbanDictionary":
    case "medium":
    case "instagram":
      return `${config.services[service].url}${url.pathname}${url.search}`
    case "tenor": {
      let media: URL | undefined
      if (frontend === "soprano" && url.pathname === "/proxy") {
        media = webUrl(url.searchParams.get("url") ?? "")
      } else if (frontend === "mezzo" && url.pathname.startsWith("/media/")) {
        const source = /^\/media\/([^/]+\/.+)$/.exec(url.pathname)?.[1]
        if (source) media = webUrl(`https://${source}${url.search}${url.hash}`)
      } else {
        return `${definition.url}${url.pathname}${url.search}${url.hash}`
      }
      if (media && !media.port && tenorMediaHost.test(media.hostname)) return media.href
      return
    }
    case "twitter": {
      const nitter = frontend === "nitter" || frontend === "shitter"
      if (nitter && url.pathname.startsWith("/pic/")) return originalTwitterImage(url)
      if (nitter && url.pathname === "/embed/Tweet.html") {
        return `https://platform.twitter.com${url.pathname}${url.search}${url.hash}`
      }
      const hash = nitter && url.hash === "#m" ? "" : url.hash
      return `${definition.url}${url.pathname}${url.search}${hash}`
    }
    case "pinterest": {
      if (url.pathname === pinterestMediaPaths[frontend]) {
        const media = webUrl(url.searchParams.get("url") ?? "")
        if (media?.hostname === "i.pinimg.com" && !media.port) return media.href
        return
      }
      return `${config.services.pinterest.url}${url.pathname}${url.search}`
    }
    case "quora": {
      const original = new URL(config.services.quora.url)
      const language = url.searchParams.get("lang")
      if (language && quoraLanguage.test(language)) {
        original.hostname = `${language}.${original.hostname}`
        url.searchParams.delete("lang")
      }
      original.pathname = url.pathname
      original.search = url.search
      original.hash = url.hash
      return original.href
    }
    case "tumblr": {
      const media = /^\/tblr\/media\/([^/]+)(\/.*)/.exec(url.pathname)
      if (media) return `https://${media[1]}.media.tumblr.com${media[2]}${url.search}`
      const asset = /^\/tblr\/(a|assets|static)(\/.*)/.exec(url.pathname)
      if (asset) return `https://${asset[1]}.tumblr.com${asset[2]}${url.search}`
      return `https://www.tumblr.com${url.pathname}${url.search}`
    }
    case "fandom": {
      const search = /^(?:\/([a-z\d-]+))?\/search\/?$/i.exec(url.pathname)
      if (search && url.searchParams.has("q")) {
        const query = new URLSearchParams(url.search)
        query.set("query", query.get("q") ?? "")
        query.delete("q")
        return `https://${search[1] ?? "www"}.fandom.com/wiki/Special:Search?${query}${url.hash}`
      }
      const article = /^\/([a-z\d-]+)\/wiki\/(.*)$/i.exec(url.pathname)
      if (article) return `https://${article[1]}.fandom.com/wiki/${article[2]}${url.search}${url.hash}`
      return
    }
    case "wikipedia": {
      if (frontend === "wikimore") {
        const article = /^\/([^/]+)(\/.*)$/.exec(url.pathname)
        if (article && domainMatches(article[1], "wikipedia.org")) {
          const original = URL.parse(`https://${article[1]}${article[2]}${url.search}${url.hash}`)
          if (original && regexArray(service, original, config)) return original.href
        }
      }
      const lang = url.searchParams.get("lang")
      const hasLanguage = lang && lang.length <= 63 && /^[a-z\d]+(?:-[a-z\d]+)*$/i.test(lang)
      const language = hasLanguage ? `${lang}.` : ""
      const mobile = frontend === "wikiless" && url.searchParams.get("mobileaction") === "toggle_view_mobile"
      if (frontend === "wikiless" && hasLanguage) url.searchParams.delete("lang")
      if (mobile) url.searchParams.delete("mobileaction")
      return `https://${language}${mobile ? "m." : ""}wikipedia.org${url.pathname}${url.search}${url.hash}`
    }
    case "stackOverflow": {
      if (stackExchangePostPath.test(url.pathname)) {
        return `https://stackoverflow.com${url.pathname}${url.search}${url.hash}`
      }
      const exchange = /^\/exchange\/([a-z\d.-]+)(\/.*)$/i.exec(url.pathname)
      if (!exchange) return
      const [, site, path] = exchange
      if (!stackExchangePostPath.test(path)) return
      const host = site.includes(".") ? site : `${site}.stackexchange.com`
      const original = URL.parse(`https://${host}${path}${url.search}${url.hash}`)
      if (original && regexArray(service, original, config)) return original.href
      return
    }
    case "gelbooru": {
      if (frontend !== "gelbooru-go") return
      const base = `${config.services[service].url}/index.php`
      const post = /^\/post\/(\d+)/.exec(url.pathname)
      if (post) return `${base}?page=post&s=view&id=${post[1]}`
      const wikiId = parseInt(url.searchParams.get("id") ?? "", 10)
      if (url.pathname === "/wiki" && wikiId > 0) return `${base}?page=wiki&s=view&id=${wikiId}`
      const wiki = /^\/wiki\/(.+)/.exec(url.pathname)
      if (wiki) {
        try {
          return `${base}?page=wiki&s=list&search=${encodeURIComponent(decodeURIComponent(wiki[1]))}`
        } catch {
          return config.services[service].url
        }
      }
      if (url.pathname.startsWith("/proxy")) {
        const media = webUrl(url.searchParams.get("url") ?? "")
        if (media && domainMatches(media.hostname, "gelbooru.com")) {
          return media.href
        }
        return config.services[service].url
      }
      if (url.pathname === "/") {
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
    case "bandcamp": {
      if (frontend !== "tent") return
      const params = url.searchParams
      if (url.pathname === "/search.php") {
        const query = params.get("query")
        if (query !== null) return `${definition.url}/search?${new URLSearchParams({ q: query })}`
        return
      }
      const artist = params.get(url.pathname === "/artist.php" ? "name" : "artist")
      if (!artist || !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(artist)) return
      const origin = `https://${artist.toLowerCase()}.bandcamp.com`
      if (url.pathname === "/artist.php") return origin + "/"
      if (url.pathname !== "/release.php") return
      const type = params.get("type")
      const title = params.get("name")
      if ((type === "album" || type === "track") && title && title !== "." && title !== "..")
        return `${origin}/${type}/${encodeURIComponent(title)}`
      return
    }
    case "soundcloud":
    case "coub": {
      if (service === "soundcloud" && frontend === "soundcloak") {
        if (url.pathname.startsWith("/on/")) {
          return `https://on.soundcloud.com${url.pathname.slice(3)}${url.search}${url.hash}`
        }
        if (url.pathname === "/w/player" || url.pathname === "/w/player/") {
          const track = soundCloudWidgetTarget(url)
          if (track) return `https://w.soundcloud.com/player/?${new URLSearchParams({ url: track })}`
          return
        }
        if (url.pathname.includes("/_/")) {
          // soundcloak-specific pages
          return `${config.services[service].url}${url.pathname.split("/_/")[0]}`
        }

        if (url.pathname === "/search") {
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
          return `${config.services[service].url}/search${type ? "/" + type : ""}${url.search}${url.hash}`
        }

        return `${config.services[service].url}${url.pathname}${url.search}${url.hash}`
      }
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

export function tabActions(url: URL, options: Settings, config: Config, previous?: PreviousInstance) {
  const selection = findServiceFrontend(url, options, config)
  if (previous) {
    const path = instancePath(url, previous.previousInstance)
    if (path && path.length < previousPathLimit(url, options, config, selection)) {
      const recovered = { service: previous.service, frontend: previous.frontend }
      const candidates = instanceSwitchPlan(url, options, config, previous, recovered)?.candidates ?? []
      return {
        canSwitch: candidates.length > 0,
        switchCandidates: candidates,
        original: originalUrl(url, options, config, recovered, path),
        selection: recovered,
        previous,
      }
    }
  }
  const candidates = instanceSwitchPlan(url, options, config, {}, selection)?.candidates ?? []
  return {
    canSwitch: candidates.length > 0,
    switchCandidates: candidates,
    original: originalUrl(url, options, config, selection),
    selection,
  }
}

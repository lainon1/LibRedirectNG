import {
  domainMatches,
  effectiveRedirectType,
  matchesTarget,
  redditImageHost,
  selectedFrontend,
  serviceTargets,
} from "./targets.ts"
import { configuredInstances, serviceSettings } from "./types.ts"
import type { Config, InstanceLists, InstanceSwitchRequest, RequestType, Settings } from "./types.ts"
import { removedInstances } from "./settings.ts"
import utils, { findInstance, instancePath } from "./utils.ts"

// These frontends keep the original URL in a query parameter instead of the path.
const embeddedUrlFrontends = new Set(["skyview", "tuboSoundcloud", "tuboYoutube"])
const tuboServiceByFrontend = { tuboYoutube: "youtube", tuboSoundcloud: "soundcloud" } as const

export function soundCloudWidgetTarget(url: URL) {
  const track = URL.parse(url.searchParams.get("url") ?? "")
  if (!track || !["https:", "http:"].includes(track.protocol) || track.username || track.password || track.port) return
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
  return serviceTargets(service, definition, settings, frontend).some(({ target }) => matchesTarget(url, target))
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

export function canRedirect(url: URL, options: Settings, config: Config) {
  const plan = planRedirect(url, "main_frame", null, false, true, options, config)
  return !!plan && plan !== "CANCEL"
}

export function findServiceFrontend(url: URL, options: Settings | undefined, config: Config, onlyService?: string) {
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
        const fixed = config.services[service].frontends[frontend].fixedInstance
        const local = localhostInstance(options, config, service, frontend)
        const instances = options ? (configuredInstances(options, frontend) ?? []) : []
        const match = findInstance(url, instances)
        const base = fixed ?? local
        if (base && instancePath(url, base) !== undefined) return { service, frontend }
        if (match && matchesTuboService(url, match.path, frontend, config)) return { service, frontend }
      }
    }
  }
}

export function instanceSwitchPlan(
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
  const local = localhostInstance(options, config, service, frontend)
  const previous = previousInstance ?? local
  const previousPath = previous && instancePath(url, previous)
  const current = previousPath ? previous : match && instances[match.index]
  const path = previousPath || match?.path
  if (path === undefined) return
  const candidates = [...new Set(instances)].filter(instance => instance !== current)
  if (candidates.length) return { frontend, current, candidates, suffix: `${path}${url.search}${url.hash}` }
}

export function knownInstanceSwitchRequest(
  url: URL,
  options: Settings,
  config: Config,
  removed: Record<string, string[]>,
  directory?: InstanceLists
) {
  let match: { service: string; frontend: string; previousInstance: string; pathLength: number } | undefined
  for (const [service, definition] of Object.entries(config.services)) {
    for (const frontend of Object.keys(definition.frontends)) {
      if (!configuredInstances(options, frontend)?.length) continue
      const known = [...(removed[frontend] ?? []), ...Object.values(directory?.[frontend] ?? {}).flat()]
      const result = findInstance(url, known)
      if (
        result &&
        (!match || result.path.length < match.pathLength) &&
        matchesTuboService(url, result.path, frontend, config)
      ) {
        match = { service, frontend, previousInstance: known[result.index], pathLength: result.path.length }
      }
    }
  }
  if (match) {
    const { service, frontend, previousInstance } = match
    return { service, frontend, previousInstance }
  }
}

export async function previousInstanceRequest(url: URL, settings: Settings, config: Config) {
  if ((url.protocol !== "http:" && url.protocol !== "https:") || findServiceFrontend(url, settings, config)) return
  const [removed, cached] = await Promise.all([
    removedInstances(),
    utils.getCachedInstanceDirectory(settings.fetchInstances),
  ])
  return knownInstanceSwitchRequest(url, settings, config, removed, cached?.list)
}

export function originalUrl(
  url: URL,
  options: Settings,
  config: Config,
  selection = findServiceFrontend(url, options, config)
) {
  // There is no path to map back for these frontends, the original URL is in the query.
  if (selection?.frontend && embeddedUrlFrontends.has(selection.frontend)) {
    const instances = configuredInstances(options, selection.frontend) ?? []
    const match = findInstance(url, instances)
    if (match) {
      const wrapper = new URL(url)
      wrapper.pathname = match.path
      return embeddedOriginalUrl(wrapper, selection.frontend, config)
    }
  }
  for (const service in config.services) {
    const frontend =
      (selection?.service === service ? selection.frontend : undefined) ?? serviceSettings(options, service)?.frontend
    if (!frontend) continue
    const definition = config.services[service]
    const fixedInstance = definition.frontends[frontend]?.fixedInstance
    if (fixedInstance) {
      // Map coordinates are shared by multiple source sites and have no reversible source path.
      if (service === "maps") continue
      const path = instancePath(url, fixedInstance)
      if (path === undefined) continue
      const original = new URL(definition.url)
      original.pathname = path
      original.search = url.search
      original.hash = url.hash
      if (regexArray(service, original, config, options, frontend)) return original.href
      continue
    }
    const instances = configuredInstances(options, frontend)
    if (!instances) continue
    const local = localhostInstance(options, config, service, frontend)
    const path = findInstance(url, instances)?.path ?? (local && instancePath(url, local))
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
        if (frontend === "vividMusic" && url.hash.startsWith("#/")) {
          const route = URL.parse(url.hash.slice(1), config.services.youtubeMusic.url)
          if (route?.origin === new URL(config.services.youtubeMusic.url).origin) return route.href
        }
        if (frontend === "typetypeMusic") return `${config.services.youtubeMusic.url}${url.pathname}${url.search}`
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
        const regex = url.pathname.match(/^\/([a-zA-Z0-9-]+)\/wiki\/(.*)/)
        if (regex) return `https://${regex[1]}.fandom.com/wiki/${regex[2]}`
        return
      }
      case "wikipedia": {
        const lang = url.searchParams.get("lang")
        const host =
          lang && lang.length <= 63 && /^[a-z\d]+(?:-[a-z\d]+)*$/i.test(lang)
            ? `${lang}.wikipedia.org`
            : "wikipedia.org"
        return `https://${host}${url.pathname}${url.search}${url.hash}`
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
          const media = URL.parse(url.searchParams.get("url") ?? "")
          if (
            media &&
            (media.protocol === "http:" || media.protocol === "https:") &&
            !media.username &&
            !media.password &&
            domainMatches(media.hostname, "gelbooru.com")
          ) {
            return media.href
          }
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
          if (url.pathname === "/w/player" || url.pathname === "/w/player/") {
            const track = soundCloudWidgetTarget(url)
            if (track) return `https://w.soundcloud.com/player/?${new URLSearchParams({ url: track })}`
            return
          }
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
      // falls through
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

export function tabActions(url: URL, options: Settings, config: Config) {
  const selection = findServiceFrontend(url, options, config)
  return {
    canSwitch: !!instanceSwitchPlan(url, options, config, {}, selection),
    original: originalUrl(url, options, config, selection),
    selection,
  }
}

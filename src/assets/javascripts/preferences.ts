import { replaceSettings } from "./settings.ts"
import { customDesktopProtocol } from "./desktop-apps.ts"
import { exceptionUrl } from "./targets.ts"
import { isRecord } from "./types.ts"
import type { Settings } from "./types.ts"
import utils, { instanceUrl } from "./utils.ts"

const defaultInstances = {
  vivid: ["https://vivid.errexe.xyz"],
  vividMusic: ["https://vivid.errexe.xyz"],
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
  downdoot: ["https://downdoot.com"],
  eddrit: ["https://eddrit.com"],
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
  patchy: ["https://patchy.moe"],
  mikuInvidiousApicalshark: ["https://mikuinv.apicalshark.dedyn.io"],
  pasted: ["https://pasted.drakeerv.com"],
  pasty: ["https://pasty.lus.pm"],
  freetar: ["https://freetar.de"],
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

export async function getDefaults(): Promise<Settings> {
  const config = await utils.getConfig()
  const options: Settings = {
    exceptions: { url: [], regex: [] },
    theme: "detect",
    popupServices: ["youtube", "tiktok", "imgur", "reddit", "quora", "translate", "googleLens", "maps"],
    fetchInstances: "github",
    redirectOnlyInIncognito: false,
    linkContextMenu: true,
    priorityInstances: {},
  }
  for (const [service, definition] of Object.entries(config.services)) {
    options[service] = { ...definition.options }
    for (const [frontend, metadata] of Object.entries(definition.frontends)) {
      if (metadata.instanceList) options[frontend] = []
    }
  }
  return { ...options, ...defaultInstances }
}

export async function initDefaults() {
  await replaceSettings(await getDefaults(), { clearPingCache: true })
}

export async function processUpdate(importedOptions?: unknown, beforeSave?: (settings: Settings) => Promise<void>) {
  const importing = importedOptions !== undefined
  const [config, defaults, input] = await Promise.all([
    utils.getConfig(),
    getDefaults(),
    importing ? Promise.resolve(importedOptions) : utils.getOptions(),
  ])
  const previous = isRecord(input) ? input : {}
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
          if (url) {
            const instance = utils.protocolHost(url)
            // Earlier versions truncated the public TekstoLibre project path.
            entries.add(
              name === "tekstoLibre" && instance === "https://davilarek.github.io/TekstoLibr"
                ? defaultInstances.tekstoLibre[0]
                : instance
            )
          } else invalid(name)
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
      let value = settings[key]
      let valid: boolean
      switch (key) {
        case "frontend":
          if (name === "reddit" && value === "troddit") value = "ryomi"
          if (name === "ultimateGuitar" && value === "ultimateTab") value = "freetar"
          valid = typeof value === "string" && Object.hasOwn(service.frontends, value)
          break
        case "embedFrontend":
          valid = typeof value === "string" && service.frontends[value]?.embeddable === true
          break
        case "redirectType":
          valid = value === "main_frame" || value === "sub_frame" || value === "both"
          break
        case "unsupportedUrls":
          valid = value === "bypass" || value === "block"
          break
        case "desktopProtocol":
          valid = typeof value === "string" && (value === "" || !!customDesktopProtocol(value))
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
      const values: unknown[] = entries
      options.exceptions[category] = values.filter((item): item is string => {
        if (typeof item === "string") {
          if (category === "url") {
            if (exceptionUrl(item)) return true
          } else {
            try {
              new RegExp(item)
              return true
            } catch {
              // Patterns that don't compile are invalid and dropped below.
            }
          }
        }
        invalid(`exceptions.${category}`)
        return false
      })
    }
  }
  if (Object.hasOwn(previous, "priorityInstances")) {
    if (isRecord(previous.priorityInstances)) {
      options.priorityInstances = Object.fromEntries(
        Object.entries(previous.priorityInstances).flatMap(([frontend, value]) => {
          const instance = typeof value === "string" && instanceUrl(value)
          const list = options[frontend]
          if (!instance || !Array.isArray(list)) return []
          const normalized = utils.protocolHost(instance)
          return list.includes(normalized) ? [[frontend, normalized]] : []
        })
      )
    } else invalid("priorityInstances")
  }
  await beforeSave?.(options)
  await replaceSettings(options, { preserveInstanceHistory: !importing })
}

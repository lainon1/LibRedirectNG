import { describe, expect, test } from "bun:test"
import config from "../src/config.json"
import type { Config } from "../src/assets/javascripts/types.ts"
import { serviceSettings } from "../src/assets/javascripts/types.ts"
import services from "../src/assets/javascripts/services.ts"
import { findServiceFrontend, instanceSwitchPlan, originalUrl } from "../src/assets/javascripts/service-selection.ts"
import { findInstance } from "../src/assets/javascripts/utils.ts"

const tubo = "https://tubo.example"
const ready = (async () => {
  const [{ getDefaults }, { originalUrl }] = await Promise.all([
    import("../src/assets/javascripts/preferences.ts"),
    import("../src/assets/javascripts/service-selection.ts"),
  ])
  const options = await getDefaults()
  options.tuboYoutube = [tubo]
  options.tuboSoundcloud = [tubo]
  return {
    instance: (frontend: string) => (options[frontend] as string[])[0],
    reverse: (url: string) => originalUrl(new URL(url), options, config as Config),
  }
})()

describe("originalUrl", () => {
  test("restores frontends that keep the original URL in the url parameter", async () => {
    const { instance, reverse } = await ready
    expect(reverse(`${tubo}/stream?url=${encodeURIComponent("https://www.youtube.com/watch?v=abc")}`)).toBe(
      "https://www.youtube.com/watch?v=abc"
    )
    expect(reverse(`${tubo}/channel?url=${encodeURIComponent("https://soundcloud.com/foo")}`)).toBe(
      "https://soundcloud.com/foo"
    )
    const skyview = instance("skyview")
    expect(reverse(`${skyview}/?url=${encodeURIComponent("https://bsky.app/profile/foo.bsky.social")}`)).toBe(
      "https://bsky.app/profile/foo.bsky.social"
    )
  })

  test("returns nothing when the url parameter is missing or not a web URL", async () => {
    const { reverse } = await ready
    expect(reverse(tubo)).toBeUndefined()
    expect(reverse(`${tubo}/?url=${encodeURIComponent("javascript:alert(1)")}`)).toBeUndefined()
    expect(reverse(`${tubo}/stream?url=${encodeURIComponent("https://other.example/article")}`)).toBeUndefined()
  })

  test("still maps path based frontends", async () => {
    const { instance, reverse } = await ready
    expect(reverse(`${instance("soundcloak")}/artist/track`)).toBe("https://soundcloud.com/artist/track")
  })

  test("round-trips GotHub repositories, gists, and raw files", async () => {
    const options = await services.getDefaults()
    options.gothub = ["https://gothub.example/mirror"]
    const config = await (await import("../src/assets/javascripts/utils.ts")).default.getConfig()
    for (const href of [
      "https://github.com/owner/repo/blob/main/README.md#L12",
      "https://github.com/raw/repo",
      "https://gist.github.com/owner/abcdef?ref=main#file-notes",
      "https://raw.githubusercontent.com/owner/repo/main/README.md?x=1#L12",
    ]) {
      const url = await services.redirect(new URL(href), "main_frame", null, null, false, true, options, config)
      expect(url?.startsWith("https://gothub.example/mirror/")).toBe(true)
      expect(originalUrl(new URL(url!), options, config)).toBe(href)
    }
  })

  test("restores Reddit image hosts from Redlib and compatible media proxy paths", async () => {
    const options = await services.getDefaults()
    const base = "https://reddit-frontend.example/mirror"
    for (const frontend of ["redlib", "libreddit", "downdoot"]) {
      serviceSettings(options, "reddit").frontend = frontend
      options[frontend] = [base]
      for (const [route, host] of [
        ["/img", "i.redd.it"],
        ["/preview/pre", "preview.redd.it"],
        ["/preview/external-pre", "external-preview.redd.it"],
      ]) {
        const path = "/example.webp?width=640&format=webp"
        expect(originalUrl(new URL(base + route + path), options, config as Config)).toBe(`https://${host}${path}`)
      }
      expect(originalUrl(new URL(base + "/r/privacy"), options, config as Config)).toBe("https://reddit.com/r/privacy")
    }
  })

  test("distinguishes Tumblr blog names from Priviblur asset routes", async () => {
    const options = await services.getDefaults()
    const base = "https://priviblur.example/base"
    options.priviblur = [base]
    for (const [source, destination] of [
      ["https://assets-art.tumblr.com/post/123/my-art", "/assets-art/123/my-art"],
      ["https://static-news.tumblr.com/post/456", "/static-news/456"],
      ["https://example.tumblr.com/posters", "/example/posters"],
      ["https://assets.tumblr.com/example.js?version=2", "/tblr/assets/example.js?version=2"],
      ["https://static.tumblr.com/example.css", "/tblr/static/example.css"],
    ]) {
      const redirected = await services.redirect(
        new URL(source),
        "main_frame",
        null,
        null,
        false,
        true,
        options,
        config as Config
      )
      expect(redirected).toBe(base + destination)
    }
  })

  test("accepts only credential-free web media URLs when reversing Gelbooru proxy links", async () => {
    const options = await services.getDefaults()
    options["gelbooru-go"] = ["https://gelbooru-frontend.example"]
    const wrapper = new URL("https://gelbooru-frontend.example/proxy")
    const reverse = (value: string) => {
      wrapper.searchParams.set("url", value)
      return originalUrl(wrapper, options, config as Config)
    }
    const media = "https://img1.gelbooru.com/images/example.png"
    expect(reverse(media)).toBe(media)
    expect(reverse("http://gelbooru.com/images/example.png")).toBe("http://gelbooru.com/images/example.png")
    for (const invalid of [
      "ftp://img1.gelbooru.com/example.png",
      "https://reader@img1.gelbooru.com/example.png",
      "https://gelbooru.com.example/example.png",
      "not a web URL",
    ]) {
      expect(reverse(invalid)).toBe("https://gelbooru.com")
    }
  })

  test("restores supported 𝕏 image URLs from Nitter proxy paths", async () => {
    const options = await services.getDefaults()
    const base = "https://nitter.example/base"
    options.nitter = [base]
    const reverse = (path: string) => originalUrl(new URL(base + "/pic/" + path), options, config as Config)
    const source = "https://pbs.twimg.com/media/photo?format=jpg&name=large"
    const encoded = btoa(source).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
    expect(reverse("enc/" + encoded)).toBe(source)
    expect(reverse("orig/media/photo.jpg")).toBe("https://pbs.twimg.com/media/photo.jpg?name=orig")
    expect(reverse("media/photo.jpg?name=small#image")).toBe("https://pbs.twimg.com/media/photo.jpg?name=small#image")
    for (const path of ["https://example.org/photo.jpg", "https://reader@pbs.twimg.com/media/photo.jpg", "enc/%ZZ"]) {
      expect(reverse(path)).toBeUndefined()
    }
  })

  test("restores 𝕏 embeds to the widget host and keeps ordinary post anchors", async () => {
    const options = await services.getDefaults()
    const appConfig = config as Config
    const base = "https://x-frontend.example/mirror"
    const paths = ["/embed/Tweet.html", "/widgets/tweet", "/widgets/tweet.html"]
    const embed = "/embed/Tweet.html?id=123&theme=dark#content"
    const twitter = serviceSettings(options, "twitter")
    twitter.redirectType = "both"
    for (const frontend of ["nitter", "shitter"]) {
      twitter.frontend = frontend
      options[frontend] = [base]
      for (const host of ["platform.twitter.com", "platform.x.com"]) {
        for (const path of paths) {
          const redirected = await services.redirect(
            new URL(`https://${host}${path}?id=123&theme=dark#content`),
            "sub_frame",
            null,
            null,
            false,
            true,
            options,
            appConfig
          )
          expect(redirected).toBe(base + embed)
          expect(originalUrl(new URL(redirected!), options, appConfig)).toBe("https://platform.twitter.com" + embed)
        }
      }
      expect(originalUrl(new URL(base + "/embed/status/123#m"), options, appConfig)).toBe(
        "https://x.com/embed/status/123"
      )
      delete options[frontend]
    }
    options.teapot = [base]
    expect(originalUrl(new URL(base + "/alice/status/123#media"), options, appConfig)).toBe(
      "https://x.com/alice/status/123#media"
    )
  })

  test("round-trips YouTube Music through a dedicated Invidious instance", async () => {
    const options = await services.getDefaults()
    const appConfig = config as Config
    const instance = "https://video.example"
    const base = instance + "/music"
    serviceSettings(options, "youtubeMusic").frontend = "invidiousMusic"
    options.invidiousMusic = [base]
    options.invidious = [instance]
    const suffix = "/watch?v=abcdefghijk&t=90s"
    const source = "https://music.youtube.com" + suffix
    const redirected = await services.redirect(
      new URL(source),
      "main_frame",
      null,
      null,
      false,
      true,
      options,
      appConfig
    )
    expect(redirected).toBe(base + suffix)
    expect(originalUrl(new URL(redirected!), options, appConfig)).toBe(source)
    expect(originalUrl(new URL(instance + suffix), options, appConfig)).toBe("https://youtube.com" + suffix)
  })

  test.each([
    ["youtube", "ytify", "https://youtube.com"],
    ["youtubeMusic", "ytifyMusic", "https://music.youtube.com"],
  ])("restores the original %s video, playlist and channel from %s", async (service, frontend, origin) => {
    const options = await services.getDefaults()
    const appConfig = config as Config
    const instance = "https://ytify.example/base"
    serviceSettings(options, service).frontend = frontend
    options[frontend] = [instance]

    for (const [originalPath, frontendPath] of [
      ["/watch?v=jNQXAC9IVRw", "/?s=jNQXAC9IVRw"],
      ["/playlist?list=PLBCF2DAC6FFB574DE", "/list?playlists=PLBCF2DAC6FFB574DE"],
      ["/channel/UC_x5XG1OV2P6uZZ5FSM9Ttw", "/list?channel=UC_x5XG1OV2P6uZZ5FSM9Ttw"],
    ]) {
      const source = origin + originalPath
      const redirected = await services.redirect(
        new URL(source),
        "main_frame",
        null,
        null,
        false,
        true,
        options,
        appConfig
      )
      expect(redirected).toBe(instance + frontendPath)
      expect(originalUrl(new URL(redirected!), options, appConfig)).toBe(source)
    }
  })

  test("returns a Wikipedia host for a malformed language and preserves valid language tags", async () => {
    const options = await services.getDefaults()
    options.wikiless = ["https://wiki-frontend.example"]
    const url = new URL("https://wiki-frontend.example/wiki/Test")
    for (const [lang, host] of [
      ["en", "en.wikipedia.org"],
      ["zh-min-nan", "zh-min-nan.wikipedia.org"],
      ["bad/language", "wikipedia.org"],
    ]) {
      url.searchParams.set("lang", lang)
      expect(new URL(originalUrl(url, options, config as Config) ?? "").hostname).toBe(host)
    }
  })

  test("round-trips Wikiless language and mobile URLs with article parameters and anchors", async () => {
    const options = await services.getDefaults()
    const appConfig = config as Config
    const base = "https://wikiless.example/base"
    serviceSettings(options, "wikipedia").frontend = "wikiless"
    options.wikiless = [base]

    const content = "/wiki/Test?oldid=123&tag=a&tag=b#History"
    for (const host of ["de.wikipedia.org", "zh-min-nan.m.wikipedia.org", "m.wikipedia.org"]) {
      const original = `https://${host}${content}`
      const redirected = await services.redirect(
        new URL(original),
        "main_frame",
        null,
        null,
        false,
        true,
        options,
        appConfig
      )
      expect(redirected?.startsWith(`${base}/wiki/Test`)).toBe(true)
      expect(originalUrl(new URL(redirected!), options, appConfig)).toBe(original)
    }

    const conflicting = new URL(
      "https://de.m.wikipedia.org/wiki/Test?lang=en&mobileaction=toggle_view_desktop&oldid=123#History"
    )
    const result = await services.redirect(conflicting, "main_frame", null, null, false, true, options, appConfig)
    const url = new URL(result!)
    expect(url.searchParams.getAll("lang")).toEqual(["de"])
    expect(url.searchParams.getAll("mobileaction")).toEqual(["toggle_view_mobile"])
  })

  test("round trips Wikimore, Materialious, AnonymousOverflow and SoundCloak routes", async () => {
    const options = await services.getDefaults()
    const appConfig = config as Config
    const origin = "https://frontend.example/base"
    const routes = [
      [
        "wikipedia",
        "wikimore",
        "https://zh-min-nan.m.wikipedia.org/wiki/Test?x=1#Heading",
        "/zh-min-nan.m.wikipedia.org/wiki/Test?x=1#Heading",
      ],
      ["youtube", "materialious", "https://youtube.com/watch?v=abcdefghijk&t=5", "/watch/abcdefghijk?t=5"],
      [
        "youtube",
        "materialious",
        "https://youtube.com/results?search_query=caf%C3%A9+and+tea",
        "/search/caf%C3%A9%20and%20tea",
      ],
      [
        "stackOverflow",
        "anonymousOverflow",
        "https://stackoverflow.com/questions/1/title?x=1#2",
        "/questions/1/title?x=1#2",
      ],
      ["stackOverflow", "anonymousOverflow", "https://stackoverflow.com/a/2/3", "/a/2/3"],
      ["stackOverflow", "anonymousOverflow", "https://superuser.com/q/1/3", "/exchange/superuser.com/q/1/3"],
      [
        "stackOverflow",
        "anonymousOverflow",
        "https://math.stackexchange.com/questions/1#answer",
        "/exchange/math/questions/1#answer",
      ],
      ["soundcloud", "soundcloak", "https://on.soundcloud.com/ABC?x=1#time", "/on/ABC?x=1#time"],
      ["soundcloud", "soundcloak", "https://soundcloud.com/artist/track?x=1#t=1:30", "/artist/track?x=1#t=1:30"],
      ["soundcloud", "soundcloak", "https://soundcloud.com/search?q=ambient", "/search?q=ambient&type=any"],
      ["soundcloud", "soundcloak", "https://soundcloud.com/search/sounds?q=ambient", "/search?q=ambient&type=tracks"],
      ["soundcloud", "soundcloak", "https://soundcloud.com/feedme", "/feedme"],
      ["soundcloud", "soundcloak", "https://soundcloud.com/searchlight/track", "/searchlight/track"],
    ] as const
    for (const [service, frontend, original, path] of routes) {
      serviceSettings(options, service).frontend = frontend
      options[frontend] = [origin]
      const result = await services.redirect(
        new URL(original),
        "main_frame",
        null,
        null,
        false,
        true,
        options,
        appConfig
      )
      expect(result).toBe(origin + path)
      const reversed = new URL(originalUrl(new URL(origin + path), options, appConfig) ?? "")
      const source = new URL(original)
      reversed.searchParams.sort()
      source.searchParams.sort()
      expect(reversed.href).toBe(source.href)
      delete options[frontend]
    }
  })

  test("limits AnonymousOverflow originals to configured Stack Exchange sites", async () => {
    const options = await services.getDefaults()
    const base = "https://overflow.example"
    options.anonymousOverflow = [base]
    for (const host of ["example.org", "blog.stackexchange.com"]) {
      expect(originalUrl(new URL(`${base}/exchange/${host}/questions/1`), options, config as Config)).toBeUndefined()
    }
    const unsupported = [
      "https://stackexchange.com/sites",
      "https://superuser.com/users/123",
      "https://stackoverflow.com/questions",
    ]
    for (const source of unsupported) {
      expect(
        await services.redirect(new URL(source), "main_frame", null, null, false, true, options, config as Config)
      ).toBeUndefined()
    }
    expect(originalUrl(new URL(`${base}/exchange/superuser.com/users/123`), options, config as Config)).toBeUndefined()
  })

  test("restores Bandcamp artists, releases and searches from Tent", async () => {
    const options = await services.getDefaults()
    const base = "https://tent.example/base"
    const appConfig = config as Config
    options.tent = [base]
    for (const href of [
      "https://bandcamp.com/search?q=caf%C3%A9+and+tea",
      "https://artist.bandcamp.com/",
      "https://artist.bandcamp.com/album/a%26b",
      "https://another-artist.bandcamp.com/track/caf%C3%A9",
    ]) {
      const destination = await services.redirect(
        new URL(href),
        "main_frame",
        null,
        null,
        false,
        true,
        options,
        appConfig
      )
      expect(destination?.startsWith(base + "/")).toBe(true)
      expect(originalUrl(new URL(destination!), options, appConfig)).toBe(href)
    }
    expect(
      originalUrl(new URL(`${base}/release.php?artist=example.org&type=album&name=release`), options, appConfig)
    ).toBeUndefined()
  })

  test("restores only known media URLs from Pinterest and Reddit proxies", async () => {
    const options = await services.getDefaults()
    const appConfig = config as Config
    const base = "https://media.example/mirror"
    const cases = [
      ["pinterest", "binternet", "https://i.pinimg.com/test.jpg?size=large#detail"],
      ["pinterest", "painterest", "https://i.pinimg.com/test.jpg?size=large#detail"],
      ["pinterest", "pinless", "https://i.pinimg.com/test.jpg?size=large#detail"],
      ["reddit", "kddit", "https://preview.redd.it/test.jpg?width=640#detail"],
      ["reddit", "teddit", "https://external-preview.redd.it/test.jpg?width=640&name=a%20b#detail"],
    ] as const
    for (const [service, frontend, original] of cases) {
      serviceSettings(options, service).frontend = frontend
      options[frontend] = [base]
      const destination = await services.redirect(
        new URL(original),
        "main_frame",
        null,
        null,
        false,
        true,
        options,
        appConfig
      )
      expect(destination?.startsWith(base + "/")).toBe(true)
      expect(originalUrl(new URL(destination!), options, appConfig)).toBe(original)
      delete options[frontend]
    }
    options.pinless = [base]
    for (const url of ["https://example.org/test.jpg", "https://reader@i.pinimg.com/test.jpg"]) {
      const proxy = `${base}/image?url=${encodeURIComponent(url)}`
      expect(originalUrl(new URL(proxy), options, appConfig)).toBeUndefined()
    }
    options.kddit = ["https://reddit.example"]
    expect(
      originalUrl(new URL("https://reddit.example/proxy/https://reader@preview.redd.it/test.jpg"), options, appConfig)
    ).toBeUndefined()
  })
})

test("keeps Medium link and image subdomains out of author paths", async () => {
  const options = await services.getDefaults()
  serviceSettings(options, "medium").frontend = "scribe"
  options.scribe = ["https://scribe.example"]
  for (const [subdomain, path] of [
    ["link", "/post"],
    ["cdn-images-1", "/post"],
    ["writer", "/@writer/post"],
  ]) {
    const source = new URL(`https://${subdomain}.medium.com/post`)
    expect(await services.redirect(source, "main_frame", null, null, false, true, options, config as Config)).toBe(
      `https://scribe.example${path}`
    )
  }
})

test("identifies the service embedded in a shared Tubo URL and rotates its instances", async () => {
  const options = await services.getDefaults()
  options.tuboSoundcloud = [tubo, "https://audio.example"]
  options.tuboYoutube = [tubo, "https://video.example"]
  const url = new URL(`${tubo}/stream`)
  url.searchParams.set("url", "https://soundcloud.com/artist/track")
  expect(findServiceFrontend(url, options, config as Config)).toEqual({
    service: "soundcloud",
    frontend: "tuboSoundcloud",
  })
  expect(instanceSwitchPlan(url, options, config as Config)?.candidates).toEqual(["https://audio.example"])
  url.searchParams.set("url", "https://www.youtube.com/watch?v=example")
  expect(instanceSwitchPlan(url, options, config as Config)?.candidates).toEqual(["https://video.example"])
  expect(originalUrl(new URL(`${tubo}/kiosk?serviceId=1`), options, config as Config)).toBe("https://soundcloud.com")
})

test("prefers the most specific frontend path across services and within a service", async () => {
  const options = await services.getDefaults()
  const appConfig = config as Config
  const host = "https://frontends.example"
  options.invidious = [host]
  options.redlib = [`${host}/reddit`]
  options.poketube = [`${host}/youtube/poke`]
  const reddit = new URL(`${host}/reddit/r/privacy`)
  expect(findServiceFrontend(reddit, options, appConfig)).toEqual({ service: "reddit", frontend: "redlib" })
  expect(originalUrl(reddit, options, appConfig)).toBe("https://reddit.com/r/privacy")
  const channel = new URL(`${host}/youtube/poke/channel?id=UCexample&view=grid#top`)
  expect(findServiceFrontend(channel, options, appConfig)).toEqual({ service: "youtube", frontend: "poketube" })
  expect(originalUrl(channel, options, appConfig)).toBe("https://youtube.com/channel/UCexample?view=grid#top")
})

test("prefers an original site even when it is also saved as a frontend", async () => {
  const options = await services.getDefaults()
  const host = "https://en.wikipedia.org"
  options.invidious = [host]
  expect(findServiceFrontend(new URL(`${host}/wiki/Arch_Linux`), options, config as Config)).toEqual({
    service: "wikipedia",
    frontend: null,
  })
})

test("uses the current instance list and keeps the first equivalent base", () => {
  const instances = ["https://frontend.example", "https://frontend.example/a/", "https://frontend.example/a"]
  const post = new URL("https://frontend.example/a")
  expect(findInstance(post, instances)).toEqual({ index: 1, path: "/" })
  instances.splice(1, 2, "https://frontend.example/another")
  expect(findInstance(post, instances)).toEqual({ index: 0, path: "/a" })
})

test("identifies a configured localhost frontend without requiring a saved public instance", async () => {
  const options = await services.getDefaults()
  Object.assign(serviceSettings(options, "reddit"), { enabled: true, frontend: "libreddit", instance: "localhost" })
  options.libreddit = []
  const local = new URL("http://libreddit.localhost:8080/r/privacy")
  expect(findServiceFrontend(local, options, config as Config)).toEqual({ service: "reddit", frontend: "libreddit" })
  expect(originalUrl(local, options, config as Config)).toBe("https://reddit.com/r/privacy")
  expect(
    await services.redirect(
      new URL("https://reddit.com/r/privacy"),
      "main_frame",
      local,
      null,
      false,
      false,
      options,
      config as Config
    )
  ).toBeNull()
  options.libreddit = ["https://public.example"]
  expect(instanceSwitchPlan(local, options, config as Config)?.candidates).toEqual(["https://public.example"])

  const mirror = "http://libreddit.localhost:8080/mirror"
  options.libreddit = [mirror, "https://public.example"]
  const article = new URL(`${mirror}/r/privacy?sort=new#latest`)
  expect(instanceSwitchPlan(article, options, config as Config)).toEqual({
    frontend: "libreddit",
    current: mirror,
    candidates: ["https://public.example"],
    suffix: "/r/privacy?sort=new#latest",
  })
})

test("round trips localized Quora URLs through Quetre", async () => {
  const options = await services.getDefaults()
  options.quetre = ["https://quetre.example"]
  const appConfig = config as Config
  const original = "https://de.quora.com/Beispiel?share=1#antwort"
  const redirect = (href: string) =>
    services.redirect(new URL(href), "main_frame", null, null, false, true, options, appConfig)
  const destination = await redirect(original)
  expect(destination).toBe("https://quetre.example/Beispiel?share=1&lang=de#antwort")
  expect(originalUrl(new URL(destination ?? ""), options, appConfig)).toBe(original)
  expect(await redirect("https://www.quora.com/Example")).toBe("https://quetre.example/Example")
})

test("rewrites complete Threads post IDs and separates Poke channel query parameters", async () => {
  const options = await services.getDefaults()
  serviceSettings(options, "threads").enabled = true
  Object.assign(serviceSettings(options, "youtube"), { enabled: true, frontend: "poketube" })
  options.shoelace = ["https://shoelace.example"]
  options.poketube = ["https://poke.example"]
  const redirect = (url: string) =>
    services.redirect(new URL(url), "main_frame", null, null, false, false, options, config as Config)
  for (const path of ["/t/ABC123", "/@someone/post/ABC123/"]) {
    expect(await redirect("https://www.threads.com" + path)).toBe("https://shoelace.example/t/ABC123")
  }
  const poke = new URL((await redirect("https://www.youtube.com/channel/UCexample?view=0")) ?? "")
  expect(poke.searchParams.get("id")).toBe("UCexample")
  expect(poke.searchParams.get("view")).toBe("0")
})

test("adds SkunkyArt search filters as query parameters", async () => {
  const options = await services.getDefaults()
  serviceSettings(options, "deviantArt").enabled = true
  const redirect = async (path: string) =>
    new URL(
      (await services.redirect(
        new URL("https://www.deviantart.com" + path),
        "main_frame",
        null,
        null,
        false,
        false,
        options,
        config as Config
      )) ?? ""
    )
  const empty = await redirect("/search")
  expect(empty.pathname).toBe("/search")
  expect(empty.searchParams.get("type")).toBe("all")
  const query = await redirect("/search/deviations?q=trees%20%26%20flowers&type=original")
  expect(query.pathname).toBe("/search/deviations")
  expect(query.searchParams.get("q")).toBe("trees & flowers")
  expect(query.searchParams.getAll("type")).toEqual(["all"])
})

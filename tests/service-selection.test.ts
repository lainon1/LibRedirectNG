import { describe, expect, test } from "bun:test"
import config from "../src/config.json"
import type { Config } from "../src/assets/javascripts/types.ts"
import { serviceSettings } from "../src/assets/javascripts/types.ts"
import services from "../src/assets/javascripts/services.ts"
import { findServiceFrontend, instanceSwitchPlan, originalUrl } from "../src/assets/javascripts/service-selection.ts"

const ready = (async () => {
  const [{ getDefaults }, { originalUrl }] = await Promise.all([
    import("../src/assets/javascripts/preferences.ts"),
    import("../src/assets/javascripts/service-selection.ts"),
  ])
  const options = await getDefaults()
  return {
    instance: (frontend: string) => (options[frontend] as string[])[0],
    reverse: (url: string) => originalUrl(new URL(url), options, config as Config),
  }
})()

describe("originalUrl", () => {
  test("restores frontends that keep the original URL in the url parameter", async () => {
    const { instance, reverse } = await ready
    const tubo = instance("tuboSoundcloud")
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
    const { instance, reverse } = await ready
    const tubo = instance("tuboSoundcloud")
    expect(reverse(tubo)).toBeUndefined()
    expect(reverse(`${tubo}/?url=${encodeURIComponent("javascript:alert(1)")}`)).toBeUndefined()
    expect(reverse(`${tubo}/stream?url=${encodeURIComponent("https://other.example/article")}`)).toBeUndefined()
  })

  test("still maps path based frontends", async () => {
    const { instance, reverse } = await ready
    expect(reverse(`${instance("soundcloak")}/artist/track`)).toBe("https://soundcloud.com/artist/track")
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
})

test("identifies the service embedded in a shared Tubo URL and rotates its instances", async () => {
  const options = await services.getDefaults()
  const { instance } = await ready
  const tubo = instance("tuboSoundcloud")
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

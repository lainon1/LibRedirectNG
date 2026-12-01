import { describe, expect, test } from "bun:test"
import config from "../src/config.json"
import type { Config } from "../src/assets/javascripts/types.ts"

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
})

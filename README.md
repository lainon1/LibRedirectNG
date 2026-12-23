# LibRedirectNG

A browser extension that redirects YouTube, 𝕏, TikTok, and other requests
to alternative privacy-friendly frontends.

This Chromium Manifest V3 port is based on [LibRedirect 3.5.1](https://github.com/libredirect/browser_extension/tree/22bc3ac9dad0d7cd297c6994da24f8a1fcadc406). The extension has its own signing key and identity. To move settings from upstream LibRedirect, export the settings file there and import it here.

![LibRedirectNG Services settings showing YouTube redirect rules, frontend selection, and instances](assets/libredirectng-settings.png)

## Install

Use Chromium 130 or newer. Open `chrome://extensions`, enable **Developer mode**, and select **Load unpacked** → `dist/libredirect-mv3`. If your browser accepts locally signed extensions, you can install `dist/libredirect-mv3.crx` instead. Sideloading rules vary by browser and platform. [Chrome’s distribution documentation](https://developer.chrome.com/docs/extensions/how-to/distribute/host-on-linux)

Use the browser's extension details page to enable **Allow in Incognito** if you want redirects there.

### Firefox preview

The [release assets](https://github.com/lainon1/LibRedirectNG/releases) include
an unsigned preview for Firefox 143 and newer. Open `about:debugging#/runtime/this-firefox`,
select **Load Temporary Add-on**, and choose `libredirect-firefox-unsigned.xpi`.
Firefox removes temporary add-ons when it restarts. A permanent install in
standard Firefox requires a Mozilla-signed add-on.

## Build and test

Install [Bun](https://bun.sh/) and `zip` to build the TypeScript source and package the extension.

```sh
bun install --frozen-lockfile
bun run check
bun run build
bun test
bun run pack
```

The pack command writes `dist/libredirect-mv3.crx` and creates a local `.libredirect-mv3.pem` key on the first run. Keep the key private and reuse it to preserve the extension ID. To use a different RSA private key, set `LIBREDIRECT_PACK_KEY` to a path outside `src` and `dist`. See [TEST.md](./TEST.md) for manual browser cases.

Run `bun run pack:firefox` to build `dist/libredirect-firefox-unsigned.xpi`.

Run `bun run test:rules` to check the bundled rule configurations against
Chromium's 2 KiB regex budget. This check uses a C++ compiler and the RE2
development library.

Run `bun run format` to format the source with Biome, or `bun run format:check` to check it.
Run `bun run lint:svelte` for rsvelte's Svelte lint checks. `bun run check` runs
the TypeScript 7.1-based tsrs checker and validates Svelte templates with
`svelte-check`, which uses the TypeScript 6 JavaScript API in its default mode.
Use `bun run check:ts` for the tsrs check alone.

See [CONTRIBUTING.md](./CONTRIBUTING.md) for testing and reporting changes.

## Chromium behavior

- Chromium can redirect common GET navigation paths directly when the applicable frontend has a fixed, preferred, or single configured instance. Redirects that need JavaScript or browsing context use a local extension page. That page can affect navigation history, referrers, and which embeds are accepted by a site’s Content Security Policy.
- Persisted navigation rules cover incognito-only services when a new private tab opens. The extension checks the tab's profile before choosing a destination. Regular tabs can bypass the local page once their tab rules are ready. Incognito-only image rules use the tab's session rules.
- Image redirects use declarative rules for supported URL patterns and a single configured instance. Some image transformations require JavaScript, such as percent-encoding a complete source URL into a proxy query, and remain unavailable. RE2-compatible exceptions can apply to these rules. Settings labels JavaScript-only regex exceptions as applying only to page and iframe redirects.
- 𝕏 post embeds use a widget script bundled with the extension. Public embeds load from the default Nitter or Shitter instance if it uses HTTPS, or from the first saved HTTPS instance.
- Non-GET navigation is passed through so form submissions retain their methods and bodies. Chromium may require a click to open a desktop frontend via its external protocol handler.
- The address bar uses the `@libredirect` keyword. The upstream Chromium build’s default service and instance choices are preserved.

## Default instance

Select the star next to a saved instance in a service’s settings to use it by
default. Each frontend can have its own default for automatic redirects and
compatible images and embeds. You can still use **Switch Instance** for the
current tab. Opening the original site again uses your default. Select the
star again or remove the saved instance to clear the preference.

## Desktop video handlers

Choose **TubeHaus** in the YouTube service when your installed TubeHaus app
registers the `tubehaus://` handler. LibRedirectNG supports watch links, Shorts,
live videos, and `youtu.be` share links.

In the YouTube service, choose **Custom desktop app** and enter the registered
handler's URI template. The `{url}` placeholder is replaced with the encoded
video URL. Choose **mpv** if your operating system has registered an
`mpv://` handler. On the redirect page, select **Open destination** to
launch the app.

For YouTube embeds, choose **Both** or **Only Embedded** and enable
**Open embeds in FreeTube** to show a click-to-open link in the player frame.

SoundCloud embeds require a SoundCloak instance that serves `/w/player`.
For Teapot, add your own instance in the 𝕏 settings.

In **Services → Search**, enable the service and set **Search site redirects** to
**www.google.com** to redirect Google search results opened in the tab.
**Redirect Google & Bing** covers both search engines. These settings apply
to top-level pages.

## Privacy Policy

- LibRedirectNG does not collect telemetry.
- Redirects are resolved locally. For Maps redirects, latitude and longitude
  pairs are parsed locally. Supported text searches open in the selected map
  frontend. Directions, embeds, and map layers the frontend cannot reproduce
  open on the original site.
- The public instance list is fetched from GitHub by default and cached locally.
  The cache refreshes on demand when it is a day old. After a failed refresh,
  the cached list is reused for five minutes. Use **Refresh list** in the service
  settings to skip the wait. Choose Codeberg or disable public lists in Settings.
- **Ping Instances** and **Auto Pick** send credential-free requests to
  candidate instances and verify redirects within the same origin.

## Notes

Forked from LibRedirect

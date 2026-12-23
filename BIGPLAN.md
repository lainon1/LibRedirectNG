# LibRedirectNG 4.0.5 release plan

## Shitter embeds

- Upstream [issue #267](https://codeberg.org/LibRedirect/browser_extension/issues/267) reproduces the issue on [Iframely’s X embed demo](https://iframely.com/domains/x-formely-twitter). The post ID is `1344009123004747778`.
- The extension serves its bundled widget script for both widget hosts and sends frame requests for `/embed/Tweet.html` and `/widgets/tweet[.html]` to the frontend’s supported `/embed/Tweet.html` route. The widget keeps the original quote available. Replaced the retired default with the [current official Shitter instance](https://shitter.privacy2026.st) and migrated saved copies of the exact retired URL.
- The controlled publisher fixture rendered a blockquote, a dynamic `createTweet` call, and a direct iframe in Chromium 159.0.8154.112, Edge 159.0.4402.72, and Firefox 162.0.2. It covered both widget hosts, **Both**, **Only Embedded**, and locally controlled Shitter and Nitter destinations. The alternate public Nitter instance in the upstream report returned HTTP 403.
- Chromium, Edge and Firefox also rendered the live post through the official Shitter instance on the Iframely demo.
- Reviewer steps. Open **Settings → Services → 𝕏**, enable it, select **Shitter**, and set **Both** or **Only Embedded**. Open the Iframely demo, scroll to the embed preview and confirm Shitter renders the post. Disable the service and reload to check the original site behavior. For a top-level redirect, enable **Both** and open [the original post](https://x.com/Reza_Zadeh/status/1344009123004747778).

## Build and verification

Build with Bun 1.4.5, the frozen lockfile and Info-ZIP 3.0. The candidate is version 4.0.5. The upstream Codeberg and GitHub 4.0.4 releases match byte for byte.

| Artifact | Size | Use |
| --- | ---: | --- |
| `dist/libredirect-mv3.crx` | 1,038,776 bytes | Direct distribution where sideloading is supported |
| `dist/libredirect-chromium.zip` | 1,038,183 bytes | Chrome and Edge store package |
| `dist/libredirect-firefox-unsigned.xpi` | 1,038,307 bytes | Temporary Firefox installation and Mozilla submission |
| `dist/libredirect-firefox-source.zip` | 1,030,046 bytes | Source and build instructions for Mozilla reviewers |

WOFF2 cut both release packages by about 11% relative to 4.0.4. Both fonts retain their character coverage and styles. The archives have normalized metadata and stable CSS order. All three packages matched when rebuilt from a second path and time zone. A fresh frozen install from the source ZIP produced the identical XPI. OpenSSL verified the CRX proof, the ID matches 4.0.4, and its ZIP payload matches the Chromium upload. The Firefox ID is also unchanged. The CRX key stays local.

All 254 tests passed using Bun 1.4.5, along with formatting, lint, types and RE2 checks. The rollback tests now wait for the rejection assertion after releasing the edit they paused.

Redirect classification checks original URLs before scanning configured frontends. It parses request URL properties once and keeps a cache of up to 512 parsed instance bases. A directory origin lookup uses the existing origin map directly once the revision has been indexed. On two Bun 1.4.5 microbenchmarks, median URL classification for a Wikipedia page took 17–38 μs versus 222–249 μs before the changes. A scan of a 101-entry instance list took 2–6 μs versus 73–79 μs. These measurements cover local routing code.

## Store preparation

| Store | Owner action |
| --- | --- |
| Chrome Web Store | Register a publisher, pay the one-time fee and enable Google 2-Step Verification. [Registration](https://developer.chrome.com/docs/webstore/register) · [2-Step Verification](https://developer.chrome.com/docs/webstore/program-policies/two-step-verification) |
| Edge Add-ons | Register for the Edge program in Partner Center with a Microsoft account. Registration is free. [Registration](https://learn.microsoft.com/en-us/microsoft-edge/extensions-chromium/publish/create-dev-account) |
| Firefox Add-ons | Sign in to the Add-on Developer Hub with a Mozilla account. Submit the XPI and matching source archive, then verify the Mozilla-signed XPI. [Developer Hub](https://addons.mozilla.org/developers/) · [Submission](https://extensionworkshop.com/documentation/publish/submitting-an-add-on/) |

- Resolve the optional Google/Bing interception before store submission. Chrome restricts changes to the default web search experience outside its settings override API. Mozilla restricts interception of searches destined for third-party providers. Decide whether store builds should omit automatic search interception. The current candidates preserve the existing feature. [Chrome policy FAQ](https://developer.chrome.com/docs/webstore/program-policies/quality-guidelines-faq) · [Mozilla add-on policies](https://extensionworkshop.com/documentation/publish/add-on-policies/)
- **Listing summary.** LibRedirectNG redirects supported sites, including YouTube, X and Reddit, to user-selected alternative frontends. Enable services individually, choose instances, and add exceptions for sites you want to open directly.
- Use the [README privacy policy](README.md#privacy-policy) and the [Codeberg issue tracker](https://codeberg.org/LibRedirectNG/LibRedirectNG/issues) for support. Publish the updated policy before linking it from store listings. Declare browsing activity, search terms and map location data sent to chosen frontends. Instance lists come from GitHub or Codeberg at the user’s setting. Health checks contact candidate instances without credentials.
- Explain the broad host access and request/navigation APIs for routing enabled sites and custom frontend URLs. Storage keeps local settings and state. Context menus and clipboard access support manual redirects and copying links. Chromium’s offscreen document supports copying when no extension page is open.
- Capture listing images, verify the assigned store IDs in clean profiles and document settings export/import if a store ID differs. Share verified public listings and embed settings with the Shitter maintainer after publication.

## Codeberg

The owner completed mirroring. The 4.0.4 tag and both release downloads were checked against GitHub. The local 4.0.5 changes migrate issue forms, the PR template, and CI to `.forgejo/` and remove the donation configuration and the GitHub CodeQL job. The CI steps passed locally. The hosted workflow can run after the changes reach Codeberg.

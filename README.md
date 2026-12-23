# LibRedirectNG

Redirect YouTube, 𝕏, TikTok, and other sites to alternative frontends you choose. Based on [LibRedirect 3.5.1](https://github.com/libredirect/browser_extension/tree/22bc3ac9dad0d7cd297c6994da24f8a1fcadc406).

## Install

Download the [latest release](https://codeberg.org/LibRedirectNG/LibRedirectNG/releases/latest).

- **Chromium 130+** · Install the CRX if your browser supports sideloading. To load from source, run the build below, open `chrome://extensions`, enable **Developer mode**, and select **Load unpacked** → `dist/libredirect-mv3`.
- **Firefox 143+** · Open `about:debugging#/runtime/this-firefox`, select **Load Temporary Add-on**, and choose `libredirect-firefox-unsigned.xpi`. Firefox removes temporary add-ons on restart.

## Use

Open the extension’s settings, choose a service, and select a frontend and instance. Star an instance to make it the default. For 𝕏 embeds, choose **Shitter** and set redirects to **Both** or **Only Embedded**. [Settings screenshot](assets/libredirectng-settings.png)

To bring settings over from LibRedirect, export them there and import the file in LibRedirectNG.

## Build and test

Install [Bun 1.4.5](https://github.com/oven-sh/bun/releases/tag/bun-v1.4.5) and Info-ZIP 3.0. The release packages are built on Linux x86-64.

```sh
bun install --frozen-lockfile
bun run build           # Unpacked Chromium extension
bun run pack           # Signed Chromium CRX
bun run pack:chromium  # Chrome and Edge store ZIP
bun run pack:firefox    # Unsigned Firefox XPI
```

Firefox reviewers can reproduce the XPI by running the install and Firefox pack commands from the source archive. For a stable CRX ID, keep the same private key and set `LIBREDIRECT_PACK_KEY` to its path.

See [CONTRIBUTING.md](CONTRIBUTING.md) for checks and [TEST.md](TEST.md) for browser test cases.

## Privacy Policy

LibRedirectNG resolves redirects locally and does not collect telemetry. Your browser sends the chosen frontend the data needed to open the page, such as a post ID, search term, or map coordinates. The frontend also receives your IP address and handles the request under its own policy.

Public instance lists are fetched from GitHub by default and cached locally. Choose Codeberg or disable public lists in settings. **Ping Instances** and **Auto Pick** send credential-free requests to candidate instances.

[Report an issue](https://codeberg.org/LibRedirectNG/LibRedirectNG/issues)

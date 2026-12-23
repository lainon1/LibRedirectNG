# Contributing to LibRedirectNG

Use the [issue forms](https://codeberg.org/LibRedirectNG/LibRedirectNG/issues/new/choose)
to report bugs or propose frontends. For redirect bugs, include your browser
and extension versions, the selected service and frontend, and a public
example URL with the expected destination. Remove private URL parameters and
credentials before sharing an example.

Verify any AI-assisted report against the current extension before filing it.
Include the steps you personally ran and the result you observed.

For security issues, follow the [security reporting instructions](./SECURITY.md).

Install dependencies and run the checks before opening a pull request.

```sh
bun install --frozen-lockfile
bun test
bun run check
bun run check:ts
bun lint
bun run format:check
```

Edit translations in `src/_locales/<locale>/messages.json` and keep translator
notes there. The options, popup, and notice pages keep their HTML and Svelte
sources together in `src/pages/`.

For changes to redirect rules, run `bun run test:rules` with a C++ compiler
and the RE2 development library installed. Cover the affected URL shapes
in tests, including links that should pass through. For UI changes, include
a screenshot and check both desktop and narrow layouts.

See the [build instructions](./README.md#build-and-test) for Chromium and
Firefox and [TEST.md](./TEST.md) for manual browser checks.

<script lang="ts">
  const browser = globalThis.chrome

  import GeneralIcon from "../icons/GeneralIcon.svelte"
  import ServicesIcon from "../icons/ServicesIcon.svelte"
  import AboutIcon from "../icons/AboutIcon.svelte"
  let { servicesSelected }: { servicesSelected: boolean } = $props()

  const version = browser.runtime.getManifest().version
  const upstreamVersion = version.split(".").slice(0, 3).join(".")
  const aboutLabel = browser.i18n.getMessage("about") || "About"
</script>

<div class="sidebar">
  <div class="brand">
    <img src="/assets/images/libredirect.svg" alt="" width="28" height="28" />
    <span>{browser.i18n.getMessage("extensionName")}</span>
  </div>
  <nav aria-label={browser.i18n.getMessage("settings") || "Settings"}>
    <a href="#general" aria-current={!servicesSelected ? "page" : undefined}>
      <GeneralIcon />
      <span>{browser.i18n.getMessage("general") || "General"}</span>
    </a>
    <a href="#services" aria-current={servicesSelected ? "page" : undefined}>
      <ServicesIcon />
      <span>{browser.i18n.getMessage("services") || "Services"}</span>
    </a>
  </nav>
  <div class="about">
    <a
      href="https://libredirect.manerakai.com"
      target="_blank"
      rel="noopener noreferrer"
      aria-label={aboutLabel}
      title={aboutLabel}
    >
      <AboutIcon />
      <span>{aboutLabel}</span>
    </a>
    <a href="https://github.com/libredirect/browser_extension/releases/tag/v{upstreamVersion}">v{version}</a>
  </div>
</div>

<style>
  .sidebar,
  nav {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .sidebar {
    position: sticky;
    inset-block-start: 24px;
  }

  a,
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    min-block-size: 42px;
  }

  .brand {
    margin-block-end: 10px;
    padding-inline: 8px;
    font-size: 1.125rem;
    font-weight: 750;
  }

  .brand img,
  a :global(svg) {
    flex-shrink: 0;
  }

  a {
    font-size: 0.9rem;
    text-decoration: none;
    color: var(--text);
    padding-inline: 10px;
    border-radius: 9px;
    border: 1px solid transparent;
    position: relative;
  }

  a:hover {
    background: var(--bg-secondary);
  }

  a[aria-current="page"] {
    background: color-mix(in srgb, var(--bg-panel), var(--accent-fill) 10%);
    border-color: var(--border-color);
    color: var(--active);
    font-weight: 650;
  }

  .about {
    margin-block-start: 8px;
    padding-block-start: 6px;
    border-block-start: 1px solid var(--border-color);
    color: var(--muted);
  }

  .about a {
    color: inherit;
  }

  @media (min-width: 48rem) {
    a[aria-current="page"]::before {
      content: "";
      position: absolute;
      inset-inline-start: -1px;
      inset-block: 8px;
      inline-size: 3px;
      border-radius: 4px;
      background: var(--accent-fill);
    }
  }

  @media (max-width: 47.99rem) {
    .sidebar {
      position: static;
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      align-items: center;
      gap: 8px;
    }

    nav {
      grid-column: 1 / -1;
      flex-direction: row;
    }

    nav a {
      flex: 1 1 auto;
      min-inline-size: 0;
      justify-content: center;
      gap: 6px;
      padding-inline: 6px;
    }

    nav a[aria-current="page"] {
      border-color: var(--accent-fill);
    }

    .brand {
      margin: 0;
      padding-inline: 0;
      font-size: 1rem;
    }

    .about {
      grid-row: 1;
      grid-column: 2;
      display: flex;
      align-items: center;
      margin-block-start: 0;
      padding: 0;
      border: 0;
      white-space: nowrap;
    }
  }

  @media (max-width: 32rem) {
    .about a {
      padding-inline: 6px;
    }

    .about a:first-child {
      box-sizing: border-box;
      min-inline-size: 44px;
      justify-content: center;
    }

    .about span {
      display: none;
    }
  }

  @media (pointer: coarse) {
    a {
      min-block-size: 44px;
    }
  }
</style>

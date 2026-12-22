<script lang="ts">
  const browser = globalThis.chrome

  import GeneralIcon from "../icons/GeneralIcon.svelte"
  import ServicesIcon from "../icons/ServicesIcon.svelte"
  import AboutIcon from "../icons/AboutIcon.svelte"
  import { serviceSettings, type Settings } from "../../assets/javascripts/types.ts"
  import { bundledConfig } from "../../assets/javascripts/utils.ts"
  import { serviceName } from "../i18n"
  import ServiceIcon from "../components/ServiceIcon.svelte"

  let {
    settings,
    servicesSelected,
    selectedService,
    wide,
    dark,
    onopenservice,
  }: {
    settings: Settings
    servicesSelected: boolean
    selectedService?: string
    wide: boolean
    dark: boolean
    onopenservice: () => void
  } = $props()

  const version = browser.runtime.getManifest().version
  const aboutLabel = browser.i18n.getMessage("about") || "About"
  const servicesLabel = browser.i18n.getMessage("services")
  const searchLabel = browser.i18n.getMessage("searchService")
  const onLabel = browser.i18n.getMessage("serviceOn")
  const offLabel = browser.i18n.getMessage("serviceOff")
  const services = Object.entries(bundledConfig.services).map(([value, service]) => ({
    value,
    label: serviceName(service),
  }))
  let filter = $state("")
  let visible = $derived.by(() => {
    const query = filter.trim().normalize("NFKC").toLowerCase()
    return services.filter(
      ({ label, value }) =>
        label.normalize("NFKC").toLowerCase().includes(query) ||
        (value === "twitter" && "x.com twitter".includes(query))
    )
  })
</script>

<div class="sidebar">
  <div class="brand">
    <img src="/assets/images/libredirect.svg" alt="" width="28" height="28" />
    <span>{browser.i18n.getMessage("extensionName")}</span>
  </div>
  <nav class="section-links" aria-label={browser.i18n.getMessage("settings") || "Settings"}>
    <a href="#general" aria-current={!servicesSelected ? "page" : undefined}>
      <GeneralIcon />
      <span>{browser.i18n.getMessage("general") || "General"}</span>
    </a>
    <a href="#services" aria-current={servicesSelected ? "page" : undefined}>
      <ServicesIcon />
      <span>{servicesLabel}</span>
    </a>
  </nav>
  {#if servicesSelected && (wide || !selectedService)}
    <svelte:element this={wide ? "nav" : "main"} class="service-directory" aria-label={servicesLabel}>
      {#if !wide}
        <h1>{servicesLabel}</h1>
      {/if}
      <input type="search" dir="auto" aria-label={searchLabel} placeholder={searchLabel} bind:value={filter} />
      <ul>
        {#each visible as choice (choice.value)}
          {const enabled = $derived(
            (serviceSettings(settings, choice.value) ?? bundledConfig.services[choice.value].options).enabled
          )}
          <li>
            <a
              id={"service-link-" + choice.value}
              href={"#services:" + choice.value}
              aria-current={selectedService === choice.value ? "page" : undefined}
              onclick={onopenservice}
            >
              <ServiceIcon details={choice} {dark} />
              <span class="service-label">{choice.label}</span>
              <span class={["service-state", { enabled }]}>{enabled ? onLabel : offLabel}</span>
            </a>
          </li>
        {:else}
          <li class="empty" role="status">{browser.i18n.getMessage("noSelectOptions")}</li>
        {/each}
      </ul>
    </svelte:element>
  {/if}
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
    <a href="https://github.com/lainon1/LibRedirectNG/releases/tag/v{version}">v{version}</a>
  </div>
</div>

<style>
  .sidebar,
  .section-links {
    display: flex;
    flex-direction: column;
    gap: 6px;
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

  .section-links a,
  .service-directory a {
    font-weight: 550;
  }

  a[aria-current="page"] {
    background: color-mix(in srgb, var(--bg-panel), var(--accent-fill) 10%);
    border-color: var(--border-color);
    color: var(--active);
  }

  .service-directory {
    display: grid;
    gap: 6px;
    min-inline-size: 0;
    margin-block-start: 4px;
  }

  .service-directory h1 {
    margin: 0 0 4px;
    font-size: 1.45rem;
    line-height: 1.2;
  }

  .service-directory input {
    box-sizing: border-box;
    inline-size: 100%;
    min-inline-size: 0;
    min-block-size: 38px;
    padding: 6px 9px;
    border: 1px solid var(--border-color);
    border-radius: 8px;
    background: var(--bg-panel);
    color: var(--text);
    font: inherit;
  }

  .service-directory ul {
    margin: 0;
    padding: 4px;
    list-style: none;
  }

  .service-directory a {
    min-block-size: 34px;
    padding-inline: 7px;
  }

  .service-directory a :global(img) {
    inline-size: 18px;
    block-size: 18px;
    flex: none;
  }

  .service-label {
    flex: 1;
    min-inline-size: 0;
  }

  .service-state {
    flex: none;
    color: var(--muted);
    font-size: 0.72rem;
    font-weight: 550;
    white-space: nowrap;
  }

  .service-state.enabled {
    color: var(--success);
  }

  .empty {
    padding: 8px;
    color: var(--muted);
    font-size: 0.875rem;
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
    .sidebar {
      align-self: stretch;
      padding-inline: 5px;
      overflow-y: auto;
    }

    .brand,
    .section-links,
    .about {
      flex: none;
    }

    .about {
      margin-block-start: auto;
    }

    .section-links a[aria-current="page"]::before {
      content: "";
      position: absolute;
      inset-inline-start: -1px;
      inset-block: 8px;
      inline-size: 3px;
      border-radius: 4px;
      background: var(--accent-fill);
    }

    .service-directory {
      flex: 1 0 8rem;
      grid-template-rows: auto minmax(0, 1fr);
    }

    .service-directory ul {
      overflow-y: auto;
      scrollbar-gutter: stable;
    }
  }

  @media (max-width: 47.99rem) {
    .sidebar {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      align-items: center;
      gap: 8px;
    }

    .section-links {
      grid-column: 1 / -1;
      flex-direction: row;
    }

    .section-links a {
      flex: 1 1 0;
      min-inline-size: 0;
      justify-content: center;
      gap: 6px;
      padding-inline: 6px;
    }

    .section-links a[aria-current="page"] {
      border-color: var(--accent-fill);
    }

    .service-directory {
      grid-column: 1 / -1;
      margin-block-start: 8px;
    }

    .service-directory a,
    .service-directory input {
      min-block-size: 44px;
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
    a,
    .service-directory a,
    .service-directory input {
      min-block-size: 44px;
    }
  }
</style>

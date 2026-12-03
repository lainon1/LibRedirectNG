<script lang="ts">
  import { tick } from "svelte"
  import { MediaQuery } from "svelte/reactivity"
  import { bundledConfig, style } from "../../assets/javascripts/utils.ts"
  import General from "./General/General.svelte"
  import Sidebar from "./Sidebar.svelte"
  import Services from "./Services/Services.svelte"
  import { options } from "./stores"
  import { serviceName } from "../i18n"

  const settingsError = options.error
  const prefersDark = new MediaQuery("(prefers-color-scheme: dark)")
  let dark = $derived($options?.theme === "dark" || ($options?.theme === "detect" && prefersDark.current))
  let hash = $state(window.location.hash)
  const wide = new MediaQuery("(min-width: 48rem)")
  let servicesSelected = $derived(hash === "#services" || hash.startsWith("#services:"))
  let requestedService = $derived.by(() => {
    const key = hash.startsWith("#services:") ? hash.slice("#services:".length) : ""
    return Object.hasOwn(bundledConfig.services, key) ? key : undefined
  })
  let selectedService = $derived(requestedService ?? (servicesSelected && wide.current ? "youtube" : undefined))
  let directoryScroll = 0
  let cameFromDirectory = false

  const browser = globalThis.chrome
  const servicesLabel = browser.i18n.getMessage("services")

  async function updateHash() {
    const previousService = selectedService
    const previousHash = hash
    const next = window.location.hash
    hash = next
    cameFromDirectory = previousHash === "#services" && requestedService !== undefined
    if (wide.current) {
      document.getElementById("settings-detail")?.scrollTo(0, 0)
      return
    }
    await tick()
    if (hash !== next) return
    if (next === "#services" && previousService) {
      window.scrollTo(0, directoryScroll)
      document.getElementById(`service-link-${previousService}`)?.focus({ preventScroll: true })
    } else if (selectedService) {
      window.scrollTo(0, 0)
      document.getElementById("service-title")?.focus({ preventScroll: true })
    }
  }
</script>

<svelte:window onhashchange={updateHash} />

{#if $options}
  <div class="layout" style={style(dark)}>
    <Sidebar
      settings={$options}
      {servicesSelected}
      {selectedService}
      wide={wide.current}
      {dark}
      onopenservice={() => {
        if (!wide.current) directoryScroll = window.scrollY
      }}
    />
    {#if !servicesSelected || selectedService}
      <main id="settings-detail">
        {#if selectedService}
          {#if !wide.current}
            <a
              class="back"
              href="#services"
              onclick={event => {
                if (!cameFromDirectory || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
                event.preventDefault()
                window.history.back()
              }}
            >
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
                <path
                  d="M13 8H3m4 4L3 8l4-4"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
              </svg>
              {servicesLabel}
            </a>
          {/if}
          <h1 id="service-title" tabindex="-1">{serviceName(bundledConfig.services[selectedService])}</h1>
          <Services settings={$options} {selectedService} {dark} />
        {:else}
          <h1>{browser.i18n.getMessage("general")}</h1>
          <General settings={$options} />
        {/if}
      </main>
    {/if}
  </div>
{:else if $settingsError}
  <p role="alert">{browser.i18n.getMessage("settingsLoadFailed")}</p>
  <button type="button" onclick={() => window.location.reload()}>{browser.i18n.getMessage("tryAgain")}</button>
{:else}
  <p>{browser.i18n.getMessage("loading")}</p>
{/if}

<style>
  :global(body) {
    margin: 0;
  }

  .layout {
    min-block-size: 100dvh;
    display: grid;
    grid-template-columns: minmax(12rem, 15rem) minmax(0, 47rem);
    gap: clamp(20px, 3vw, 38px);
    align-content: start;
    align-items: start;
    padding: clamp(16px, 4vw, 44px) clamp(12px, 4vw, 38px);
    justify-content: center;
    font-family: "Inter", sans-serif;
    box-sizing: border-box;
    font-size: 16px;
    background-color: var(--bg-main);
    color: var(--text);
    overflow-wrap: anywhere;
  }

  main {
    min-inline-size: 0;
  }

  h1 {
    margin: 0 0 18px;
    font-size: clamp(1.45rem, 2.7vw, 1.9rem);
    line-height: 1.2;
    letter-spacing: -0.025em;
  }

  .back {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-block-size: 44px;
    margin-block: -8px 4px;
    color: var(--text);
    font-weight: 600;
    text-decoration: none;
  }

  .back:hover {
    text-decoration: underline;
  }

  .back:dir(rtl) svg {
    transform: scaleX(-1);
  }

  :global(.layout :focus-visible) {
    outline: 2px solid var(--active);
    outline-offset: 3px;
  }

  :global(.layout .svelte_select .empty) {
    text-align: var(--list-empty-text-align, center);
    padding: var(--list-empty-padding, 20px 0);
  }

  @media (min-width: 48rem) {
    .layout {
      block-size: 100dvh;
      grid-template-rows: minmax(0, 1fr);
    }

    main {
      align-self: stretch;
      padding-inline: 5px;
      overflow: auto;
      scrollbar-gutter: stable;
    }
  }

  @media (max-width: 47.99rem) {
    :global(html) {
      scrollbar-gutter: stable;
    }

    .layout {
      grid-template-columns: minmax(0, 47rem);
      gap: 20px;
    }
  }
</style>

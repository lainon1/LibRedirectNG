<script lang="ts">
  import { MediaQuery } from "svelte/reactivity"
  import { style } from "../../assets/javascripts/utils.ts"
  import General from "./General/General.svelte"
  import Sidebar from "./Sidebar.svelte"
  import Services from "./Services/Services.svelte"
  import { options } from "./stores"

  const settingsError = options.error
  const prefersDark = new MediaQuery("(prefers-color-scheme: dark)")
  let dark = $derived($options?.theme === "dark" || ($options?.theme === "detect" && prefersDark.current))
  let hash = $state(window.location.hash)
  let servicesSelected = $derived(hash === "#services" || hash.startsWith("#services:"))

  const browser = globalThis.chrome
</script>

<svelte:window onhashchange={() => (hash = window.location.hash)} />

{#if $options}
  <div class="layout" style={style(dark)}>
    <Sidebar {servicesSelected} />
    <main>
      <h1>
        {servicesSelected
          ? browser.i18n.getMessage("services") || "Services"
          : browser.i18n.getMessage("general") || "General"}
      </h1>
      {#if servicesSelected}
        <Services settings={$options} {hash} {dark} />
      {:else}
        <General settings={$options} />
      {/if}
    </main>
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
    grid-template-columns: minmax(10rem, 12rem) minmax(0, 47rem);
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

  :global(.layout :focus-visible) {
    outline: 2px solid var(--active);
    outline-offset: 3px;
  }

  :global(.layout .svelte_select .empty) {
    text-align: var(--list-empty-text-align, center);
    padding: var(--list-empty-padding, 20px 0);
  }

  @media (max-width: 47.99rem) {
    .layout {
      grid-template-columns: minmax(0, 47rem);
      gap: 20px;
    }
  }
</style>

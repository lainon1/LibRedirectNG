<script lang="ts">
  import { MediaQuery } from "svelte/reactivity"
  import { style } from "../../assets/javascripts/utils.ts"
  import Buttons from "./Buttons.svelte"
  import { options } from "./stores"

  const browser = globalThis.chrome
  const settingsError = options.error
  const prefersDark = new MediaQuery("(prefers-color-scheme: dark)")
  let dark = $derived($options?.theme === "dark" || ($options?.theme === "detect" && prefersDark.current))
  let themeStyle = $derived(style(dark))
  $effect(() => {
    document.body.style.cssText = themeStyle
  })
</script>

{#if $options}
  <div class="main">
    <Buttons settings={$options} {dark} />
  </div>
{:else if $settingsError}
  <p role="alert">{browser.i18n.getMessage("settingsLoadFailed")}</p>
{:else}
  <p>{browser.i18n.getMessage("loading")}</p>
{/if}

<style>
  :global(body) {
    inline-size: 18rem;
    max-inline-size: 100%;
    margin: 0 auto;
    padding: 0;
    box-sizing: border-box;
    background-color: var(--bg-main);
  }

  div {
    padding: 8px 10px;
    font-family: "Inter", sans-serif;
    font-size: 14px;
    background-color: var(--bg-main);
    color: var(--text);
    overflow-wrap: anywhere;
  }
  :global(.main :focus-visible) {
    outline: 2px solid var(--active);
    outline-offset: 2px;
  }
</style>

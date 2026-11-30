<script lang="ts">
  import { MediaQuery } from "svelte/reactivity"
  import { configuredInstances } from "../../assets/javascripts/types.ts"
  import utils, { style } from "../../assets/javascripts/utils.ts"
  import type { NavigationMessage, NavigationResponse } from "../../assets/javascripts/types.ts"
  import { options } from "./stores"
  import Button from "../components/Button.svelte"
  import AutoPickIcon from "../icons/AutoPickIcon.svelte"

  const browser = globalThis.chrome
  const settingsError = options.error
  const prefersDark = new MediaQuery("(prefers-color-scheme: dark)")
  let dark = $derived($options?.theme === "dark" || ($options?.theme === "detect" && prefersDark.current))
  let autoPicking = $state(false)
  let error = $state("")

  const params = new URLSearchParams(window.location.search)
  const source = params.get("url")
  const oldUrl = source ? URL.parse(source) : null

  async function autoPick() {
    const frontend = params.get("frontend")
    if (!frontend || !$options || autoPicking) return false
    autoPicking = true
    error = ""
    try {
      const redirects = await utils.getList($options)
      if (!redirects || redirects === "disabled") return false
      const clearnet = redirects[frontend]?.clearnet
      if (!clearnet?.length) return false
      const instance = await utils.autoPickInstance(clearnet)
      if (!instance) return false
      const instances = configuredInstances($options, frontend) ?? []
      await options.save(frontend, [...new Set([...instances, instance])])
      return true
    } finally {
      autoPicking = false
    }
  }

  async function redirectUrl(enable = false) {
    if (!oldUrl) return
    const request: NavigationMessage = { message: "retryNavigation", url: oldUrl.href, enable }
    try {
      const result = (await browser.runtime.sendMessage(request)) as NavigationResponse | undefined
      if (result?.url) {
        window.open(result.url, "_self")
        return
      }
    } catch (problem) {
      console.error(problem)
    }
    error = browser.i18n.getMessage("redirectFailed")
  }
</script>

{#if $options}
  <div class="main" style={style(dark)}>
    {#if params.get("message") == "disabled"}
      <div>
        <h1>{browser.i18n.getMessage("mv3RulesDisabled")}</h1>
        {#if error}
          <p role="status">{error}</p>
        {/if}
        <Button onclick={() => redirectUrl(true)}>
          {browser.i18n.getMessage("enable") || "Enable"}
        </Button>
      </div>
    {:else if params.get("message") == "no_instance"}
      <div>
        {#if error}
          <p role="status">{error}</p>
        {/if}
        <h1>{browser.i18n.getMessage("noSelectedInstances")}</h1>
        <Button
          onclick={async () => {
            if (await autoPick()) await redirectUrl()
            else error = browser.i18n.getMessage("autoPickFailed")
          }}
          disabled={autoPicking}
        >
          <AutoPickIcon class="margin margin_{document.body.dir}" />
          {browser.i18n.getMessage("autoPickInstance") || "Auto Pick Instance"}
        </Button>
      </div>
    {/if}
  </div>
{:else if $settingsError}
  <p role="alert">{browser.i18n.getMessage("settingsLoadFailed")}</p>
{:else}
  <p>{browser.i18n.getMessage("loading")}</p>
{/if}

<style>
  :global(body) {
    margin: 0;
  }

  div.main {
    min-block-size: 100dvh;
    display: grid;
    grid-template-columns: minmax(0, 800px);
    align-content: start;
    padding: clamp(16px, 5vw, 50px);
    justify-content: center;
    font-family: "Inter", sans-serif;
    box-sizing: border-box;
    font-size: 16px;
    background-color: var(--bg-main);
    color: var(--text);
    overflow-wrap: anywhere;
  }

  :global(.margin) {
    margin-right: 10px;
    margin-left: 0;
  }
  :global(.margin_rtl) {
    margin-right: 0;
    margin-left: 10px;
  }
</style>

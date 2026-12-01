<script lang="ts">
  import { onDestroy } from "svelte"
  import { MediaQuery } from "svelte/reactivity"
  import utils, { style } from "../../assets/javascripts/utils.ts"
  import type { NavigationMessage, NavigationResponse } from "../../assets/javascripts/types.ts"
  import { options } from "./stores"
  import { probeInstance } from "../instance-probe.ts"
  import Button from "../components/Button.svelte"
  import AutoPickIcon from "../icons/AutoPickIcon.svelte"

  const browser = globalThis.chrome
  const settingsError = options.error
  const prefersDark = new MediaQuery("(prefers-color-scheme: dark)")
  let dark = $derived($options?.theme === "dark" || ($options?.theme === "detect" && prefersDark.current))
  let autoPicking = $state(false)
  let error = $state("")
  const probeController = new AbortController()
  onDestroy(() => probeController.abort())

  const params = new URLSearchParams(window.location.search)
  const source = params.get("url")
  const oldUrl = source ? URL.parse(source) : null
  type RetryOptions = Pick<Extract<NavigationMessage, { message: "retryNavigation" }>, "enable" | "picked">

  async function autoPick() {
    const frontend = params.get("frontend")
    if (!frontend || !$options || autoPicking) return
    autoPicking = true
    error = ""
    try {
      const { signal } = probeController
      const picked = await utils.pickPublicInstance($options.fetchInstances, frontend, { signal, probe: probeInstance })
      if (signal.aborted) return
      if ("error" in picked) {
        error = browser.i18n.getMessage(picked.error)
        return
      }
      await options.updateList(frontend, current => [...current, picked.instance])
      await redirectUrl({ picked: { frontend, instance: picked.instance } })
    } catch (problem) {
      console.error(problem)
      error = browser.i18n.getMessage("settingsSaveFailed")
    } finally {
      autoPicking = false
    }
  }

  async function redirectUrl(retry: RetryOptions) {
    if (!oldUrl) return
    const request: NavigationMessage = { message: "retryNavigation", url: oldUrl.href, ...retry }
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
        <Button onclick={() => redirectUrl({ enable: true })}>
          {browser.i18n.getMessage("enable") || "Enable"}
        </Button>
      </div>
    {:else if params.get("message") == "no_instance"}
      <div>
        {#if error}
          <p role="status">{error}</p>
        {/if}
        <h1>{browser.i18n.getMessage("noSelectedInstances")}</h1>
        <Button onclick={autoPick} disabled={autoPicking}>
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

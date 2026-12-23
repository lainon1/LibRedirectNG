<script lang="ts">
  import { onDestroy } from "svelte"
  import { MediaQuery } from "svelte/reactivity"
  import utils, { style } from "../../assets/javascripts/utils.ts"
  import { isVirtual } from "../../assets/javascripts/targets.ts"
  import { getSettingsGeneration } from "../../assets/javascripts/settings.ts"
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
  let navigationPending = $state(false)
  let error = $state("")
  const probeController = new AbortController()
  onDestroy(() => probeController.abort())

  const params = new URLSearchParams(window.location.search)
  const source = params.get("url")
  const oldUrl = source ? URL.parse(source) : null
  const canOpenOriginal = oldUrl && (oldUrl.protocol === "https:" || oldUrl.protocol === "http:") && !isVirtual(oldUrl)
  type RetryOptions = Pick<Extract<NavigationMessage, { message: "retryNavigation" }>, "enable" | "picked">

  async function autoPick() {
    const frontend = params.get("frontend")
    if (!frontend || !$options || !oldUrl || autoPicking) return
    const source = $options.fetchInstances
    autoPicking = true
    error = ""
    try {
      const { signal } = probeController
      const generation = await getSettingsGeneration()
      if (signal.aborted) return
      const picked = await utils.pickPublicInstance(source, frontend, { signal, probe: probeInstance })
      if (signal.aborted) return
      if ("error" in picked) {
        error = browser.i18n.getMessage(picked.error)
        return
      }
      await redirectUrl({ picked: { frontend, instance: picked.instance, context: { generation, source } } })
    } catch (problem) {
      console.error(problem)
      error = browser.i18n.getMessage("settingsSaveFailed")
    } finally {
      autoPicking = false
    }
  }

  function redirectUrl(retry: RetryOptions) {
    if (oldUrl) return requestNavigation({ message: "retryNavigation", url: oldUrl.href, ...retry })
  }

  async function requestNavigation(
    request: Extract<NavigationMessage, { message: "retryNavigation" | "openOriginalFromNotice" }>
  ) {
    if (navigationPending) return
    navigationPending = true
    error = ""
    try {
      const result = (await browser.runtime.sendMessage(request)) as NavigationResponse | undefined
      if (result?.url) {
        if (request.message === "openOriginalFromNotice") window.location.replace(result.url)
        else window.open(result.url, "_self")
        return
      }
    } catch (problem) {
      console.error(problem)
    } finally {
      navigationPending = false
    }
    error = browser.i18n.getMessage("redirectFailed")
  }
</script>

{#if $options}
  <div class="main" style={style(dark)}>
    {#if params.get("message") === "disabled"}
      <div>
        <h1>{browser.i18n.getMessage("mv3RulesDisabled")}</h1>
        {#if error}
          <p role="status">{error}</p>
        {/if}
        <Button disabled={navigationPending} onclick={() => redirectUrl({ enable: true })}>
          {browser.i18n.getMessage("enable") || "Enable"}
        </Button>
      </div>
    {:else if params.get("message") === "incognito_only"}
      <div>
        <h1>{browser.i18n.getMessage("mv3RulesIncognito")}</h1>
        <Button onclick={() => browser.runtime.openOptionsPage()}>
          {browser.i18n.getMessage("settings") || "Settings"}
        </Button>
      </div>
    {:else if params.get("message") === "no_instance"}
      <div>
        {#if error}
          <p role="status">{error}</p>
        {/if}
        <h1>{browser.i18n.getMessage("noSelectedInstances")}</h1>
        {#if $options.fetchInstances === "disable"}
          <p>{browser.i18n.getMessage("publicInstancesDisabled")}</p>
        {/if}
        <div class="notice-actions">
          {#if $options.fetchInstances !== "disable"}
            <Button onclick={autoPick} disabled={autoPicking || navigationPending}>
              <AutoPickIcon class="margin margin_{document.body.dir}" />
              {browser.i18n.getMessage("autoPickInstance") || "Auto Pick Instance"}
            </Button>
          {/if}
          <Button onclick={() => browser.runtime.openOptionsPage()}>{browser.i18n.getMessage("settings")}</Button>
          {#if oldUrl}
            <Button disabled={autoPicking || navigationPending} onclick={() => redirectUrl({})}>
              {browser.i18n.getMessage("tryAgain")}
            </Button>
          {/if}
          {#if canOpenOriginal}
            <Button
              disabled={navigationPending}
              onclick={() => requestNavigation({ message: "openOriginalFromNotice" })}
              >{browser.i18n.getMessage("redirectToOriginal")}</Button
            >
          {/if}
        </div>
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

  .notice-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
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

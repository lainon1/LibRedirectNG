<script lang="ts">
  import { configuredInstances } from "../../assets/javascripts/types.ts"
  import type { InstanceSwitchRequest, Settings } from "../../assets/javascripts/types.ts"
  const browser = globalThis.chrome

  import Label from "../components/Label.svelte"
  import CopyIcon from "../icons/CopyIcon.svelte"
  import RedirectToOriginalIcon from "../icons/RedirectToOriginalIcon.svelte"
  import RedirectIcon from "../icons/RedirectIcon.svelte"
  import SwitchInstanceIcon from "../icons/SwitchInstanceIcon.svelte"
  import SettingsIcon from "../icons/SettingsIcon.svelte"
  import { options } from "./stores"
  import { onMount } from "svelte"
  import { canRedirect, previousInstanceRequest, tabActions } from "../../assets/javascripts/service-selection.ts"
  import Switch from "./components/Switch.svelte"
  import AutoPickIcon from "../icons/AutoPickIcon.svelte"
  import utils, { bundledConfig, findInstance } from "../../assets/javascripts/utils.ts"

  let { settings, dark }: { settings: Settings; dark: boolean } = $props()
  let url = $state.raw<URL>()
  let previousInstance = $state.raw<InstanceSwitchRequest>()
  let actions = $derived(url ? tabActions(url, settings, bundledConfig) : undefined)
  let canSwitch = $derived(actions?.canSwitch ?? false)
  let redirectToOriginal = $derived(actions?.original)
  let tabId: number | undefined
  let frontend = $derived(actions?.selection?.frontend)
  let service = $derived(actions?.selection?.service)
  let redirect = $derived(!!(url && canRedirect(url, settings, bundledConfig)))
  let instances = $derived(frontend ? (configuredInstances(settings, frontend) ?? []) : [])
  let pinned = $derived([...new Set(settings.popupServices)].filter(key => key !== service))
  let openActions = $state<string>()

  function toggleActions(key: string) {
    openActions = openActions === key ? undefined : key
  }

  onMount(() => {
    void loadTab().catch(console.error)
  })

  async function loadTab() {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true })
    if (!tab?.url || tab.id === undefined) return
    const pageUrl = URL.parse(tab.url)
    if (!pageUrl) return
    tabId = tab.id
    url = pageUrl
    previousInstance = await previousInstanceRequest(pageUrl, settings, bundledConfig)
  }

  let autoPicking = $state(false)
  let autoPickError = $state("")
  let actionPending = $state(false)
  let actionError = $state(false)
  async function autoPick(removeCurrent = false) {
    if (!frontend || !url || autoPicking) return
    const selectedFrontend = frontend
    const current = url
    autoPicking = true
    autoPickError = ""
    try {
      const directory = await utils.getInstanceDirectory(settings.fetchInstances)
      const clearnet = directory?.list[selectedFrontend]?.clearnet ?? []
      const instance = await utils.autoPickInstance(clearnet, current)
      if (!instance) {
        autoPickError = browser.i18n.getMessage("autoPickFailed")
        return
      }
      let previous: string | undefined
      await options.updateList(selectedFrontend, configured => {
        const match = findInstance(current, configured)
        previous = match ? configured[match.index] : undefined
        const latest = removeCurrent && match ? configured.filter((_, index) => index !== match.index) : configured
        return [...latest, instance]
      })
      return { previous }
    } finally {
      autoPicking = false
    }
  }

  async function removeInstance() {
    if (!url || !frontend) return
    const match = findInstance(url, instances)
    if (!match) return
    const previous = instances[match.index]
    await options.updateList(frontend, current => current.filter(instance => instance !== previous))
    return previous
  }

  async function execute(action: "redirect" | "reverse" | "switchInstance", switchRequest?: InstanceSwitchRequest) {
    if (!url || tabId === undefined || actionPending) return
    actionPending = true
    actionError = false
    try {
      const reply = await browser.runtime.sendMessage({
        message: action,
        tabId,
        expectedUrl: url.href,
        ...switchRequest,
      })
      if (reply?.ready) window.close()
      else actionError = true
    } catch {
      actionError = true
    } finally {
      actionPending = false
    }
  }

  function switchService(service: string) {
    return execute("switchInstance", { service })
  }
</script>

<svelte:document
  onclick={event => {
    if (openActions && event.target instanceof Element && !event.target.closest("[data-service-actions]")) {
      openActions = undefined
    }
  }}
/>

<header class="toolbar">
  <img src="/assets/images/libredirect.svg" alt="" width="24" height="24" />
  <h1>{browser.i18n.getMessage("extensionName")}</h1>
  <button
    type="button"
    class="settings"
    aria-label={browser.i18n.getMessage("settings") || "Settings"}
    title={browser.i18n.getMessage("settings") || "Settings"}
    onclick={async () => {
      await browser.tabs.create({ url: browser.runtime.getURL("pages/options/index.html") })
      window.close()
    }}
  >
    <SettingsIcon />
  </button>
</header>

{#if redirect || (service && frontend) || redirectToOriginal || previousInstance}
  <div class="actions">
    {#if previousInstance}
      <button
        type="button"
        class="interactive"
        disabled={actionPending}
        onclick={() => execute("switchInstance", previousInstance)}
      >
        <Label class="margin">{browser.i18n.getMessage("switchInstance")}</Label>
        <SwitchInstanceIcon />
      </button>
    {/if}
    {#if redirect}
      <button type="button" class="interactive primary" disabled={actionPending} onclick={() => execute("redirect")}>
        <Label class="margin">{browser.i18n.getMessage("redirect") || "Redirect"}</Label>
        <RedirectIcon />
      </button>
    {/if}

    {#if service && frontend}
      {#if instances.length > 1}
        {#if canSwitch}
          <button type="button" class="interactive" disabled={actionPending} onclick={() => execute("switchInstance")}>
            <Label class="margin">{browser.i18n.getMessage("switchInstance") || "Switch Instance"}</Label>
            <SwitchInstanceIcon />
          </button>
        {/if}
        <button
          type="button"
          class="interactive"
          disabled={actionPending}
          onclick={async () => {
            if (!url) return
            const previous = await removeInstance()
            await execute("switchInstance", { service, frontend: frontend ?? undefined, previousInstance: previous })
          }}
        >
          <Label class="margin">
            {browser.i18n.getMessage("remove")}
            +
            {browser.i18n.getMessage("switchInstance") || "Switch Instance"}
          </Label>
          <SwitchInstanceIcon />
        </button>
      {:else}
        <button
          type="button"
          class="interactive"
          disabled={autoPicking || actionPending}
          onclick={async () => {
            const result = await autoPick(true)
            if (result && url) {
              await execute("switchInstance", {
                service,
                frontend: frontend ?? undefined,
                previousInstance: result.previous,
              })
            }
          }}
        >
          <Label class="margin">
            {browser.i18n.getMessage("remove")}
            +
            {browser.i18n.getMessage("autoPickInstance") || "Auto Pick Instance"}
          </Label>
          <AutoPickIcon />
        </button>
        <button
          type="button"
          class="interactive"
          disabled={autoPicking || actionPending}
          onclick={async () => {
            const result = await autoPick()
            if (result && url) {
              await execute("switchInstance", {
                service,
                frontend: frontend ?? undefined,
                previousInstance: result.previous,
              })
            }
          }}
        >
          <Label class="margin">
            {browser.i18n.getMessage("autoPickInstance") || "Auto Pick Instance"}
          </Label>
          <AutoPickIcon />
        </button>
      {/if}
    {/if}

    {#if redirectToOriginal}
      <button
        type="button"
        class="interactive"
        onclick={() => {
          if (redirectToOriginal) {
            void navigator.clipboard.writeText(redirectToOriginal).catch(() => {
              actionError = true
            })
          }
        }}
      >
        <Label class="margin">{browser.i18n.getMessage("copyOriginal") || "Copy Original"}</Label>
        <CopyIcon />
      </button>
      <button type="button" class="interactive" disabled={actionPending} onclick={() => execute("reverse")}>
        <Label class="margin">{browser.i18n.getMessage("redirectToOriginal") || "Redirect to Original"}</Label>
        <RedirectToOriginalIcon />
      </button>
    {/if}

    {#if autoPickError}
      <p class="error" role="status">{autoPickError}</p>
    {/if}
    {#if actionError}
      <p class="error" role="alert">{browser.i18n.getMessage("popupActionFailed")}</p>
    {/if}
  </div>
{/if}

{#if service || pinned.length}
  <div class="service-list">
    {#if service}
      <section class="current-service">
        <h2>{browser.i18n.getMessage("popupCurrentService") || "Current service"}</h2>
        <Switch
          serviceKey={service}
          {settings}
          {dark}
          {actionPending}
          switchAvailable={canSwitch}
          actionsOpen={openActions === service}
          ontoggleactions={toggleActions}
          onswitch={switchService}
        />
      </section>
    {/if}
    {#if pinned.length}
      <section class="pinned-services">
        <h2>{browser.i18n.getMessage("services") || "Services"}</h2>
        {#each pinned as serviceKey (serviceKey)}
          <Switch
            {serviceKey}
            {settings}
            {dark}
            {actionPending}
            actionsOpen={openActions === serviceKey}
            ontoggleactions={toggleActions}
            onswitch={switchService}
          />
        {/each}
      </section>
    {/if}
  </div>
{/if}

<style>
  .toolbar {
    display: flex;
    align-items: center;
    gap: 8px;
    padding-block-end: 8px;
    border-block-end: 1px solid var(--border-color);
  }

  h1 {
    font-size: 1rem;
    margin: 0;
  }

  .actions {
    display: grid;
    gap: 4px;
    margin-block: 8px;
  }

  .service-list {
    display: grid;
    gap: 7px;
    margin-block-start: 9px;
  }

  .service-list h2 {
    margin: 3px 8px 1px;
    padding-block: 4px 2px;
    color: var(--muted);
    font-size: 0.75rem;
    font-weight: 650;
  }

  .current-service {
    border: 1px solid var(--border-color);
    border-inline-start: 3px solid var(--accent-fill);
    border-radius: 10px;
    background: color-mix(in srgb, var(--bg-panel), var(--accent-fill) 7%);
    padding-inline: 5px;
    padding-block-end: 2px;
  }

  .pinned-services {
    border: 1px solid var(--border-color);
    border-radius: 10px;
    background: var(--bg-panel);
    padding-inline: 5px;
    padding-block-end: 2px;
  }

  .error {
    color: var(--danger);
    margin: 4px;
    font-size: 0.85rem;
    line-height: 1.45;
  }

  button {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
    min-height: 38px;
    padding: 6px 8px;
    border: 1px solid transparent;
    border-radius: 8px;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: start;
  }

  button.settings {
    inline-size: 34px;
    min-block-size: 34px;
    justify-content: center;
    margin-inline-start: auto;
    padding: 4px;
    cursor: pointer;
  }

  button.primary {
    background: var(--accent-fill);
    color: var(--accent-ink);
    font-weight: 700;
  }

  button:not(.primary):hover:enabled {
    background: var(--bg-secondary);
  }

  button.primary:hover:enabled {
    color: var(--accent-ink);
    border-color: currentColor;
  }

  @media (pointer: coarse) {
    button {
      min-height: 44px;
    }
    button.settings {
      inline-size: 44px;
      min-block-size: 44px;
    }
  }

  button.interactive {
    transition: 0.1s;
  }
  button.interactive:hover:enabled {
    cursor: pointer;
  }

  button.interactive:not(.primary):hover:enabled {
    color: var(--active);
  }
  button.interactive:active:enabled {
    transform: translateY(1px);
  }

  button:disabled {
    cursor: not-allowed;
    opacity: 0.5;
  }

  button:disabled:hover {
    color: var(--text);
    cursor: not-allowed;
  }

  button:disabled:active {
    transform: none;
  }

  button :global(svg) {
    flex-shrink: 0;
    width: 20px;
    height: 20px;
  }
</style>

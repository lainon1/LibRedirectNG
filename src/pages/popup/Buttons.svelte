<script lang="ts">
  import { configuredInstances } from "../../assets/javascripts/types.ts"
  import type {
    InstanceSwitchRequest,
    NavigationMessage,
    PreviousInstance,
    RedirectAvailability,
    RedirectInstanceChoice,
    Settings,
  } from "../../assets/javascripts/types.ts"
  import { getSettingsGeneration } from "../../assets/javascripts/settings.ts"
  const browser = globalThis.chrome

  import CopyIcon from "../icons/CopyIcon.svelte"
  import RedirectToOriginalIcon from "../icons/RedirectToOriginalIcon.svelte"
  import RedirectIcon from "../icons/RedirectIcon.svelte"
  import SwitchInstanceIcon from "../icons/SwitchInstanceIcon.svelte"
  import SettingsIcon from "../icons/SettingsIcon.svelte"
  import { onMount } from "svelte"
  import { canChooseRedirectInstance, planRedirect, tabActions } from "../../assets/javascripts/service-selection.ts"
  import Select from "../components/Select.svelte"
  import Switch from "./components/Switch.svelte"
  import AutoPickIcon from "../icons/AutoPickIcon.svelte"
  import { probeInstance } from "../instance-probe.ts"
  import utils, { bundledConfig, findInstance } from "../../assets/javascripts/utils.ts"

  let { settings, dark }: { settings: Settings; dark: boolean } = $props()
  let url = $state.raw<URL>()
  let previousInstance = $state.raw<PreviousInstance>()
  let actions = $derived(url ? tabActions(url, settings, bundledConfig, previousInstance) : undefined)
  let canSwitch = $derived(actions?.canSwitch ?? false)
  let redirectToOriginal = $derived(actions?.original)
  let tabId = $state<number>()
  let frontend = $derived(actions?.selection?.frontend)
  let manualPlan = $derived.by(() => {
    const plan = url && planRedirect(url, "main_frame", null, false, true, settings, bundledConfig)
    return typeof plan === "object" ? plan : undefined
  })
  let service = $derived(actions?.selection?.service ?? manualPlan?.service)
  let canAutoPick = $derived(
    !!(
      service &&
      frontend &&
      settings.fetchInstances !== "disable" &&
      bundledConfig.services[service].frontends[frontend]?.instanceList
    )
  )
  let manualFrontendName = $derived(manualPlan?.info?.name)
  let redirectCandidates = $derived(
    manualPlan && canChooseRedirectInstance(manualPlan)
      ? [...new Set(configuredInstances(settings, manualPlan.frontend) ?? [])]
      : []
  )
  let redirectAvailability = $derived(
    url && tabId !== undefined && manualPlan ? checkRedirect(url.href, tabId) : undefined
  )
  let instances = $derived(frontend ? (configuredInstances(settings, frontend) ?? []) : [])
  let savedInstance = $derived(url && !actions?.previous && findInstance(url, instances))
  let pinned = $derived([...new Set(settings.popupServices)].filter(key => key !== service))
  let openActions = $state<string>()
  const probeController = new AbortController()

  function toggleActions(key: string) {
    openActions = openActions === key ? undefined : key
  }

  onMount(() => {
    void loadTab().catch(console.error)
    return () => probeController.abort()
  })

  async function loadTab() {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true })
    if (!tab?.url || tab.id === undefined) return
    const pageUrl = URL.parse(tab.url)
    if (!pageUrl) return
    tabId = tab.id
    if (pageUrl.protocol === "http:" || pageUrl.protocol === "https:") {
      const request: NavigationMessage = { message: "getPreviousInstance", tabId, expectedUrl: pageUrl.href }
      previousInstance = await browser.runtime.sendMessage(request).catch(() => undefined)
    }
    url = pageUrl
  }

  async function checkRedirect(expectedUrl: string, tabId: number) {
    const request: NavigationMessage = { message: "getRedirectAvailability", tabId, expectedUrl }
    const reply: RedirectAvailability | undefined = await browser.runtime.sendMessage(request).catch(() => undefined)
    return reply?.ready === true ? reply : undefined
  }

  let autoPicking = $state(false)
  let autoPickError = $state("")
  let actionPending = $state(false)
  let actionError = $state(false)
  let chosenInstance = $state("")
  type PopupAction =
    | { message: "reverse" }
    | { message: "redirect"; instanceChoice?: RedirectInstanceChoice }
    | ({ message: "switchInstance" } & InstanceSwitchRequest)

  async function autoPick(removeCurrent = false) {
    if (!canAutoPick || !service || !frontend || !url || autoPicking || actionPending) return
    const selectedService = service
    const selectedFrontend = frontend
    const currentInstance =
      actions?.previous?.previousInstance ?? (savedInstance ? instances[savedInstance.index] : undefined)
    const current = currentInstance ? undefined : url
    const source = settings.fetchInstances
    autoPicking = true
    autoPickError = ""
    try {
      const { signal } = probeController
      const generation = await getSettingsGeneration()
      if (signal.aborted) return
      const picked = await utils.pickPublicInstance(source, selectedFrontend, {
        current,
        excluded: currentInstance ? [currentInstance] : undefined,
        signal,
        probe: probeInstance,
      })
      if (signal.aborted) return
      if ("error" in picked) {
        autoPickError = browser.i18n.getMessage(picked.error)
        return
      }
      await execute({
        message: "switchInstance",
        service: selectedService,
        frontend: selectedFrontend,
        preferredInstance: picked.instance,
        addPreferredInstance: true,
        removeCurrent,
        pickContext: { generation, source },
      })
    } catch (problem) {
      console.error(problem)
      actionError = true
    } finally {
      autoPicking = false
    }
  }

  async function execute(action: PopupAction) {
    if (!url || tabId === undefined || actionPending) return
    actionPending = true
    actionError = false
    try {
      const reply = await browser.runtime.sendMessage({
        ...action,
        tabId,
        expectedUrl: url.href,
      } satisfies NavigationMessage)
      if (reply?.ready) window.close()
      else actionError = true
    } catch {
      actionError = true
    } finally {
      actionPending = false
    }
  }

  async function copyOriginal() {
    if (!redirectToOriginal) return
    actionError = false
    try {
      await navigator.clipboard.writeText(redirectToOriginal)
    } catch {
      actionError = true
    }
  }

  function closeOnEscape(event: KeyboardEvent) {
    if (!openActions || event.key !== "Escape") return
    event.preventDefault()
    const trigger = document.querySelector<HTMLButtonElement>('button[data-service-actions][aria-expanded="true"]')
    openActions = undefined
    trigger?.focus()
  }
</script>

<svelte:document
  onkeydown={closeOnEscape}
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

{#snippet action(
  label: string,
  Icon: typeof RedirectIcon,
  run: () => void | Promise<void>,
  primary = false,
  disabled = actionPending
)}
  <button type="button" class={["interactive", { primary }]} {disabled} onclick={run}>
    <Icon />
    <span>{label}</span>
  </button>
{/snippet}

{#snippet instancePicker(candidates: string[], open: (instance: string) => Promise<void>)}
  <form
    class="instance-picker"
    onsubmit={event => {
      event.preventDefault()
      if (candidates.includes(chosenInstance)) void open(chosenInstance)
    }}
  >
    <Select
      aria-label={browser.i18n.getMessage("chooseRedirectInstance")}
      values={[
        { value: "", name: browser.i18n.getMessage("chooseRedirectInstance") },
        ...candidates.map(instance => ({ value: instance, name: instance })),
      ]}
      bind:value={chosenInstance}
      disabled={actionPending || autoPicking}
      dir="ltr"
    />
    <button
      type="submit"
      class="interactive"
      disabled={actionPending || autoPicking || !candidates.includes(chosenInstance)}
    >
      <RedirectIcon />
      {browser.i18n.getMessage("openDestination")}
    </button>
  </form>
{/snippet}

{#if service || pinned.length}
  <div class="service-list">
    {#if service}
      <section class="current-service">
        <h2>{browser.i18n.getMessage("popupCurrentService")}</h2>
        <Switch
          serviceKey={service}
          {settings}
          {dark}
          actionsOpen={openActions === service}
          ontoggleactions={toggleActions}
        >
          {#snippet primaryActions()}
            {#await redirectAvailability then redirect}
              {#if redirect}
                {const label = $derived(
                  redirect.requiresInstance
                    ? browser.i18n.getMessage("chooseRedirectInstance")
                    : manualFrontendName && !redirect.sameOrigin
                      ? browser.i18n.getMessage("openInFrontend", manualFrontendName)
                      : browser.i18n.getMessage("redirect")
                )}
                {@render action(label, RedirectIcon, () => execute({ message: "redirect" }), true)}
              {:else if canSwitch}
                {@render action(
                  browser.i18n.getMessage("switchInstance"),
                  SwitchInstanceIcon,
                  () => execute({ message: "switchInstance" }),
                  true
                )}
              {/if}
              {#if redirectToOriginal}
                {@render action(
                  browser.i18n.getMessage("redirectToOriginal"),
                  RedirectToOriginalIcon,
                  () => execute({ message: "reverse" }),
                  !redirect && !canSwitch
                )}
              {:else if canAutoPick && !canSwitch && !redirect}
                {@render action(
                  browser.i18n.getMessage("autoPickInstance"),
                  AutoPickIcon,
                  () => autoPick(),
                  true,
                  autoPicking || actionPending
                )}
              {/if}
            {/await}
          {/snippet}
          {#snippet moreActions()}
            {#if frontend && actions?.switchCandidates.length}
              {@render instancePicker(actions.switchCandidates, preferredInstance =>
                execute({ message: "switchInstance", service, frontend, preferredInstance })
              )}
            {:else if manualPlan && redirectCandidates.length}
              {const redirectFrontend = $derived(manualPlan.frontend)}
              {#await redirectAvailability then redirect}
                {#if redirect && !redirect.requiresInstance}
                  {@render instancePicker(redirectCandidates, instance =>
                    execute({ message: "redirect", instanceChoice: { frontend: redirectFrontend, instance } })
                  )}
                {/if}
              {/await}
            {/if}
            {#if redirectToOriginal}
              {@render action(browser.i18n.getMessage("copyOriginal"), CopyIcon, copyOriginal)}
              {#if canAutoPick && !canSwitch}
                {@render action(
                  browser.i18n.getMessage("autoPickInstance"),
                  AutoPickIcon,
                  () => autoPick(),
                  false,
                  autoPicking || actionPending
                )}
              {/if}
            {/if}
            {#if frontend && savedInstance && (canSwitch || canAutoPick)}
              {const replacement = $derived(browser.i18n.getMessage(canSwitch ? "switchInstance" : "autoPickInstance"))}
              {@render action(
                browser.i18n.getMessage("remove") + " + " + replacement,
                canSwitch ? SwitchInstanceIcon : AutoPickIcon,
                () =>
                  canSwitch
                    ? execute({ message: "switchInstance", service, frontend, removeCurrent: true })
                    : autoPick(true),
                false,
                autoPicking || actionPending
              )}
            {/if}
          {/snippet}
        </Switch>
        {#if autoPicking || autoPickError}
          <p class={{ error: !autoPicking }} role="status">
            {autoPicking ? browser.i18n.getMessage("loading") : autoPickError}
          </p>
        {/if}
        {#if actionError}
          <p class="error" role="alert">{browser.i18n.getMessage("popupActionFailed")}</p>
        {/if}
      </section>
    {/if}
    {#if pinned.length}
      <section class="pinned-services">
        <h2>{browser.i18n.getMessage("services")}</h2>
        {#each pinned as serviceKey (serviceKey)}
          <div class="pinned-row">
            <Switch
              {serviceKey}
              {settings}
              {dark}
              actionsOpen={openActions === serviceKey}
              ontoggleactions={toggleActions}
            />
          </div>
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

  .service-list {
    display: grid;
    gap: 9px;
    margin-block-start: 8px;
  }

  .service-list h2 {
    margin: 0 0 3px;
    color: var(--muted);
    font-size: 0.75rem;
    font-weight: 650;
  }

  .current-service {
    border-radius: 10px;
    background: var(--bg-panel);
    padding: 7px;
  }

  .pinned-row + .pinned-row {
    border-block-start: 1px solid var(--border-color);
  }

  p {
    color: var(--muted);
    margin: 4px;
    font-size: 0.85rem;
    line-height: 1.45;
  }

  .error {
    color: var(--danger);
  }

  .instance-picker {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 3px;
  }

  button {
    display: flex;
    align-items: center;
    justify-content: flex-start;
    gap: 8px;
    width: 100%;
    min-block-size: 34px;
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
      min-block-size: 44px;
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

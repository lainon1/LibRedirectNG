<script lang="ts">
  import { configuredInstances, serviceSettings } from "../../../assets/javascripts/types.ts"
  import type { Settings } from "../../../assets/javascripts/types.ts"
  const browser = globalThis.chrome

  import Checkbox from "../../components/Checkbox.svelte"
  import SwitchInstanceIcon from "../../icons/SwitchInstanceIcon.svelte"
  import Row from "./Row.svelte"
  import ServiceIcon from "../../components/ServiceIcon.svelte"
  import { options } from "../stores"
  import { bundledConfig } from "../../../assets/javascripts/utils.ts"
  import SettingsIcon from "../../icons/SettingsIcon.svelte"
  import { serviceName } from "../../i18n"

  let {
    serviceKey,
    url,
    settings,
    dark,
    actionPending,
    switchAvailable,
    actionsOpen,
    ontoggleactions,
    onswitch,
  }: {
    serviceKey: string
    url?: URL
    settings: Settings
    dark: boolean
    actionPending: boolean
    switchAvailable?: boolean
    actionsOpen: boolean
    ontoggleactions: (service: string) => void
    onswitch: (service: string) => Promise<void>
  } = $props()
  let service = $derived(bundledConfig.services[serviceKey])
  let name = $derived(serviceName(service))
  let configuration = $derived(serviceSettings(settings, serviceKey))
  let canSwitch = $derived(
    switchAvailable ?? (!!url && !!configuredInstances(settings, configuration.frontend)?.length)
  )
  const switchLabel = browser.i18n.getMessage("switchInstance") || "Switch Instance"
  const settingsLabel = browser.i18n.getMessage("settings") || "Settings"
  let moreLabel = $derived(browser.i18n.getMessage("moreServiceActions", name) || `More actions for ${name}`)
  let actionsId = $derived(`popup-actions-${serviceKey}`)
  let moreButton = $state<HTMLButtonElement>()

  function closeOnEscape(event: KeyboardEvent) {
    if (!actionsOpen || event.key !== "Escape") return
    event.preventDefault()
    event.stopPropagation()
    ontoggleactions(serviceKey)
    moreButton?.focus()
  }
</script>

<Row role="group" aria-label={name}>
  <button
    type="button"
    class="service"
    title={name}
    onclick={async () => {
      await browser.tabs.create({ url: service.url })
      window.close()
    }}
  >
    <span class="service-icon"><ServiceIcon details={{ value: serviceKey }} {dark} /></span>
    <span class="service-name">{name}</span>
  </button>
  <div class="actions">
    <Checkbox
      aria-label={browser.i18n.getMessage("enableService", name)}
      checked={configuration.enabled}
      onchange={e => {
        void options.save(serviceKey, e.currentTarget.checked, "enabled")
      }}
    />
    <button
      type="button"
      class="more-button"
      data-service-actions
      title={moreLabel}
      aria-label={moreLabel}
      aria-expanded={actionsOpen}
      aria-controls={actionsId}
      bind:this={moreButton}
      onclick={() => ontoggleactions(serviceKey)}
      onkeydown={closeOnEscape}
    >
      <span aria-hidden="true">⋯</span>
    </button>
  </div>
  <div id={actionsId} class="more-actions" hidden={!actionsOpen} data-service-actions>
    <button
      type="button"
      disabled={!canSwitch || actionPending}
      onclick={() => onswitch(serviceKey)}
      onkeydown={closeOnEscape}
    >
      <SwitchInstanceIcon />{switchLabel}
    </button>
    <button
      type="button"
      onclick={async () => {
        await browser.tabs.create({ url: browser.runtime.getURL(`pages/options/index.html#services:${serviceKey}`) })
        window.close()
      }}
      onkeydown={closeOnEscape}
    >
      <SettingsIcon />{settingsLabel}
    </button>
  </div>
</Row>

<style>
  button,
  .actions {
    display: inline-flex;
    align-items: center;
  }

  button {
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    min-block-size: 34px;
    padding: 0;
    cursor: pointer;
    border-radius: 7px;
  }

  button:hover:enabled {
    background: var(--bg-secondary);
    color: var(--active);
  }

  button:disabled {
    cursor: default;
    opacity: 0.38;
  }

  .service {
    min-inline-size: 0;
    text-align: start;
    gap: 7px;
    padding-inline: 3px;
  }

  .service-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 620;
  }

  .service-icon {
    display: inline-grid;
    place-items: center;
    inline-size: 26px;
    block-size: 26px;
    border-radius: 7px;
    background: var(--bg-secondary);
    flex-shrink: 0;
  }

  .service-icon :global(img) {
    width: 17px;
    height: 17px;
  }

  .actions {
    justify-self: end;
    gap: 3px;
  }

  .more-button {
    justify-content: center;
    min-inline-size: 30px;
    font-size: 1.2rem;
    line-height: 1;
  }

  .more-button[aria-expanded="true"] {
    background: var(--bg-secondary);
    color: var(--active);
  }

  .more-actions:not([hidden]) {
    display: grid;
  }

  .more-actions {
    grid-column: 1 / -1;
    gap: 2px;
    padding: 4px;
    border: 1px solid var(--border-color);
    border-radius: 8px;
    background: var(--bg-main);
  }

  .more-actions button {
    gap: 8px;
    padding-inline: 6px;
    text-align: start;
  }

  .more-actions :global(svg) {
    width: 18px;
    height: 18px;
    flex-shrink: 0;
  }

  @media (pointer: coarse) {
    button {
      min-block-size: 44px;
    }
    .more-button {
      min-inline-size: 44px;
    }
  }
</style>

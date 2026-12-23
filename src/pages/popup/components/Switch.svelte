<script lang="ts">
  import type { Snippet } from "svelte"
  import { serviceSettings } from "../../../assets/javascripts/types.ts"
  import type { Settings } from "../../../assets/javascripts/types.ts"
  const browser = globalThis.chrome

  import Checkbox from "../../components/Checkbox.svelte"
  import Row from "./Row.svelte"
  import ServiceIcon from "../../components/ServiceIcon.svelte"
  import { options } from "../stores"
  import { bundledConfig } from "../../../assets/javascripts/utils.ts"
  import SettingsIcon from "../../icons/SettingsIcon.svelte"
  import { serviceName } from "../../i18n"

  let {
    serviceKey,
    settings,
    dark,
    actionsOpen,
    ontoggleactions,
    primaryActions,
    moreActions,
  }: {
    serviceKey: string
    settings: Settings
    dark: boolean
    actionsOpen: boolean
    ontoggleactions: (service: string) => void
    primaryActions?: Snippet
    moreActions?: Snippet
  } = $props()
  let service = $derived(bundledConfig.services[serviceKey])
  let name = $derived(serviceName(service))
  let configuration = $derived(serviceSettings(settings, serviceKey))
  const settingsLabel = browser.i18n.getMessage("settings") || "Settings"
  let moreLabel = $derived(browser.i18n.getMessage("moreServiceActions", name) || `More actions for ${name}`)
  let actionsId = $derived(`popup-actions-${serviceKey}`)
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
      onsave={checked => options.save(serviceKey, checked, "enabled")}
    />
    <button
      type="button"
      class="more-button"
      data-service-actions
      title={moreLabel}
      aria-label={moreLabel}
      aria-expanded={actionsOpen}
      aria-controls={actionsId}
      onclick={() => ontoggleactions(serviceKey)}
    >
      <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="currentColor">
        <circle cx="4" cy="9" r="1.4" />
        <circle cx="9" cy="9" r="1.4" />
        <circle cx="14" cy="9" r="1.4" />
      </svg>
    </button>
  </div>
  <div id={actionsId} class="more-actions" hidden={!actionsOpen} data-service-actions>
    {@render moreActions?.()}
    <button
      type="button"
      onclick={async () => {
        await browser.tabs.create({ url: browser.runtime.getURL(`pages/options/index.html#services:${serviceKey}`) })
        window.close()
      }}
    >
      <SettingsIcon />{settingsLabel}
    </button>
  </div>
  {#if primaryActions}
    <div class="primary-actions">{@render primaryActions()}</div>
  {/if}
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
    min-block-size: 32px;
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
    inline-size: 24px;
    block-size: 24px;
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
    min-inline-size: 28px;
  }

  .more-button[aria-expanded="true"] {
    background: var(--bg-secondary);
    color: var(--active);
  }

  .primary-actions,
  .more-actions:not([hidden]) {
    display: grid;
  }

  .primary-actions,
  .more-actions {
    grid-column: 1 / -1;
  }

  .primary-actions:empty {
    display: none;
  }

  .more-actions {
    gap: 2px;
    padding-block-start: 4px;
    border-block-start: 1px solid var(--border-color);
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

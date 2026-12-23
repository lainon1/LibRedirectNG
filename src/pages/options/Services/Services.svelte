<script lang="ts">
  import { effectiveRedirectType, ruleRevision, selectedFrontend } from "../../../assets/javascripts/targets.ts"
  import { customDesktopProtocol } from "../../../assets/javascripts/desktop-apps.ts"
  import { privateRuleStatusKey, ruleStatusKey, serviceSettings } from "../../../assets/javascripts/types.ts"
  import type { Settings, NavigationMessage, RuleStatusSnapshot } from "../../../assets/javascripts/types.ts"
  const browser = globalThis.chrome

  import Row from "../../components/Row.svelte"
  import Label from "../../components/Label.svelte"
  import Select from "../../components/Select.svelte"
  import { options } from "../stores"
  import { bundledConfig } from "../../../assets/javascripts/utils.ts"
  import RedirectType from "./RedirectType.svelte"
  import { createSubscriber, MediaQuery } from "svelte/reactivity"
  import Instances from "./Instances.svelte"
  import SvelteSelect from "svelte-select"
  import { flip, offset, shift, size } from "@floating-ui/dom"
  import type { ComputePositionConfig } from "@floating-ui/dom"
  import { selectMessages } from "./select-messages"
  import FrontendIcon from "./FrontendIcon.svelte"
  import Checkbox from "../../components/Checkbox.svelte"
  import Input from "../../components/Input.svelte"
  import SettingsSection from "../SettingsSection.svelte"

  let { settings, selectedService, dark }: { settings: Settings; selectedService: string; dark: boolean } = $props()
  class ServiceView {
    saving = $state(false)
    saveError = $state("")
    frontendListOpen = $state(false)
    frontendFilter = $state("")
    invalidDesktopProtocol = $state(false)
    readonly service: string

    constructor(service: string) {
      this.service = service
    }
  }
  const view = $derived(new ServiceView(selectedService))
  let hideFrontendSelection = $derived(view.frontendListOpen && !view.frontendFilter)
  const compact = new MediaQuery("(max-width: 30rem)")
  let serviceConf = $derived(bundledConfig.services[selectedService])
  let serviceOptions = $derived(serviceSettings(settings, selectedService) ?? serviceConf.options)
  let frontend = $derived(serviceConf.frontends[serviceOptions.frontend])
  let instanceFrontend = $derived(selectedFrontend(serviceOptions, "sub_frame", serviceConf))
  let frontendChoices = $derived(
    Object.entries(serviceConf.frontends).map(([value, frontend]) => ({ value, label: frontend.name }))
  )
  let frontendChoice = $derived(frontendChoices.find(item => item.value === serviceOptions.frontend) ?? null)
  const searchSiteLabel = browser.i18n.getMessage("searchSiteRedirects")
  const viewportPadding = 8
  const selectorPosition: Partial<ComputePositionConfig> = {
    strategy: "fixed",
    middleware: [
      offset(5),
      flip({ padding: viewportPadding }),
      shift({ padding: viewportPadding }),
      size({
        padding: viewportPadding,
        apply({ availableHeight, elements }) {
          elements.floating.style.setProperty("--available-list-height", `${Math.max(0, availableHeight)}px`)
        },
      }),
    ],
  }
  type LocalStatus = "saving" | "disabled" | "saveFailed"
  type StatusReply = RuleStatusSnapshot | LocalStatus | "applying" | "checking" | "errorReading"
  async function setEnabled(checked: boolean) {
    const edit = view
    edit.saving = true
    edit.saveError = ""
    try {
      return await options.save(edit.service, checked, "enabled", error => {
        edit.saveError =
          error instanceof Error && error.message ? error.message : browser.i18n.getMessage("settingsSaveFailed")
      })
    } finally {
      edit.saving = false
    }
  }
  const statusMessage: NavigationMessage = { message: "getRuleStatus" }
  async function getRuleStatus(revision: string): Promise<StatusReply> {
    try {
      const reply: RuleStatusSnapshot | undefined = await browser.runtime.sendMessage(statusMessage)
      if (reply?.revision) return reply.revision === revision ? reply : "applying"
    } catch {
      return "errorReading"
    }
    return "errorReading"
  }
  const subscribeToRules = createSubscriber(update => {
    function changed(changes: Record<string, chrome.storage.StorageChange>, area: string) {
      if (area === "local" && (Object.hasOwn(changes, ruleStatusKey) || Object.hasOwn(changes, privateRuleStatusKey))) {
        update()
      }
    }
    browser.storage.onChanged.addListener(changed)
    return () => browser.storage.onChanged.removeListener(changed)
  })
  let revision = $derived(ruleRevision(bundledConfig, settings))
  let ruleStatus = $derived.by(() => {
    subscribeToRules()
    return getRuleStatus(revision)
  })
  let localStatus: LocalStatus | undefined = $derived(
    view.saving ? "saving" : view.saveError ? "saveFailed" : serviceOptions.enabled ? undefined : "disabled"
  )

  const ruleStatusDetails = {
    partial: "mv3RulesPartial",
    unavailable: "mv3RulesUnavailable",
    error: "mv3RulesError",
    applying: "mv3RulesApplying",
    checking: "mv3RulesChecking",
    errorReading: "mv3RulesStatusUnavailable",
  }
</script>

{#snippet statusLine(reply: StatusReply)}
  {const status = $derived(typeof reply === "object" ? (reply.status[selectedService] ?? "unavailable") : reply)}
  {const pending = $derived(status === "checking" || status === "applying")}
  {const active = $derived(status === "active" || status === "incognito")}
  {const warning = $derived(!active && !pending && status !== "saving" && status !== "disabled")}
  {const label = $derived(
    status === "active"
      ? "serviceStatusActive"
      : status === "incognito"
        ? "serviceStatusPrivate"
        : status === "disabled"
          ? "serviceOff"
          : status === "saving"
            ? "settingsSaving"
            : pending
              ? "serviceStatusPending"
              : "serviceStatusAttention"
  )}
  <span class={["status-chip", { active, warning }]}>{browser.i18n.getMessage(label)}</span>
  {#if status === "saveFailed"}
    <p class="status-detail">{view.saveError}</p>
  {:else if status !== "saving" && status !== "disabled" && status !== "active" && status !== "incognito"}
    <p class={["status-detail", { "visually-hidden": pending }]}>
      {browser.i18n.getMessage(ruleStatusDetails[status])}
    </p>
  {/if}
{/snippet}

<div class="sections">
  <SettingsSection title={browser.i18n.getMessage("settingsRedirectBehavior")}>
    <div class="enable-setting">
      {#key selectedService}
        <Checkbox
          id="service-enabled"
          aria-describedby="service-rule-status"
          label={browser.i18n.getMessage("enable") || "Enable"}
          checked={serviceOptions.enabled}
          onsave={setEnabled}
        />
      {/key}
      <div id="service-rule-status" class="rule-status" role="status">
        {#await ruleStatus}
          {@render statusLine(localStatus ?? "checking")}
        {:then reply}
          {@render statusLine(localStatus ?? reply)}
        {/await}
      </div>
    </div>

    <Row>
      {#key selectedService}
        <Checkbox
          label={browser.i18n.getMessage("showInPopup") || "Show in popup"}
          checked={settings.popupServices.includes(selectedService)}
          onsave={checked => {
            const service = selectedService
            return options.updateList("popupServices", current =>
              checked ? [...current, service] : current.filter(value => value !== service)
            )
          }}
        />
      {/key}
    </Row>

    <Row>
      <Label>{browser.i18n.getMessage("frontend")}</Label>
      <div class="selector">
        {#key selectedService}
          {#if compact.current}
            <Select
              aria-label={browser.i18n.getMessage("frontend")}
              value={serviceOptions.frontend}
              values={frontendChoices.map(({ value, label }) => ({ value, name: label }))}
              onsave={value => options.save(selectedService, value, "frontend")}
            />
          {:else}
            <SvelteSelect
              {...selectMessages}
              clearable={false}
              class="svelte_select"
              placeholder={browser.i18n.getMessage("search_frontend")}
              inputAttributes={{ "aria-label": browser.i18n.getMessage("frontend") || "Frontend" }}
              bind:value={frontendChoice}
              showChevron
              floatingConfig={selectorPosition}
              bind:listOpen={view.frontendListOpen}
              bind:filterText={view.frontendFilter}
              onselect={async item => {
                if (typeof item.value !== "string") return
                const edit = view
                if (
                  !(await options.save(edit.service, item.value, "frontend")) &&
                  edit === view &&
                  frontendChoice?.value === item.value
                ) {
                  frontendChoice = frontendChoices.find(choice => choice.value === serviceOptions.frontend) ?? null
                }
              }}
              items={frontendChoices}
            >
              {#snippet empty()}
                <div class="empty">{browser.i18n.getMessage("noSelectOptions")}</div>
              {/snippet}
              {#snippet item({ item })}
                <div class="slot">
                  <FrontendIcon details={item} {selectedService} {dark} />
                  {item.label}
                </div>
              {/snippet}
              {#snippet selection({ selection })}
                <div class="slot">
                  {#if !hideFrontendSelection}
                    <FrontendIcon details={selection} {selectedService} {dark} />
                    {selection.label}
                  {:else}
                    {browser.i18n.getMessage("search_frontend") || "Search Frontend"}
                  {/if}
                </div>
              {/snippet}
            </SvelteSelect>
          {/if}
        {/key}
      </div>
    </Row>

    {#if selectedService === "youtube" && serviceOptions.frontend === "customDesktopApp"}
      <Row>
        <Label>{browser.i18n.getMessage("desktopProtocolTemplate")}</Label>
        <Input
          type="text"
          dir="ltr"
          value={serviceOptions.desktopProtocol ?? ""}
          placeholder={"app://open?url={url}"}
          aria-label={browser.i18n.getMessage("desktopProtocolTemplate")}
          aria-invalid={view.invalidDesktopProtocol}
          oninput={() => (view.invalidDesktopProtocol = false)}
          onchange={async event => {
            const input = event.currentTarget
            const template = input.value.trim()
            view.invalidDesktopProtocol = !!template && !customDesktopProtocol(template)
            if (view.invalidDesktopProtocol) return
            input.value = template
            const saved = await options.save("youtube", template, "desktopProtocol")
            if (!saved && input.isConnected && input.value === template) {
              input.value = serviceOptions.desktopProtocol ?? ""
            }
          }}
        />
      </Row>
      {#if view.invalidDesktopProtocol}
        <p role="status">{browser.i18n.getMessage("invalidDesktopProtocol")}</p>
      {/if}
    {/if}

    {#if selectedService === "search"}
      <Row>
        <Label>{searchSiteLabel}</Label>
        <Select
          aria-label={searchSiteLabel}
          value={String(serviceOptions.redirectGoogle ?? false)}
          onsave={value => options.save("search", value === "www" ? value : value === "true", "redirectGoogle")}
          values={[
            { value: "false", name: browser.i18n.getMessage("serviceOff") },
            { value: "www", name: "www.google.com" },
            { value: "true", name: browser.i18n.getMessage("redirectGoogle") },
          ]}
        />
      </Row>
      <Row>
        <Label>
          {browser.i18n.getMessage("mv3SearchHint", browser.runtime.getManifest().omnibox?.keyword)}
        </Label>
      </Row>
    {/if}
  </SettingsSection>

  {#key settings.fetchInstances}
    <Instances {settings} {serviceConf} selectedFrontend={instanceFrontend} />
  {/key}

  <details class="advanced">
    <summary>{browser.i18n.getMessage("settingsAdvanced")}</summary>
    {#key selectedService}
      <div class="advanced-content">
        {#if serviceConf.embeddable}
          <RedirectType {selectedService} {serviceConf} {serviceOptions} {dark} />
        {/if}
        {#if selectedService === "youtube" && effectiveRedirectType(serviceConf, serviceOptions) !== "main_frame"}
          <Row>
            <Checkbox
              label={browser.i18n.getMessage("openEmbedsInFreeTube")}
              checked={serviceOptions.openEmbedsInFreeTube}
              onsave={checked => options.save("youtube", checked, "openEmbedsInFreeTube")}
            />
          </Row>
        {/if}

        {#if serviceConf.embeddable}
          <Row>
            <Label>{browser.i18n.getMessage("unsupportedIframesHandling") || "Unsupported embeds handling"}</Label>
            <Select
              aria-label={browser.i18n.getMessage("unsupportedIframesHandling") || "Unsupported embeds handling"}
              value={serviceOptions.unsupportedUrls ?? "bypass"}
              onsave={value => options.save(selectedService, value, "unsupportedUrls")}
              values={[
                { value: "bypass", name: browser.i18n.getMessage("bypass") || "Bypass" },
                { value: "block", name: browser.i18n.getMessage("block") || "Block" },
              ]}
            />
          </Row>
        {/if}

        <div inert={settings.redirectOnlyInIncognito} class={{ inactive: settings.redirectOnlyInIncognito }}>
          <Row>
            <Checkbox
              label={browser.i18n.getMessage("redirectOnlyInIncognito") || "Redirect Only in Incognito"}
              checked={serviceOptions.redirectOnlyInIncognito}
              onsave={checked => options.save(selectedService, checked, "redirectOnlyInIncognito")}
            />
          </Row>
        </div>

        {#if selectedService === "twitter"}
          <Row>
            <Checkbox
              label={browser.i18n.getMessage("disableTwimg")}
              checked={serviceOptions.disableTwimg}
              onsave={checked => options.save(selectedService, checked, "disableTwimg")}
            />
          </Row>
        {/if}
        <div class="project-links">
          <a href={serviceConf.url} target="_blank" rel="noopener noreferrer">
            {browser.i18n.getMessage("service")}
          </a>
          <a href={frontend.url} target="_blank" rel="noopener noreferrer">
            {browser.i18n.getMessage("frontendWebsite")}
          </a>
        </div>
      </div>
    {/key}
  </details>
</div>

<style>
  .sections {
    display: grid;
    gap: 12px;
  }

  .sections :global(label[for="service-enabled"]) {
    font-weight: 650;
  }

  .enable-setting {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    align-items: center;
    column-gap: 10px;
    margin-block: 12px;
  }

  .advanced {
    padding-inline: clamp(14px, 2.5vw, 22px);
    border-radius: 10px;
    background: var(--bg-panel);
  }

  .advanced summary {
    padding-block: 13px;
    font-size: 1rem;
    font-weight: 650;
    cursor: pointer;
  }

  .advanced-content {
    margin-block-end: 14px;
    border-block-start: 1px solid var(--border-color);
  }

  .project-links {
    display: flex;
    flex-wrap: wrap;
    gap: 0 16px;
  }

  .project-links a {
    display: inline-flex;
    align-items: center;
    min-block-size: 36px;
    color: var(--text);
    font-size: 0.875rem;
  }

  .inactive {
    opacity: 0.55;
  }

  .rule-status {
    min-inline-size: 0;
    color: var(--muted);
    font-size: 0.85rem;
    line-height: 1.5;
  }

  .status-chip {
    display: inline-block;
    padding-inline: 7px;
    border-radius: 5px;
    background: var(--bg-secondary);
    font-size: 0.8rem;
    font-weight: 600;
  }

  .status-chip.active {
    color: var(--success);
    background: color-mix(in srgb, var(--bg-panel), var(--success) 9%);
  }

  .status-chip.warning {
    color: var(--danger);
    background: color-mix(in srgb, var(--bg-panel), var(--danger) 9%);
  }

  .status-detail {
    margin: 4px 0 0;
  }

  .visually-hidden {
    position: absolute;
    inline-size: 1px;
    block-size: 1px;
    margin: 0;
    overflow: hidden;
    clip-path: inset(50%);
  }

  .selector {
    max-inline-size: 100%;
  }

  @media (max-width: 30rem) {
    .selector {
      flex: 1 0 100%;
    }

    .selector :global(select) {
      inline-size: 100%;
    }
  }

  :global(.svelte_select) {
    font-weight: bold;
    --item-padding: 0 10px;
    --border: 1px solid var(--border-color);
    --border-hover: 1px solid var(--muted);
    --border-focused: 1px solid var(--active);
    --width: 210px;
    --background: var(--bg-secondary);
    --list-background: var(--bg-secondary);
    --item-is-active-bg: var(--border-color);
    --item-hover-bg: var(--bg-main);
    --item-is-active-color: var(--text);
    --list-border: 1px solid var(--border-color);
    --list-border-radius: 8px;
    --padding: 0 0 0 10px;
    --item-color: var(--text);
    --item-transition: none;
    --border-radius: 8px;
    --chevron-icon-width: 18px;
    --chevron-icon-colour: var(--text);
  }
  @media (pointer: coarse) {
    :global(.svelte_select) {
      --height: 44px;
    }
  }

  :global(.svelte_select .svelte-select-list) {
    --list-max-height: min(400px, var(--available-list-height, 100dvh));
    overscroll-behavior: contain;
  }

  :global(.svelte_select .slot) {
    display: flex;
    justify-content: start;
    align-items: center;
  }

  :global(.svelte_select .slot img, .svelte_select .slot svg) {
    margin-inline-end: 10px;
    height: 26px;
    width: 26px;
    color: var(--text);
  }
</style>

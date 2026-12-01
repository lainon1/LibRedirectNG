<script lang="ts">
  import { effectiveRedirectType, ruleRevision, selectedFrontend } from "../../../assets/javascripts/targets.ts"
  import { customDesktopProtocol } from "../../../assets/javascripts/desktop-apps.ts"
  import { ruleStatusKey, serviceSettings } from "../../../assets/javascripts/types.ts"
  import type { Settings, NavigationMessage, RuleStatusSnapshot } from "../../../assets/javascripts/types.ts"
  const browser = globalThis.chrome

  import Row from "../../components/Row.svelte"
  import Label from "../../components/Label.svelte"
  import Select from "../../components/Select.svelte"
  import { options } from "../stores"
  import { bundledConfig } from "../../../assets/javascripts/utils.ts"
  import RedirectType from "./RedirectType.svelte"
  import { onMount } from "svelte"
  import { MediaQuery } from "svelte/reactivity"
  import Instances from "./Instances.svelte"
  import SvelteSelect from "svelte-select"
  import { flip, offset, shift, size } from "@floating-ui/dom"
  import type { ComputePositionConfig } from "@floating-ui/dom"
  import { selectMessages } from "./select-messages"
  import { serviceName } from "../../i18n"
  import ServiceIcon from "../../components/ServiceIcon.svelte"
  import FrontendIcon from "./FrontendIcon.svelte"
  import Checkbox from "../../components/Checkbox.svelte"
  import Input from "../../components/Input.svelte"
  import SettingsSection from "../SettingsSection.svelte"
  import MobileServicePicker from "./MobileServicePicker.svelte"

  let { settings, hash, dark }: { settings: Settings; hash: string; dark: boolean } = $props()
  let requestedService = $derived(hash.startsWith("#services:") ? hash.slice("#services:".length) : "youtube")
  let selectedService = $derived(Object.hasOwn(bundledConfig.services, requestedService) ? requestedService : "youtube")
  let serviceListOpen = $state(false)
  let serviceFilter = $state("")
  let frontendListOpen = $state(false)
  let frontendFilter = $state("")
  let hideServiceSelection = $derived(serviceListOpen && !serviceFilter)
  let hideFrontendSelection = $derived(frontendListOpen && !frontendFilter)
  const compact = new MediaQuery("(max-width: 30rem) and (pointer: coarse)")
  let serviceConf = $derived(bundledConfig.services[selectedService])
  let serviceOptions = $derived(serviceSettings(settings, selectedService) ?? serviceConf.options)
  let frontend = $derived(serviceConf.frontends[serviceOptions.frontend])
  let instanceFrontend = $derived(selectedFrontend(serviceOptions, "sub_frame", serviceConf))
  const serviceChoices = Object.entries(bundledConfig.services).map(([value, service]) => ({
    value,
    label: serviceName(service),
  }))
  let selectedChoice = $derived({ value: selectedService, label: serviceName(serviceConf) })
  function chooseService(value: string) {
    window.location.hash = `services:${value}`
  }
  function matchesService(label: unknown, filter: string, item: Record<string, unknown>) {
    const query = filter.toLowerCase()
    return String(label).toLowerCase().includes(query) || (item.value === "twitter" && "x.com twitter".includes(query))
  }
  let frontendChoices = $derived(
    Object.entries(serviceConf.frontends).map(([value, frontend]) => ({ value, label: frontend.name }))
  )
  let invalidDesktopProtocol = $state(false)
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
  let ruleStatus = $state.raw<RuleStatusSnapshot | "unavailable">()
  let desiredRevision = $derived(ruleRevision(bundledConfig, settings))
  let applyingRules = $derived(typeof ruleStatus === "object" && ruleStatus.revision !== desiredRevision)
  let currentRuleStatus = $derived(
    typeof ruleStatus === "object" && !applyingRules ? ruleStatus.status[selectedService] : undefined
  )
  onMount(() => {
    let disposed = false
    let receivedUpdate = false
    function changed(changes: Record<string, chrome.storage.StorageChange>, area: string) {
      if (area !== "local" || !Object.hasOwn(changes, ruleStatusKey)) return
      receivedUpdate = true
      const status = changes[ruleStatusKey].newValue as RuleStatusSnapshot | undefined
      ruleStatus = status?.revision ? status : "unavailable"
    }
    browser.storage.onChanged.addListener(changed)
    const message: NavigationMessage = { message: "getRuleStatus" }
    void (async () => {
      try {
        const reply: RuleStatusSnapshot | undefined = await browser.runtime.sendMessage(message)
        if (!disposed && !receivedUpdate) ruleStatus = reply?.revision ? reply : "unavailable"
      } catch {
        if (!disposed && !receivedUpdate) ruleStatus = "unavailable"
      }
    })()
    return () => {
      disposed = true
      browser.storage.onChanged.removeListener(changed)
    }
  })

  const ruleStatusLabels = {
    active: "mv3RulesActive",
    partial: "mv3RulesPartial",
    unavailable: "mv3RulesUnavailable",
    incognito: "mv3RulesIncognito",
    error: "mv3RulesError",
  }
</script>

<div class="sections">
  <SettingsSection title={serviceName(serviceConf)}>
    <Row>
      <Label>
        <a href={serviceConf.url} style="text-decoration: underline;" target="_blank" rel="noopener noreferrer">
          {browser.i18n.getMessage("service") || "Service"}
        </a>
      </Label>
      <div class="selector" dir="ltr">
        {#if compact.current}
          <MobileServicePicker
            choices={serviceChoices}
            selected={selectedChoice}
            {dark}
            matches={matchesService}
            choose={chooseService}
          />
        {:else}
          <SvelteSelect
            {...selectMessages}
            clearable={false}
            class="svelte_select"
            placeholder={browser.i18n.getMessage("searchService")}
            inputAttributes={{ "aria-label": browser.i18n.getMessage("service") || "Service" }}
            value={selectedChoice}
            showChevron
            floatingConfig={selectorPosition}
            bind:listOpen={serviceListOpen}
            bind:filterText={serviceFilter}
            onselect={item => {
              if (typeof item.value !== "string") return
              chooseService(item.value)
            }}
            items={serviceChoices}
            itemFilter={matchesService}
          >
            {#snippet empty()}
              <div class="empty">{browser.i18n.getMessage("noSelectOptions")}</div>
            {/snippet}
            {#snippet item({ item })}
              <div class={["slot", { disabled: !serviceSettings(settings, String(item.value)).enabled }]}>
                <ServiceIcon details={item} {dark} />
                {item.label}
              </div>
            {/snippet}
            {#snippet selection({ selection })}
              <div
                class={[
                  "slot",
                  { disabled: !serviceSettings(settings, String(selection.value))?.enabled && !hideServiceSelection },
                ]}
              >
                {#if !hideServiceSelection}
                  <ServiceIcon details={selection} {dark} />
                  {selection.label}
                {:else}
                  {browser.i18n.getMessage("searchService") || "Search Service"}
                {/if}
              </div>
            {/snippet}
          </SvelteSelect>
        {/if}
      </div>
    </Row>

    <Row>
      <Label>{browser.i18n.getMessage("enable") || "Enable"}</Label>
      <Checkbox
        aria-label={browser.i18n.getMessage("enable") || "Enable"}
        checked={serviceOptions.enabled}
        onchange={e => {
          void options.save(selectedService, e.currentTarget.checked, "enabled")
        }}
      />
    </Row>

    <p
      role="status"
      class={[
        "rule-status",
        {
          active: serviceOptions.enabled && (currentRuleStatus === "active" || currentRuleStatus === "incognito"),
          warning:
            serviceOptions.enabled &&
            (ruleStatus === "unavailable" ||
              currentRuleStatus === "partial" ||
              currentRuleStatus === "error" ||
              currentRuleStatus === "unavailable"),
        },
      ]}
    >
      {browser.i18n.getMessage(
        applyingRules
          ? "mv3RulesApplying"
          : !serviceOptions.enabled
            ? "mv3RulesDisabled"
            : ruleStatus === "unavailable"
              ? "mv3RulesStatusUnavailable"
              : currentRuleStatus
                ? ruleStatusLabels[currentRuleStatus]
                : "mv3RulesChecking"
      )}
    </p>

    <Row>
      <Label>{browser.i18n.getMessage("showInPopup") || "Show in popup"}</Label>
      <Checkbox
        aria-label={browser.i18n.getMessage("showInPopup") || "Show in popup"}
        checked={settings.popupServices.includes(selectedService)}
        onchange={e => {
          const checked = e.currentTarget.checked
          const service = selectedService
          void options.updateList("popupServices", current =>
            checked ? [...current, service] : current.filter(value => value !== service)
          )
        }}
      />
    </Row>
  </SettingsSection>

  <SettingsSection title={browser.i18n.getMessage("frontend") || "Frontend"}>
    <Row>
      <Label>
        <a href={frontend.url} style="text-decoration: underline;" target="_blank" rel="noopener noreferrer">
          {browser.i18n.getMessage("frontendWebsite")}
        </a>
      </Label>
      <div class="selector" dir="ltr">
        <SvelteSelect
          {...selectMessages}
          clearable={false}
          class="svelte_select"
          placeholder={browser.i18n.getMessage("search_frontend")}
          inputAttributes={{ "aria-label": browser.i18n.getMessage("frontend") || "Frontend" }}
          value={{ value: serviceOptions.frontend, label: serviceConf.frontends[serviceOptions.frontend]?.name }}
          showChevron
          floatingConfig={selectorPosition}
          bind:listOpen={frontendListOpen}
          bind:filterText={frontendFilter}
          onselect={item => {
            if (typeof item.value !== "string") return
            void options.save(selectedService, item.value, "frontend")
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
      </div>
    </Row>

    <RedirectType {selectedService} {serviceConf} {serviceOptions} {dark} />

    {#if selectedService === "youtube" && serviceOptions.frontend === "customDesktopApp"}
      <Row>
        <Label>{browser.i18n.getMessage("desktopProtocolTemplate")}</Label>
        <Input
          type="text"
          dir="ltr"
          value={serviceOptions.desktopProtocol ?? ""}
          placeholder={"app://open?url={url}"}
          aria-label={browser.i18n.getMessage("desktopProtocolTemplate")}
          aria-invalid={invalidDesktopProtocol}
          oninput={() => (invalidDesktopProtocol = false)}
          onchange={event => {
            const template = event.currentTarget.value.trim()
            invalidDesktopProtocol = !!template && !customDesktopProtocol(template)
            if (!invalidDesktopProtocol) void options.save("youtube", template, "desktopProtocol")
          }}
        />
      </Row>
      {#if invalidDesktopProtocol}
        <p role="status">{browser.i18n.getMessage("invalidDesktopProtocol")}</p>
      {/if}
    {/if}

    {#if selectedService === "youtube" && effectiveRedirectType(serviceConf, serviceOptions) !== "main_frame"}
      <Row>
        <Label>{browser.i18n.getMessage("openEmbedsInFreeTube")}</Label>
        <Checkbox
          aria-label={browser.i18n.getMessage("openEmbedsInFreeTube")}
          checked={serviceOptions.openEmbedsInFreeTube}
          onchange={event => {
            void options.save("youtube", event.currentTarget.checked, "openEmbedsInFreeTube")
          }}
        />
      </Row>
    {/if}

    {#if serviceConf.embeddable}
      <Row>
        <Label>{browser.i18n.getMessage("unsupportedIframesHandling") || "Unsupported embeds handling"}</Label>
        <Select
          value={serviceOptions.unsupportedUrls}
          onchange={e => {
            const value = e.currentTarget.value
            if (value === "bypass" || value === "block") void options.save(selectedService, value, "unsupportedUrls")
          }}
          values={[
            { value: "bypass", name: browser.i18n.getMessage("bypass") || "Bypass" },
            { value: "block", name: browser.i18n.getMessage("block") || "Block" },
          ]}
        />
      </Row>
    {/if}

    <div inert={settings.redirectOnlyInIncognito} class={{ inactive: settings.redirectOnlyInIncognito }}>
      <Row>
        <Label>{browser.i18n.getMessage("redirectOnlyInIncognito") || "Redirect Only in Incognito"}</Label>
        <Checkbox
          aria-label={browser.i18n.getMessage("redirectOnlyInIncognito") || "Redirect Only in Incognito"}
          checked={serviceOptions.redirectOnlyInIncognito}
          onchange={e => {
            void options.save(selectedService, e.currentTarget.checked, "redirectOnlyInIncognito")
          }}
        />
      </Row>
    </div>

    {#if selectedService == "search"}
      <Row>
        <Label>{browser.i18n.getMessage("redirectGoogle") || "Redirect Google & Bing"}</Label>
        <Checkbox
          checked={serviceOptions.redirectGoogle}
          onchange={e => {
            void options.save(selectedService, e.currentTarget.checked, "redirectGoogle")
          }}
        />
      </Row>
      <Row>
        <Label>
          {browser.i18n.getMessage("mv3SearchHint", browser.runtime.getManifest().omnibox?.keyword)}
        </Label>
      </Row>
    {/if}

    {#if selectedService == "twitter"}
      <Row>
        <Label>{browser.i18n.getMessage("disableTwimg")}</Label>
        <Checkbox
          checked={serviceOptions.disableTwimg}
          onchange={e => {
            void options.save(selectedService, e.currentTarget.checked, "disableTwimg")
          }}
        />
      </Row>
    {/if}
  </SettingsSection>

  {#if serviceConf.frontends[instanceFrontend]?.instanceList}
    <SettingsSection title={browser.i18n.getMessage("serviceInstances")}>
      {#key settings.fetchInstances}
        <Instances {settings} {serviceConf} selectedFrontend={instanceFrontend} />
      {/key}
    </SettingsSection>
  {/if}
</div>

<style>
  .sections {
    display: grid;
    gap: 12px;
  }

  .inactive {
    opacity: 0.55;
  }

  .rule-status {
    display: flex;
    align-items: baseline;
    gap: 8px;
    margin: 0 0 12px;
    color: var(--muted);
    font-size: 0.85rem;
    line-height: 1.5;
  }

  .rule-status::before {
    content: "";
    flex: 0 0 7px;
    block-size: 7px;
    border-radius: 50%;
    background: currentColor;
  }

  .rule-status.active {
    color: var(--success);
  }

  .rule-status.warning {
    color: var(--danger);
  }

  .selector {
    max-inline-size: 100%;
  }

  @media (max-width: 30rem) {
    .selector {
      flex: 1 0 100%;
    }

    .selector :global(.svelte_select) {
      --width: 100%;
      --input-font-size: 16px;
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

  :global(.svelte_select .disabled) {
    opacity: 0.4;
  }
</style>

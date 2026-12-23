<script lang="ts">
  import { effectiveRedirectType, selectedFrontend } from "../../../assets/javascripts/targets.ts"
  import type { ServiceDefinition, ServiceSettings } from "../../../assets/javascripts/types.ts"
  import SvelteSelect from "svelte-select"
  import { selectMessages } from "./select-messages"
  import { options } from "../stores"
  import Row from "../../components/Row.svelte"
  import Label from "../../components/Label.svelte"
  import FrontendIcon from "./FrontendIcon.svelte"
  import Select from "../../components/Select.svelte"

  let {
    selectedService,
    serviceConf,
    serviceOptions,
    dark,
  }: {
    selectedService: string
    serviceConf: ServiceDefinition
    serviceOptions: ServiceSettings
    dark: boolean
  } = $props()

  const browser = globalThis.chrome
  const mainFrame = { value: "main_frame", name: browser.i18n.getMessage("onlyNotEmbedded") || "Only Not Embedded" }
  const subFrame = { value: "sub_frame", name: browser.i18n.getMessage("onlyEmbedded") || "Only Embedded" }
  const both = { value: "both", name: browser.i18n.getMessage("both") || "Both" }

  let frontend = $derived(serviceConf.frontends[serviceOptions.frontend])
  let redirectType = $derived(effectiveRedirectType(serviceConf, serviceOptions))
  let embeddableFrontends = $derived(
    Object.entries(serviceConf.frontends)
      .filter(([, entry]) => entry.embeddable && entry.instanceList)
      .map(([value, entry]) => ({ value, label: entry.name }))
  )
  let embedChoice = $derived(
    embeddableFrontends.find(
      frontend => frontend.value === selectedFrontend(serviceOptions, "sub_frame", serviceConf)
    ) ?? null
  )
  let values = $derived.by(() => {
    if (frontend.embeddable) return [both, subFrame, mainFrame]
    if (frontend.desktopApp && embeddableFrontends.length) return [both, mainFrame]
    return [mainFrame]
  })
</script>

<Row>
  <Label>{browser.i18n.getMessage("redirectType") || "Redirect Type"}</Label>
  <Select
    aria-label={browser.i18n.getMessage("redirectType") || "Redirect Type"}
    value={redirectType}
    onsave={value => options.save(selectedService, value, "redirectType")}
    {values}
  />
</Row>

{#if frontend.desktopApp && redirectType !== "main_frame"}
  <Row>
    <Label>{browser.i18n.getMessage("embedFrontend") || "Embed Frontend"}</Label>
    <SvelteSelect
      {...selectMessages}
      clearable={false}
      class="svelte_select"
      placeholder={browser.i18n.getMessage("embedFrontend")}
      inputAttributes={{ "aria-label": browser.i18n.getMessage("embedFrontend") || "Embed Frontend" }}
      bind:value={embedChoice}
      onselect={async item => {
        if (typeof item.value !== "string") return
        const service = selectedService
        if (
          !(await options.save(service, item.value, "embedFrontend")) &&
          selectedService === service &&
          embedChoice?.value === item.value
        ) {
          embedChoice =
            embeddableFrontends.find(
              choice => choice.value === selectedFrontend(serviceOptions, "sub_frame", serviceConf)
            ) ?? null
        }
      }}
      items={embeddableFrontends}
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
          <FrontendIcon details={selection} {selectedService} {dark} />
          {selection.label}
        </div>
      {/snippet}
    </SvelteSelect>
  </Row>
{/if}

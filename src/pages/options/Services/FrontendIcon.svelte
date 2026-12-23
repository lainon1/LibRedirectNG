<script lang="ts">
  import { bundledConfig } from "../../../assets/javascripts/utils.ts"

  let {
    details,
    selectedService,
    dark,
  }: {
    details: { value?: unknown }
    selectedService: string
    dark: boolean
  } = $props()
  let id = $derived(String(details.value ?? ""))
  let imageType = $derived(bundledConfig.services[selectedService]?.frontends[id]?.imageType)
  let filename = $derived(
    imageType === "svgMono" ? (dark ? `${id}-icon-light.svg` : `${id}-icon.svg`) : `${id}-icon.${imageType}`
  )
</script>

{#if imageType}
  <img src={`/assets/images/${filename}`} alt="" />
{/if}

<script lang="ts">
  import { bundledConfig } from "../../assets/javascripts/utils.ts"

  let { details, dark }: { details: { value?: unknown }; dark: boolean } = $props()
  let id = $derived(String(details.value ?? ""))
  let imageType = $derived(bundledConfig.services[id]?.imageType)
  let filename = $derived(
    imageType === "svgMono" ? (dark ? `${id}-icon-light.svg` : `${id}-icon.svg`) : `${id}-icon.${imageType}`
  )
</script>

{#if imageType}
  <img src={`/assets/images/${filename}`} alt="" />
{/if}

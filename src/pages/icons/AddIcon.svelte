<script lang="ts">
  import type { SVGAttributes } from "svelte/elements"

  let props: SVGAttributes<SVGSVGElement> = $props()
</script>

<svg
  aria-hidden="true"
  {...props}
  xmlns="http://www.w3.org/2000/svg"
  height="20px"
  viewBox="0 0 24 24"
  width="20px"
  fill="currentColor"
>
  <path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z" />
</svg>

<script lang="ts">
  import type { SVGAttributes } from "svelte/elements"

  let props: SVGAttributes<SVGSVGElement> = $props()
</script>

<svg
  aria-hidden="true"
  {...props}
  xmlns="http://www.w3.org/2000/svg"
  height="20px"
  viewBox="0 -960 960 960"
  width="20px"
  fill="currentColor"
>
  <path d="m291-240-51-51 189-189-189-189 51-51 189 189 189-189 51 51-189 189 189 189-51 51-189-189-189 189Z" />
</svg>

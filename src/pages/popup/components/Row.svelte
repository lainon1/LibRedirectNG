<script lang="ts">
  import type { Snippet } from "svelte"
  import type { HTMLAttributes } from "svelte/elements"

  let { children, ...attributes }: HTMLAttributes<HTMLDivElement> & { children?: Snippet } = $props()
</script>

<div {...attributes}>
  {@render children?.()}
</div>

<style>
  div {
    display: grid;
    grid-template-columns: minmax(0, 1fr) max-content;
    gap: 4px 6px;
    align-items: center;
    margin: 0;
  }
</style>

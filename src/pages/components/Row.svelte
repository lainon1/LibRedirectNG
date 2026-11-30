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
    justify-content: space-between;
    display: flex;
    align-items: center;
    gap: 8px 12px;
    margin-block: 12px;
  }

  @media (max-width: 32rem) {
    div {
      flex-wrap: wrap;
    }
  }
</style>

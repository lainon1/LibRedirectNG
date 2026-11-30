<script lang="ts">
  import type { Snippet } from "svelte"
  import type { HTMLAttributes } from "svelte/elements"

  let { children, ...attributes }: HTMLAttributes<HTMLSpanElement> & { children?: Snippet } = $props()
</script>

<span {...attributes}> {@render children?.()} </span>

<style>
  span {
    font-size: 0.95rem;
  }

  span :global(a) {
    color: var(--text);
    text-decoration: none;
  }

  span :global(a:hover) {
    text-decoration: underline;
  }
</style>

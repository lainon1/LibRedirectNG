<script lang="ts">
  import type { Snippet } from "svelte"
  import type { HTMLFieldsetAttributes } from "svelte/elements"

  let { children, ...attributes }: HTMLFieldsetAttributes & { children?: Snippet } = $props()
</script>

<fieldset {...attributes}>
  <div>{@render children?.()}</div>
</fieldset>

<style>
  fieldset {
    min-inline-size: 0;
    margin: 0;
    padding: 0;
    border: 0;
  }

  div {
    display: grid;
    grid-template-columns: minmax(0, 1fr) max-content;
    gap: 4px 6px;
    align-items: center;
    margin: 0;
  }
</style>

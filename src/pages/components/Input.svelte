<script lang="ts">
  import type { HTMLInputAttributes } from "svelte/elements"

  let { value = $bindable(""), ...attributes }: Omit<HTMLInputAttributes, "value"> & { value?: string } = $props()
</script>

<input {...attributes} bind:value />

<style>
  input {
    font-weight: bold;
    box-sizing: border-box;
    color: var(--text);
    font-size: 16px;
    padding: 8px;
    background-color: var(--bg-secondary);
    border: 1px solid var(--border-color);
    margin: 0;
    width: 400px;
    max-inline-size: 100%;
    min-inline-size: 0;
    border-radius: 8px;
    outline-color: var(--active);
  }

  input:focus {
    outline-color: var(--active);
  }
  @media (max-width: 32rem) {
    input {
      width: min(200px, 100%);
    }
  }

  @media (pointer: coarse) {
    input {
      min-block-size: 44px;
    }
  }
</style>

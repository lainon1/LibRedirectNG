<script lang="ts">
  import type { HTMLSelectAttributes } from "svelte/elements"

  interface Props extends Omit<HTMLSelectAttributes, "value" | "multiple"> {
    values: { value: string; name: string }[]
    value?: string
  }

  let { values, value = $bindable(), ...attributes }: Props = $props()
</script>

<select {...attributes} bind:value>
  {#each values as option (option.value)}
    <option value={option.value}>{option.name}</option>
  {/each}
</select>

<style>
  select {
    font-weight: bold;
    box-sizing: border-box;
    color: var(--text);
    font-size: 16px;
    padding: 8px;
    background-color: var(--bg-secondary);
    border: 1px solid var(--border-color);
    margin: 0;
    max-inline-size: min(500px, 100%);
    border-radius: 8px;
  }

  select:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  @media (pointer: coarse) {
    select {
      min-block-size: 44px;
    }
  }
</style>

<script lang="ts">
  import type { HTMLSelectAttributes } from "svelte/elements"

  interface Props extends Omit<HTMLSelectAttributes, "value" | "multiple"> {
    values: { value: string; name: string }[]
    value?: string
    onsave?: (value: string) => Promise<boolean>
  }

  let { values, value = $bindable(), disabled, onsave, ...attributes }: Props = $props()
  let saving = $state(false)

  async function change(event: Event & { currentTarget: HTMLSelectElement }) {
    const input = event.currentTarget
    const requested = input.value
    input.value = value ?? ""
    if (!onsave || disabled || saving || requested === value || !values.some(option => option.value === requested))
      return
    saving = true
    try {
      await onsave(requested)
    } finally {
      saving = false
    }
  }
</script>

{#snippet choices()}
  {#each values as option (option.value)}
    <option value={option.value}>{option.name}</option>
  {/each}
{/snippet}

{#if onsave}
  <select {...attributes} {value} disabled={disabled || saving} aria-busy={saving || undefined} onchange={change}>
    {@render choices()}
  </select>
{:else}
  <select {...attributes} {disabled} bind:value>
    {@render choices()}
  </select>
{/if}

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

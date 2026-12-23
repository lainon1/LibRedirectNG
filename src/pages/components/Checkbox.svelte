<script lang="ts">
  import type { HTMLInputAttributes } from "svelte/elements"

  interface Props extends Omit<HTMLInputAttributes, "type" | "onchange"> {
    label?: string
    onsave: (checked: boolean) => Promise<boolean>
  }

  let { checked = false, class: className, disabled, id, label, onsave, ...attributes }: Props = $props()
  const generatedId = $props.id()
  let controlId = $derived(id ?? (label ? generatedId : undefined))
  let saving = $state(false)

  async function change(event: Event & { currentTarget: HTMLInputElement }) {
    const input = event.currentTarget
    const requested = input.checked
    input.checked = checked ?? false
    if (disabled || saving || requested === input.checked) return
    saving = true
    try {
      await onsave(requested)
    } finally {
      saving = false
    }
  }
</script>

{#snippet control()}
  <span class={["control", !label && className]}>
    <!-- biome-ignore-start lint/a11y/useAriaPropsForRole: The native checkbox exposes its checked state to assistive technology. -->
    <input
      role="switch"
      {...attributes}
      id={controlId}
      {checked}
      {disabled}
      aria-disabled={saving || attributes["aria-disabled"]}
      aria-busy={saving || undefined}
      type="checkbox"
      onchange={change}
    />
    <!-- biome-ignore-end lint/a11y/useAriaPropsForRole: End native switch markup. -->
    <span class="track" aria-hidden="true"></span>
  </span>
{/snippet}

{#if label}
  <label class={["labeled", className]} for={controlId}>
    {@render control()}
    <span>{label}</span>
  </label>
{:else}
  {@render control()}
{/if}

<style>
  .labeled {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-inline-size: 0;
    font-size: 0.95rem;
    cursor: pointer;
  }

  .labeled:has(input:disabled) {
    cursor: default;
  }

  .control {
    position: relative;
    display: inline-grid;
    place-items: center;
    inline-size: 32px;
    block-size: 24px;
    flex-shrink: 0;
  }

  input {
    position: absolute;
    inset: 0;
    inline-size: 100%;
    block-size: 100%;
    margin: 0;
    opacity: 0;
    cursor: pointer;
  }

  .track {
    position: relative;
    inline-size: 32px;
    block-size: 18px;
    background-color: var(--light-grey);
    border-radius: 999px;
    pointer-events: none;
    transition: background-color 140ms ease;
  }

  input:checked + .track {
    background-color: var(--accent-fill);
  }

  .track::before {
    content: "";
    position: absolute;
    inset-block-start: 2px;
    inset-inline-start: 2px;
    inline-size: 14px;
    block-size: 14px;
    background-color: white;
    border-radius: 50%;
    transition: inset-inline-start 140ms ease;
  }

  input:checked + .track::before {
    inset-inline-start: 16px;
    background-color: var(--accent-ink);
  }

  input:focus-visible + .track {
    outline: 2px solid var(--active);
    outline-offset: 3px;
  }

  input:disabled {
    cursor: default;
  }

  input:disabled + .track {
    opacity: 0.55;
  }

  @media (pointer: coarse) {
    .control {
      inline-size: 44px;
      block-size: 44px;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .track,
    .track::before {
      transition: none;
    }
  }
</style>

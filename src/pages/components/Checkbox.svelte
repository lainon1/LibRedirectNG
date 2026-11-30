<script lang="ts">
  import type { HTMLInputAttributes } from "svelte/elements"

  let { checked = false, class: className, ...attributes }: Omit<HTMLInputAttributes, "type"> = $props()
</script>

<span class={["control", className]}>
  <input role="switch" {...attributes} {checked} type="checkbox" />
  <span class="track" aria-hidden="true"></span>
</span>

<style>
  .control {
    position: relative;
    display: inline-grid;
    place-items: center;
    inline-size: 36px;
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
    inline-size: 36px;
    block-size: 20px;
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
    inset-block-start: 3px;
    inset-inline-start: 3px;
    inline-size: 14px;
    block-size: 14px;
    background-color: white;
    border-radius: 50%;
    transition: inset-inline-start 140ms ease;
  }

  input:checked + .track::before {
    inset-inline-start: 19px;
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

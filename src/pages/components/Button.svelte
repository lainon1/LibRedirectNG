<script lang="ts">
  import type { Snippet } from "svelte"
  import type { HTMLButtonAttributes } from "svelte/elements"

  let { children, type = "button", ...attributes }: HTMLButtonAttributes & { children?: Snippet } = $props()
</script>

<button {type} {...attributes}>
  {@render children?.()}
</button>

<style>
  button {
    color: var(--text);
    border: 1px solid var(--border-color);
    text-decoration: none;
    cursor: pointer;
    font: inherit;
    font-weight: 600;
    transition-duration: 0.1s;
    display: inline-flex;
    align-items: center;
    background-color: var(--bg-secondary);
    border-radius: 8px;
    padding: 8px 12px;
    min-block-size: 38px;
    max-inline-size: 100%;
  }

  button:hover:enabled {
    color: var(--active);
  }

  button:active:enabled {
    transform: translateY(1px);
  }

  button:disabled {
    cursor: not-allowed;
    opacity: 0.5;
  }

  @media (pointer: coarse) {
    button {
      min-block-size: 44px;
    }
  }
</style>

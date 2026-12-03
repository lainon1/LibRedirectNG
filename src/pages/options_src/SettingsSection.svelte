<script lang="ts">
  import type { Snippet } from "svelte"

  let { title, children }: { title: string; children: Snippet } = $props()
</script>

<section>
  <h2>{title}</h2>
  {@render children()}
</section>

<style>
  section {
    min-inline-size: 0;
    padding: clamp(14px, 2.5vw, 22px);
    border-radius: 10px;
    background: var(--bg-panel);
  }

  h2 {
    margin: 0 0 12px;
    font-size: 1rem;
    font-weight: 650;
    line-height: 1.35;
  }
</style>

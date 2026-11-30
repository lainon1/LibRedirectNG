<script lang="ts">
  import ServiceIcon from "../../components/ServiceIcon.svelte"

  type Choice = { label: string; value: string }
  let {
    choices,
    selected,
    dark,
    matches,
    choose,
  }: {
    choices: Choice[]
    selected: Choice
    dark: boolean
    matches: (label: string, filter: string, choice: Choice) => boolean
    choose: (value: string) => void
  } = $props()

  const id = $props.id()
  const searchLabel = chrome.i18n.getMessage("searchService")
  let open = $state(false)
  let filter = $state("")
  let trigger: HTMLButtonElement | undefined
  let visible = $derived(choices.filter(choice => matches(choice.label, filter.trim(), choice)))

  function select(value: string) {
    choose(value)
    filter = ""
    open = false
    trigger?.focus({ preventScroll: true })
  }
</script>

<div class="picker">
  <button
    type="button"
    class="trigger"
    aria-expanded={open}
    aria-controls={id}
    {@attach element => {
      trigger = element
    }}
    onclick={() => (open = !open)}
  >
    <ServiceIcon details={selected} {dark} />
    <span>{selected.label}</span>
    <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none">
      <path d="m3 6 5 5 5-5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  </button>
  <div class="panel" {id} hidden={!open}>
    {#if open}
      <input type="search" aria-label={searchLabel} placeholder={searchLabel} dir="auto" bind:value={filter} />
      <ul>
        {#each visible as choice (choice.value)}
          <li>
            <button
              type="button"
              aria-current={choice.value === selected.value ? "true" : undefined}
              onclick={() => select(choice.value)}
            >
              <ServiceIcon details={choice} {dark} />
              {choice.label}
            </button>
          </li>
        {:else}
          <li class="empty">{chrome.i18n.getMessage("noSelectOptions")}</li>
        {/each}
      </ul>
    {/if}
  </div>
</div>

<style>
  .picker {
    inline-size: 100%;
    min-inline-size: 0;
  }

  button,
  input {
    box-sizing: border-box;
    inline-size: 100%;
    min-block-size: 44px;
    border: 1px solid transparent;
    border-radius: 8px;
    color: var(--text);
    font: inherit;
  }

  button {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 10px;
    background: transparent;
    text-align: start;
    cursor: pointer;
  }

  .trigger,
  input {
    border-color: var(--border-color);
    background: var(--bg-secondary);
  }

  .trigger > span {
    flex: 1;
  }

  .trigger[aria-expanded="true"] > svg {
    transform: rotate(180deg);
  }

  button[aria-current="true"] {
    background: var(--bg-secondary);
    color: var(--active);
  }

  button :global(img),
  button > svg {
    inline-size: 20px;
    block-size: 20px;
    flex-shrink: 0;
  }

  .panel {
    margin-block-start: 6px;
    padding: 6px;
    border: 1px solid var(--border-color);
    border-radius: 10px;
  }

  input {
    margin-block-end: 4px;
    padding-inline: 8px;
    font-size: 16px;
  }

  ul {
    max-block-size: min(14rem, 40dvh);
    overflow-y: auto;
    overscroll-behavior: contain;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .empty {
    padding: 8px;
    color: var(--muted);
  }
</style>

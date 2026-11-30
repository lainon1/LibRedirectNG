<script lang="ts">
  import type { Settings } from "../../../assets/javascripts/types.ts"
  const browser = globalThis.chrome

  import Select from "../../components/Select.svelte"
  import AddIcon from "../../icons/AddIcon.svelte"
  import CloseIcon from "../../icons/CloseIcon.svelte"
  import Input from "../../components/Input.svelte"
  import { options, validateRuleBudget } from "../stores"
  import { exceptionUrl } from "../../../assets/javascripts/targets.ts"

  let { settings }: { settings: Settings } = $props()
  const exceptionFields = ["url", "regex"] as const
  let inputType = $state("url")
  let inputValue = $state("")
  let inputError = $state("")
  let saving = $state(false)

  let inputPlaceholder = $derived(inputType === "url" ? "https://www.google.com" : "https?://(www.|)youtube.com/")

  function removeException(field: "url" | "regex", exception: string) {
    void options.save(
      "exceptions",
      settings.exceptions[field].filter(value => value !== exception),
      field
    )
  }

  async function addException() {
    if (saving) return
    const field = inputType === "regex" ? "regex" : "url"
    inputError = ""
    const typed = inputValue
    let value = field === "url" ? typed.trim() : typed
    if (!value) return
    if (field === "url") {
      const normalized = exceptionUrl(value)
      if (!normalized) {
        inputError = browser.i18n.getMessage("invalidExceptionUrl")
        return
      }
      value = normalized.href
    } else {
      try {
        new RegExp(value)
      } catch {
        inputError = browser.i18n.getMessage("invalidExceptionRegex")
        return
      }
    }
    if (!settings.exceptions[field].includes(value)) {
      const entries = [...settings.exceptions[field], value]
      saving = true
      try {
        await validateRuleBudget({ ...settings, exceptions: { ...settings.exceptions, [field]: entries } })
        await options.save("exceptions", entries, field)
      } catch (error) {
        inputError = error instanceof Error ? error.message : String(error)
        return
      } finally {
        saving = false
      }
    }
    if (inputValue === typed) inputValue = ""
  }
</script>

<div>
  <form
    class="exception-form"
    onsubmit={event => {
      event.preventDefault()
      void addException()
    }}
  >
    <Input
      class="exception-value"
      dir="ltr"
      placeholder={inputPlaceholder}
      aria-label={browser.i18n.getMessage("exceptionValue")}
      inputmode={inputType === "url" ? "url" : "text"}
      bind:value={inputValue}
    />
    <Select
      class="exception-type"
      aria-label={browser.i18n.getMessage("exceptionType")}
      bind:value={inputType}
      values={[
        { value: "url", name: "URL" },
        { value: "regex", name: browser.i18n.getMessage("regex") },
      ]}
    />
    <button type="submit" class="add" disabled={saving} aria-label={browser.i18n.getMessage("addException")}>
      <AddIcon />
    </button>
  </form>
  {#if inputError}
    <p role="status">{inputError}</p>
  {/if}
  {#each exceptionFields as field (field)}
    {#each [...new Set(settings.exceptions[field])] as exception (exception)}
      <div class="exception-entry">
        <span dir="ltr">{exception}</span>
        <button
          type="button"
          class="add"
          disabled={saving}
          onclick={() => removeException(field, exception)}
          aria-label={browser.i18n.getMessage("removeItem", exception)}
        >
          <CloseIcon />
        </button>
      </div>
    {/each}
  {/each}
</div>

<style>
  .exception-form,
  .exception-entry {
    display: grid;
    align-items: center;
    gap: 8px;
  }

  .exception-form {
    grid-template-columns: minmax(0, 1fr) fit-content(45%) auto;
    margin-block: 12px;
  }

  .exception-form :global(.exception-value) {
    inline-size: 100%;
  }

  .exception-entry {
    grid-template-columns: minmax(0, 1fr) auto;
    padding-block: 4px;
    border-block-start: 1px solid var(--border-color);
  }

  .add {
    display: grid;
    place-items: center;
    background-color: transparent;
    border: 1px solid transparent;
    border-radius: 8px;
    color: var(--text);
    padding: 0;
    cursor: pointer;
    min-inline-size: 44px;
    min-block-size: 44px;
  }

  .exception-form .add,
  .add:hover:enabled {
    background-color: var(--bg-secondary);
    border-color: var(--border-color);
  }

  @media (max-width: 32rem) {
    .exception-form {
      grid-template-columns: minmax(0, 1fr) auto;
    }

    .exception-form :global(.exception-value) {
      grid-column: 1 / -1;
    }

    .exception-form :global(.exception-type) {
      justify-self: start;
    }
  }
</style>

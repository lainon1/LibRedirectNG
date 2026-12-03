<script lang="ts">
  import type { Settings } from "../../../assets/javascripts/types.ts"
  const browser = globalThis.chrome

  import Button from "../../components/Button.svelte"
  import ExportIcon from "../../icons/ExportIcon.svelte"
  import ImportIcon from "../../icons/ImportIcon.svelte"
  import ResetIcon from "../../icons/ResetIcon.svelte"
  import { validateRuleBudget } from "../stores"
  import { initDefaults, processUpdate } from "../../../assets/javascripts/preferences.ts"
  import { getSettingsGeneration } from "../../../assets/javascripts/settings.ts"
  import { readSyncBackup, SyncBackupError, writeSyncBackup } from "../../../assets/javascripts/settings-sync.ts"
  import { onMount } from "svelte"
  let { settings }: { settings: Settings } = $props()

  let importSettingsInput = $state<HTMLInputElement>()
  let resetDialog = $state<HTMLDialogElement>()
  let resetting = $state(false)
  let resetFailed = $state(false)
  let syncPending = $state(false)
  let syncNotice = $state("")
  let syncError = $state("")
  let syncErrorDetail = $state("")
  let syncExportedAt = $state<number>()
  let syncImportedAt = $state<number>()
  const dateFormat = new Intl.DateTimeFormat(browser.i18n.getUILanguage(), { dateStyle: "medium", timeStyle: "short" })

  onMount(() => {
    void browser.storage.local
      .get(["settingsSyncExportedAt", "settingsSyncImportedAt"])
      .then(data => {
        if (Number.isFinite(data.settingsSyncExportedAt)) syncExportedAt ??= data.settingsSyncExportedAt as number
        if (Number.isFinite(data.settingsSyncImportedAt)) syncImportedAt ??= data.settingsSyncImportedAt as number
      })
      .catch(console.error)
  })

  async function applySettings(
    data: unknown,
    generation: string | undefined,
    warn = (message: string) => alert(message)
  ) {
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid settings")
    if (!("version" in data) || data.version !== browser.runtime.getManifest().version) {
      warn(browser.i18n.getMessage("settingsOldVersion"))
    }
    await processUpdate(data, validateRuleBudget, { generation })
  }

  function importFailed(key: string, error: unknown) {
    console.error(error)
    const message = browser.i18n.getMessage(key)
    alert(error instanceof Error && error.message ? `${message}\n${error.message}` : message)
  }

  async function importFile(file: File) {
    try {
      const generation = await getSettingsGeneration()
      await applySettings(JSON.parse(await file.text()), generation)
    } catch (error) {
      importFailed("settingsImportFailed", error)
    }
  }

  function exportSettings() {
    const version = browser.runtime.getManifest().version
    const file = new Blob([JSON.stringify({ ...settings, version }, null, 2)], { type: "application/json" })
    const anchor = document.createElement("a")
    const url = URL.createObjectURL(file)
    anchor.href = url
    anchor.download = `libredirect-settings-v${version}-${new Date().toISOString().slice(0, 19).replaceAll(":", "-")}.json`
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  async function syncSettings(direction: "export" | "import") {
    if (syncPending) return
    syncPending = true
    syncNotice = ""
    syncError = ""
    syncErrorDetail = ""
    try {
      if (direction === "export") {
        const version = browser.runtime.getManifest().version
        await writeSyncBackup(browser.storage.sync, { ...settings, version })
        syncExportedAt = Date.now()
        syncNotice = browser.i18n.getMessage("settingsSyncExported")
        await browser.storage.local.set({ settingsSyncExportedAt: syncExportedAt }).catch(console.error)
      } else {
        const generation = await getSettingsGeneration()
        const settings = await readSyncBackup(browser.storage.sync)
        if (settings === undefined) {
          syncError = browser.i18n.getMessage("noSyncedSettings")
          return
        }
        let warning = ""
        await applySettings(settings, generation, message => (warning = message))
        syncImportedAt = Date.now()
        syncNotice = [browser.i18n.getMessage("settingsSyncImported"), warning].filter(Boolean).join(" ")
        await browser.storage.local.set({ settingsSyncImportedAt: syncImportedAt }).catch(console.error)
      }
    } catch (error) {
      console.error(error)
      const key =
        error instanceof SyncBackupError
          ? error.code === "tooLarge"
            ? "settingsSyncTooLarge"
            : "settingsSyncIncomplete"
          : direction === "export"
            ? "settingsSyncExportFailed"
            : "settingsSyncImportFailed"
      syncError = browser.i18n.getMessage(key)
      if (direction === "import" && error instanceof Error && !(error instanceof SyncBackupError)) {
        syncErrorDetail = error.message
      }
    } finally {
      syncPending = false
    }
  }

  async function resetSettings() {
    resetting = true
    resetFailed = false
    try {
      await initDefaults()
      resetDialog?.close()
    } catch {
      resetFailed = true
    } finally {
      resetting = false
    }
  }
</script>

<div class="buttons">
  <Button onclick={() => importSettingsInput?.click()}>
    <ImportIcon class="margin margin_{document.body.dir}" />
    {browser.i18n.getMessage("importSettings") || "Import Settings"}
  </Button>
  <input
    type="file"
    accept=".json"
    style="display: none;"
    bind:this={importSettingsInput}
    onchange={event => {
      const file = event.currentTarget.files?.[0]
      if (file) void importFile(file)
      event.currentTarget.value = ""
    }}
  />

  <Button onclick={exportSettings}>
    <ExportIcon class="margin margin_{document.body.dir}" />
    {browser.i18n.getMessage("exportSettings") || "Export Settings"}
  </Button>

  <Button onclick={() => syncSettings("export")} disabled={syncPending}>
    <ExportIcon class="margin margin_{document.body.dir}" />
    {browser.i18n.getMessage("exportSettingsToSync") || "Export Settings to Sync"}
  </Button>

  <Button onclick={() => syncSettings("import")} disabled={syncPending}>
    <ImportIcon class="margin margin_{document.body.dir}" />
    {browser.i18n.getMessage("importSettingsFromSync") || "Import Settings from Sync"}
  </Button>

  <Button
    onclick={() => {
      resetFailed = false
      resetDialog?.showModal()
    }}
  >
    <ResetIcon class="margin margin_{document.body.dir}" />
    {browser.i18n.getMessage("resetSettings") || "Reset Settings"}
  </Button>
</div>

{#if syncError}
  <p role="alert">
    {syncError}
    {#if syncErrorDetail}
      <br />{syncErrorDetail}
    {/if}
  </p>
{/if}
{#if syncNotice}
  <p role="status">{syncNotice}</p>
{/if}
{#if syncExportedAt}
  <p>{browser.i18n.getMessage("settingsSyncLastExport", dateFormat.format(syncExportedAt))}</p>
{/if}
{#if syncImportedAt}
  <p>{browser.i18n.getMessage("settingsSyncLastImport", dateFormat.format(syncImportedAt))}</p>
{/if}

<dialog bind:this={resetDialog} aria-labelledby="reset-title">
  <h3 id="reset-title">{browser.i18n.getMessage("resetSettings") || "Reset Settings"}</h3>
  <p>{browser.i18n.getMessage("settingsResetConfirmation")}</p>
  {#if resetFailed}
    <p role="alert">{browser.i18n.getMessage("settingsResetFailed")}</p>
  {/if}
  <div class="dialog-actions">
    <Button disabled={resetting} onclick={() => resetDialog?.close()}>
      {browser.i18n.getMessage("cancel")}
    </Button>
    <Button class="confirm-reset" disabled={resetting} onclick={resetSettings}>
      {browser.i18n.getMessage("resetSettings") || "Reset Settings"}
    </Button>
  </div>
</dialog>

<style>
  .buttons {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  dialog {
    box-sizing: border-box;
    max-inline-size: min(92vw, 28rem);
    padding: 20px;
    border: 1px solid var(--border-color);
    border-radius: 14px;
    background: var(--bg-panel);
    color: var(--text);
  }

  dialog::backdrop {
    background: rgb(0 0 0 / 50%);
  }

  h3 {
    margin: 0;
  }

  .dialog-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px;
  }

  .dialog-actions :global(.confirm-reset) {
    color: var(--danger);
  }

  .buttons :global(.margin) {
    margin-inline-end: 8px;
    flex-shrink: 0;
  }

  @media (max-width: 32rem) {
    .buttons {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
    }

    .buttons :global(button) {
      justify-content: flex-start;
      text-align: start;
    }
  }
</style>

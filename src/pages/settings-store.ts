import { writable } from "svelte/store"
import { getDefaults } from "../assets/javascripts/preferences.ts"
import {
  applySettingsSnapshot,
  editSettingList,
  readSettingsSnapshot,
  settingsChanged,
  settingsListChanged,
  writeSetting,
} from "../assets/javascripts/settings.ts"
import type { SettingsSnapshot } from "../assets/javascripts/settings.ts"
import type { Settings } from "../assets/javascripts/types.ts"

export function settingsStore() {
  const error = writable(false)
  const store = writable<Settings | null>(null, set => {
    error.set(false)
    let current: SettingsSnapshot | undefined
    let disposed = false
    let readingLists = false
    let listsChanged = false
    const pending: Record<string, chrome.storage.StorageChange>[] = []

    function reloadLists() {
      listsChanged = true
      if (readingLists) return
      readingLists = true
      void (async () => {
        // List edits have independent keys. Read their storage order so the
        // UI and the worker agree on which configured instance comes first.
        while (listsChanged && !disposed) {
          listsChanged = false
          const before = current
          const snapshot = await readSettingsSnapshot()
          if (before !== current) listsChanged = true
          else if (snapshot && !disposed) {
            current = snapshot
            set(snapshot.settings)
          }
        }
      })()
        .catch(console.error)
        .finally(() => {
          readingLists = false
        })
    }

    const changed: Parameters<typeof chrome.storage.onChanged.addListener>[0] = (changes, area) => {
      if (area !== "local" || !settingsChanged(changes)) return
      if (!current) pending.push(changes)
      else {
        const next = applySettingsSnapshot(current, changes)
        if (next !== current) set(next.settings)
        current = next
        if (settingsListChanged(changes)) reloadLists()
      }
    }
    chrome.storage.onChanged.addListener(changed)
    void (async () => {
      current = await readSettingsSnapshot()
      if (!current) {
        const baseline = await getDefaults()
        current = { settings: baseline, baseline }
      }
      const reload = pending.some(settingsListChanged)
      for (const changes of pending) current = applySettingsSnapshot(current, changes)
      pending.length = 0
      if (!disposed) set(current.settings)
      if (reload && !disposed) reloadLists()
    })().catch(problem => {
      console.error(problem)
      pending.length = 0
      chrome.storage.onChanged.removeListener(changed)
      if (!disposed) error.set(true)
    })
    return () => {
      disposed = true
      chrome.storage.onChanged.removeListener(changed)
    }
  })

  function save(section: string, value: unknown, field?: string) {
    return writeSetting(section, value, field).catch(error => {
      alert(chrome.i18n.getMessage("settingsSaveFailed"))
      throw error
    })
  }

  function updateList(
    section: string,
    edit: (current: readonly string[]) => readonly string[],
    field?: string,
    validate?: (settings: Settings) => Promise<void>
  ) {
    return editSettingList(section, edit, field, validate).catch(error => {
      if (!validate) alert(chrome.i18n.getMessage("settingsSaveFailed"))
      throw error
    })
  }

  return { subscribe: store.subscribe, save, updateList, error: { subscribe: error.subscribe } }
}

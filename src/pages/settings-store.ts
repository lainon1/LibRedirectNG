import { writable } from "svelte/store"
import { getDefaults } from "../assets/javascripts/preferences.ts"
import {
  applySettingsSnapshot,
  readSettingsSnapshot,
  settingsChanged,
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
    const pending: Record<string, chrome.storage.StorageChange>[] = []
    const changed: Parameters<typeof chrome.storage.onChanged.addListener>[0] = (changes, area) => {
      if (area !== "local" || !settingsChanged(changes)) return
      if (!current) pending.push(changes)
      else {
        const next = applySettingsSnapshot(current, changes)
        if (next !== current) set(next.settings)
        current = next
      }
    }
    chrome.storage.onChanged.addListener(changed)
    void (async () => {
      current = await readSettingsSnapshot()
      if (!current) {
        const baseline = await getDefaults()
        current = { settings: baseline, baseline }
      }
      for (const changes of pending) current = applySettingsSnapshot(current, changes)
      pending.length = 0
      if (!disposed) set(current.settings)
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

  return { subscribe: store.subscribe, save, error: { subscribe: error.subscribe } }
}

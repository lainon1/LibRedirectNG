import { writable } from "svelte/store"
import { getDefaults } from "../assets/javascripts/preferences.ts"
import {
  applySettingsSnapshot,
  editSettingList,
  readSettingsSnapshot,
  settingsChanged,
  settingsNeedReload,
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
    let reading = false
    let dirty = false

    function reload() {
      dirty = true
      if (reading) return
      reading = true
      void (async () => {
        try {
          while (dirty && !disposed) {
            dirty = false
            const snapshot = await readSettingsSnapshot()
            const baseline = snapshot ? undefined : await getDefaults()
            if (dirty || disposed) continue
            if (snapshot) current = snapshot
            else if (baseline) current = { settings: baseline, baseline }
            if (current) {
              error.set(false)
              set(current.settings)
            }
          }
        } catch (problem) {
          console.error(problem)
          if (!current && !disposed) error.set(true)
        } finally {
          reading = false
        }
      })()
    }

    const changed: Parameters<typeof chrome.storage.onChanged.addListener>[0] = (changes, area) => {
      if (area !== "local" || !settingsChanged(changes)) return
      if (!current || reading || settingsNeedReload(changes)) reload()
      else {
        const next = applySettingsSnapshot(current, changes)
        const different = next !== current
        current = next
        if (different) set(next.settings)
      }
    }
    chrome.storage.onChanged.addListener(changed)
    reload()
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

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
import type { InstancePickContext, NavigationMessage, Settings } from "../assets/javascripts/types.ts"
import { bundledConfig } from "../assets/javascripts/utils.ts"

type SaveErrorHandler = (error: unknown) => void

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
          let retry = true
          while (dirty && !disposed) {
            dirty = false
            try {
              const snapshot = await readSettingsSnapshot()
              if (dirty || disposed) continue
              const baseline = snapshot ? undefined : await getDefaults()
              if (dirty || disposed) continue
              if (snapshot) current = snapshot
              else if (baseline) current = { settings: baseline, baseline }
              if (current) {
                error.set(false)
                set(current.settings)
              }
              retry = true
            } catch (problem) {
              if (dirty || disposed) continue
              if (retry) {
                retry = false
                dirty = true
                continue
              }
              console.error(problem)
              if (!current) error.set(true)
            }
          }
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

  function saveFailed(error: unknown, reportError?: SaveErrorHandler) {
    if (reportError) {
      reportError(error)
      return false
    }
    const message = chrome.i18n.getMessage("settingsSaveFailed")
    alert(error instanceof Error && error.message ? `${message}\n${error.message}` : message)
    return false
  }

  async function sendRuleEdit(request: NavigationMessage, reportError?: SaveErrorHandler) {
    try {
      const reply: { valid?: boolean; error?: string } | undefined = await chrome.runtime.sendMessage(request)
      if (!reply?.valid) throw new Error(reply?.error)
      return true
    } catch (error) {
      return saveFailed(error, reportError)
    }
  }

  async function save(section: string, value: unknown, field?: string, reportError?: SaveErrorHandler) {
    if (section === "priorityInstances" && (value === null || typeof value === "string")) {
      return sendRuleEdit({ message: "saveRuleSetting", section, value, field }, reportError)
    }
    if (
      (typeof value === "string" || typeof value === "boolean") &&
      (field === undefined ? section === "redirectOnlyInIncognito" : Object.hasOwn(bundledConfig.services, section))
    ) {
      return sendRuleEdit({ message: "saveRuleSetting", section, value, field }, reportError)
    }
    try {
      return (await writeSetting(section, value, field)) || saveFailed(undefined, reportError)
    } catch (error) {
      return saveFailed(error, reportError)
    }
  }

  function updateList(section: string, edit: (current: readonly string[]) => readonly string[], field?: string) {
    return editSettingList(section, edit, field)
      .then(saved => saved || saveFailed(undefined))
      .catch(saveFailed)
  }

  function updateInstances(
    frontend: string,
    add: readonly string[],
    remove: readonly string[] | "all" = [],
    pickContext?: InstancePickContext
  ) {
    return sendRuleEdit({ message: "editInstances", frontend, add, remove, pickContext })
  }

  return {
    subscribe: store.subscribe,
    save,
    updateList,
    updateInstances,
    error: { subscribe: error.subscribe },
  }
}

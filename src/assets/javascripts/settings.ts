import { isRecord } from "./types.ts"
import type { Settings } from "./types.ts"

const storage = globalThis.chrome.storage.local
const prefix = "settings/"
type Changes = Record<string, chrome.storage.StorageChange>

function parts(key: string) {
  return key.slice(prefix.length).split("/")
}

function isPatch(key: string) {
  return key.startsWith(prefix)
}

function setOwn(record: Record<string, unknown>, key: string, value: unknown) {
  Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true })
}

function applyPatches(settings: Settings, patches: Iterable<readonly [string, unknown]>) {
  let draft: Settings | undefined
  const copiedSections = new Set<string>()
  for (const [key, value] of patches) {
    const [section, field] = parts(key)
    draft ??= { ...settings }
    if (field === undefined) {
      setOwn(draft, section, value)
      copiedSections.delete(section)
      continue
    }
    if (!copiedSections.has(section)) {
      const previous = draft[section]
      setOwn(draft, section, isRecord(previous) ? { ...previous } : {})
      copiedSections.add(section)
    }
    setOwn(draft[section] as Record<string, unknown>, field, value)
  }
  return draft ?? settings
}

export async function readSettings(): Promise<Settings | undefined> {
  const keys = (await storage.getKeys()).filter(isPatch)
  const stored = await storage.get(["options", ...keys])
  const base = stored.options as Settings | undefined
  if (!base) return
  // Chrome keeps the old flat object as the baseline for existing installs.
  function* patches() {
    for (const key of keys) {
      if (Object.hasOwn(stored, key)) yield [key, stored[key]] as const
    }
  }
  return applyPatches(base, patches())
}

export function settingsChanged(changes: Changes) {
  return Object.keys(changes).some(key => key === "options" || isPatch(key))
}

export function applySettingsChanges(previous: Settings, changes: Changes): Settings {
  const base = (changes.options?.newValue as Settings | undefined) ?? previous
  function* patches() {
    for (const [key, change] of Object.entries(changes)) {
      if (isPatch(key) && Object.hasOwn(change, "newValue")) yield [key, change.newValue] as const
    }
  }
  return applyPatches(base, patches())
}

export async function writeSetting(section: string, value: unknown, field?: string) {
  const key = field === undefined ? `${prefix}${section}` : `${prefix}${section}/${field}`
  await storage.set({ [key]: value })
}

export async function replaceSettings(settings: Settings, clearPingCache = false) {
  const previous = (await storage.getKeys()).filter(isPatch)
  const updates: Record<string, unknown> = { options: settings }
  if (clearPingCache) updates.pingCache = {}
  for (const key of previous) {
    const [section, field] = parts(key)
    const value = settings[section]
    updates[key] = (field === undefined ? value : isRecord(value) ? value[field] : undefined) ?? null
  }
  await storage.set(updates)
}

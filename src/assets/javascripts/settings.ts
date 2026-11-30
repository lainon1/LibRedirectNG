import { isRecord } from "./types.ts"
import type { Settings } from "./types.ts"

const storage = globalThis.chrome.storage.local
const legacyPrefix = "settings/"
const generationPrefix = "settings-v2/"
const generationKey = "settingsGeneration"
type Changes = Record<string, chrome.storage.StorageChange>

export type SettingsSnapshot = { settings: Settings; baseline: Settings; generation?: string }

function patchPrefix(generation: string | undefined) {
  return generation ? `${generationPrefix}${generation}/` : legacyPrefix
}

function generationOf(value: unknown) {
  return typeof value === "string" ? value : undefined
}

function isPatch(key: string) {
  return key.startsWith(legacyPrefix) || key.startsWith(generationPrefix)
}

function setOwn(record: Record<string, unknown>, key: string, value: unknown) {
  Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true })
}

function applyPatches(settings: Settings, patches: Iterable<readonly [string, unknown]>) {
  let draft: Settings | undefined
  const copiedSections = new Set<string>()
  for (const [key, value] of patches) {
    const [section, field] = key.split("/")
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

export async function readSettingsSnapshot(): Promise<SettingsSnapshot | undefined> {
  const stored = await storage.get(null)
  const base = stored.options as Settings | undefined
  if (!base) return
  const generation = generationOf(stored[generationKey])
  const prefix = patchPrefix(generation)
  function* patches() {
    for (const [key, value] of Object.entries(stored)) {
      if (key.startsWith(prefix)) yield [key.slice(prefix.length), value] as const
    }
  }
  return { settings: applyPatches(base, patches()), baseline: base, generation }
}

export async function readSettings() {
  return (await readSettingsSnapshot())?.settings
}

export function settingsChanged(changes: Changes) {
  return Object.keys(changes).some(key => key === "options" || key === generationKey || isPatch(key))
}

export function applySettingsChanges(previous: Settings, changes: Changes, generation?: string): Settings {
  const base = (changes.options?.newValue as Settings | undefined) ?? previous
  const prefix = patchPrefix(generation)
  function* patches() {
    for (const [key, change] of Object.entries(changes)) {
      if (key.startsWith(prefix) && Object.hasOwn(change, "newValue")) {
        yield [key.slice(prefix.length), change.newValue] as const
      }
    }
  }
  return applyPatches(base, patches())
}

export function applySettingsSnapshot(previous: SettingsSnapshot, changes: Changes): SettingsSnapshot {
  const generation = changes[generationKey] ? generationOf(changes[generationKey].newValue) : previous.generation
  const baseline = (changes.options?.newValue as Settings | undefined) ?? previous.baseline
  const reset = generation !== previous.generation || baseline !== previous.baseline
  const settings = applySettingsChanges(reset ? baseline : previous.settings, changes, generation)
  return !reset && settings === previous.settings ? previous : { settings, baseline, generation }
}

export async function writeSetting(section: string, value: unknown, field?: string) {
  const stored = await storage.get(generationKey)
  const prefix = patchPrefix(generationOf(stored[generationKey]))
  const key = field === undefined ? `${prefix}${section}` : `${prefix}${section}/${field}`
  await storage.set({ [key]: value })
}

export async function replaceSettings(settings: Settings, clearPingCache = false) {
  // A patch captured before this write belongs to the previous baseline, even
  // if another page or the split incognito worker finishes writing it later.
  const previous = (await storage.getKeys()).filter(isPatch)
  const updates: Record<string, unknown> = { options: settings, [generationKey]: crypto.randomUUID() }
  if (clearPingCache) updates.pingCache = {}
  await storage.set(updates)
  if (previous.length) await storage.remove(previous).catch(console.error)
}

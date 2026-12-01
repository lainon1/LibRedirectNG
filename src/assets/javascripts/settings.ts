import { isRecord } from "./types.ts"
import type { Settings } from "./types.ts"

const legacyPrefix = "settings/"
const generationPrefix = "settings-v2/"
const listPrefix = "settings-list/"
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
  return key.startsWith(legacyPrefix) || key.startsWith(generationPrefix) || key.startsWith(listPrefix)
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

function snapshotFromStorage(stored: Record<string, unknown>): SettingsSnapshot | undefined {
  const base = stored.options as Settings | undefined
  if (!base) return
  const generation = generationOf(stored[generationKey])
  const prefix = patchPrefix(generation)
  function* patches() {
    for (const [key, value] of Object.entries(stored)) {
      if (key.startsWith(prefix)) yield [key.slice(prefix.length), value] as const
    }
  }
  return {
    settings: applyListPatches(applyPatches(base, patches()), Object.entries(stored), generation),
    baseline: base,
    generation,
  }
}

export async function readSettingsSnapshot(): Promise<SettingsSnapshot | undefined> {
  return snapshotFromStorage(await globalThis.chrome.storage.local.get(null))
}

export async function readSettings() {
  return (await readSettingsSnapshot())?.settings
}

export function settingsChanged(changes: Changes) {
  return Object.keys(changes).some(key => key === "options" || key === generationKey || isPatch(key))
}

export function settingsListChanged(changes: Changes) {
  return Object.keys(changes).some(key => key.startsWith(listPrefix))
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
  function* listChanges() {
    for (const [key, change] of Object.entries(changes)) yield [key, change.newValue] as const
  }
  return applyListPatches(applyPatches(base, patches()), listChanges(), generation)
}

export function applySettingsSnapshot(previous: SettingsSnapshot, changes: Changes): SettingsSnapshot {
  const generation = changes[generationKey] ? generationOf(changes[generationKey].newValue) : previous.generation
  const baseline = (changes.options?.newValue as Settings | undefined) ?? previous.baseline
  const reset = generation !== previous.generation || baseline !== previous.baseline
  const settings = applySettingsChanges(reset ? baseline : previous.settings, changes, generation)
  return !reset && settings === previous.settings ? previous : { settings, baseline, generation }
}

export async function writeSetting(section: string, value: unknown, field?: string) {
  const storage = globalThis.chrome.storage.local
  const stored = await storage.get(generationKey)
  const prefix = patchPrefix(generationOf(stored[generationKey]))
  const key = field === undefined ? `${prefix}${section}` : `${prefix}${section}/${field}`
  await storage.set({ [key]: value })
}

export async function replaceSettings(settings: Settings, clearPingCache = false) {
  const storage = globalThis.chrome.storage.local
  // A patch captured before this write belongs to the previous baseline, even
  // if another page or the split incognito worker finishes writing it later.
  const previous = (await storage.getKeys()).filter(isPatch)
  const updates: Record<string, unknown> = { options: settings, [generationKey]: crypto.randomUUID() }
  if (clearPingCache) updates.pingCache = {}
  await storage.set(updates)
  if (previous.length) await storage.remove(previous).catch(console.error)
}

function listKeyPrefix(generation?: string) {
  return `${listPrefix}${generation ?? "legacy"}/`
}

function settingList(settings: Settings, section: string, field?: string): readonly string[] {
  const value = settings[section]
  const list: unknown = field === undefined ? value : isRecord(value) ? value[field] : undefined
  return Array.isArray(list) ? list.filter((item: unknown): item is string => typeof item === "string") : []
}

function applyListPatches(settings: Settings, entries: Iterable<readonly [string, unknown]>, generation?: string) {
  const prefix = listKeyPrefix(generation)
  const lists = new Map<string, Set<string>>()
  for (const [key, present] of entries) {
    if (typeof present !== "boolean" || !key.startsWith(prefix)) continue
    const parts = key.slice(prefix.length).split("/", 2)
    const [section, field] = parts
    if (!section || field === undefined) continue
    const path = `${section}/${field}`
    const item = key.slice(prefix.length + path.length + 1)
    let list = lists.get(path)
    if (!list) {
      list = new Set(settingList(settings, section, field || undefined))
      lists.set(path, list)
    }
    if (present) list.add(item)
    else list.delete(item)
  }
  return applyPatches(
    settings,
    Array.from(lists, ([path, values]) => [path.endsWith("/") ? path.slice(0, -1) : path, [...values]] as const)
  )
}

export async function editSettingList(
  section: string,
  edit: (current: readonly string[]) => readonly string[],
  field?: string,
  validate?: (settings: Settings) => Promise<void>
) {
  const storage = globalThis.chrome.storage.local
  const snapshot = snapshotFromStorage(await storage.get(null))
  if (!snapshot) throw new Error("Settings have not loaded")
  const before = new Set(settingList(snapshot.settings, section, field))
  const after = new Set(edit([...before]))
  const prefix = `${listKeyPrefix(snapshot.generation)}${section}/${field ?? ""}/`
  const changes: Record<string, boolean> = {}
  // Store membership independently so overlapping edits of different items
  // can merge even when they originate in different extension contexts.
  for (const value of after) if (!before.has(value)) changes[prefix + value] = true
  for (const value of before) if (!after.has(value)) changes[prefix + value] = false
  if (Object.keys(changes).length === 0) return
  if (validate) {
    await validate(applyListPatches(snapshot.settings, Object.entries(changes), snapshot.generation))
  }
  await storage.set(changes)
}

export async function removedInstances(): Promise<Record<string, string[]>> {
  const stored = await globalThis.chrome.storage.local.get(null)
  const prefix = listKeyPrefix(generationOf(stored[generationKey]))
  const results: Record<string, string[]> = Object.create(null)
  for (const [key, present] of Object.entries(stored)) {
    if (present !== false || !key.startsWith(prefix)) continue
    const suffix = key.slice(prefix.length)
    const separator = suffix.indexOf("//")
    if (separator > 0) (results[suffix.slice(0, separator)] ??= []).push(suffix.slice(separator + 2))
  }
  return results
}

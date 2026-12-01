import { isRecord } from "./types.ts"
import type { Settings } from "./types.ts"

const legacyPrefix = "settings/"
const generationPrefix = "settings-v2/"
const listPrefix = "settings-list/"
const generationKey = "settingsGeneration"
const prioritySection = "priorityInstances"
type Changes = Record<string, chrome.storage.StorageChange>
type ListMembership = boolean | string | { removed: string }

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
  let settings = applyListPatches(applyPatches(base, patches()), Object.entries(stored), generation)
  const priorities: unknown = settings.priorityInstances
  if (isRecord(priorities) && Object.keys(priorities).length) {
    const entries = Object.entries(priorities).map(([frontend, saved]) => {
      const instance = isRecord(saved) ? saved.instance : saved
      if (typeof instance !== "string" || !settingList(settings, frontend).includes(instance)) return [frontend, null]
      const member = stored[`${listKeyPrefix(generation)}${frontend}//${instance}`]
      const membership = typeof member === "string" ? member : null
      const pinnedMembership = isRecord(saved) ? saved.membership : null
      return [frontend, membership === pinnedMembership ? instance : null]
    })
    settings = { ...settings, priorityInstances: Object.fromEntries(entries) }
  }
  return { settings, baseline: base, generation }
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

export function settingsNeedReload(changes: Changes) {
  // Pins depend on independently updated list membership. Read both from one storage snapshot.
  return Object.keys(changes).some(
    key =>
      key.startsWith(listPrefix) ||
      (isPatch(key) && (key.endsWith(`/${prioritySection}`) || key.includes(`/${prioritySection}/`)))
  )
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
  if (section === prioritySection && field !== undefined && typeof value === "string") {
    const stored = await storage.get(null)
    const snapshot = snapshotFromStorage(stored)
    if (!snapshot || !settingList(snapshot.settings, field).includes(value)) return
    const { generation } = snapshot
    const member = stored[`${listKeyPrefix(generation)}${field}//${value}`]
    await storage.set({
      [`${patchPrefix(generation)}${section}/${field}`]: {
        instance: value,
        membership: typeof member === "string" ? member : null,
      },
    })
    return
  }
  const stored = await storage.get(generationKey)
  const prefix = patchPrefix(generationOf(stored[generationKey]))
  const key = field === undefined ? `${prefix}${section}` : `${prefix}${section}/${field}`
  await storage.set({ [key]: value })
}

export async function replaceSettings(
  settings: Settings,
  { clearPingCache, preserveInstanceHistory }: { clearPingCache?: boolean; preserveInstanceHistory?: boolean } = {}
) {
  const storage = globalThis.chrome.storage.local
  // A patch captured before this write belongs to the previous baseline, even
  // if another page or the split incognito worker finishes writing it later.
  const stored = preserveInstanceHistory ? await storage.get(null) : undefined
  const previous = (stored ? Object.keys(stored) : await storage.getKeys()).filter(isPatch)
  const generation = crypto.randomUUID()
  const updates: Record<string, unknown> = { options: settings, [generationKey]: generation }
  if (stored) {
    for (const [frontend, instance] of removedInstanceEntries(stored)) {
      const configured = settings[frontend]
      if (Array.isArray(configured) && !configured.includes(instance)) {
        updates[`${listKeyPrefix(generation)}${frontend}//${instance}`] = false
      }
    }
  }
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

function removedMembership(value: unknown) {
  if (value === false) return "legacy"
  if (isRecord(value) && typeof value.removed === "string") return value.removed
}

function applyListPatches(settings: Settings, entries: Iterable<readonly [string, unknown]>, generation?: string) {
  const prefix = listKeyPrefix(generation)
  const lists = new Map<string, Set<string>>()
  for (const [key, present] of entries) {
    if (!key.startsWith(prefix)) continue
    const removed = removedMembership(present)
    if (!removed && present !== true && typeof present !== "string") continue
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
    if (removed) list.delete(item)
    else list.add(item)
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
  const stored = await storage.get(null)
  const snapshot = snapshotFromStorage(stored)
  if (!snapshot) throw new Error("Settings have not loaded")
  const before = new Set(settingList(snapshot.settings, section, field))
  const after = new Set(edit([...before]))
  const prefix = `${listKeyPrefix(snapshot.generation)}${section}/${field ?? ""}/`
  const changes: Record<string, ListMembership> = {}
  // Store membership independently so overlapping edits of different items
  // can merge even when they originate in different extension contexts.
  // A re-add uses the previous removal's ID so concurrent saves of the same
  // instance agree on its membership and an old pin cannot become active again.
  for (const value of after) {
    if (!before.has(value)) {
      const key = prefix + value
      changes[key] = field === undefined ? (removedMembership(stored[key]) ?? true) : true
    }
  }
  for (const value of before) {
    if (!after.has(value)) changes[prefix + value] = field === undefined ? { removed: crypto.randomUUID() } : false
  }
  if (Object.keys(changes).length === 0) return
  if (validate) {
    const pending = Object.fromEntries(Object.entries(changes).map(([key, newValue]) => [key, { newValue }]))
    await validate(applySettingsChanges(snapshot.settings, pending, snapshot.generation))
  }
  await storage.set(changes)
}

function* removedInstanceEntries(stored: Record<string, unknown>) {
  const prefix = listKeyPrefix(generationOf(stored[generationKey]))
  for (const [key, present] of Object.entries(stored)) {
    if (!key.startsWith(prefix) || !removedMembership(present)) continue
    const entry = /^([^/]+)\/\/(https?:\/\/.+)$/.exec(key.slice(prefix.length))
    if (entry) yield [entry[1], entry[2]] as const
  }
}

export async function removedInstances(): Promise<Record<string, string[]>> {
  const stored = await globalThis.chrome.storage.local.get(null)
  const results = Object.create(null) as Record<string, string[]>
  for (const [frontend, instance] of removedInstanceEntries(stored)) {
    const instances = (results[frontend] ??= [])
    instances.push(instance)
  }
  return results
}

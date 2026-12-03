import { isRecord } from "./types.ts"
import type { PingCache, Settings } from "./types.ts"

const legacyPrefix = "settings/"
const generationPrefix = "settings-v2/"
const listPrefix = "settings-list/"
const pendingPrefix = "settings-pending/"
const pendingLifetime = 120_000
const generationKey = "settingsGeneration"
const prioritySection = "priorityInstances"
const pingGenerationKey = "pingCacheGeneration"
const pingPrefix = "ping-cache/"
type Changes = Record<string, chrome.storage.StorageChange>
type ListMembership = boolean | string | { removed: string }
type OwnedPatch = { writeId: string; value: unknown }

export type SettingsSnapshot = { settings: Settings; baseline: Settings; generation?: string }
type ValidateSettings = (settings: Settings) => Promise<void>
type BeforeCommit = (proposed: Settings, previous: Settings) => Promise<boolean>
type ListEditOptions = { expected?: { generation?: string }; beforeCommit?: BeforeCommit }
type SettingsReplacement = Settings | ((current: Settings | undefined) => Settings)

function withSettingsLock<T>(operation: () => Promise<T>) {
  const locks = globalThis.navigator?.locks
  return locks ? locks.request("libredirect-settings-replacement", operation) : operation()
}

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

function isOwnedPatch(value: unknown): value is OwnedPatch {
  return isRecord(value) && typeof value.writeId === "string" && Object.hasOwn(value, "value")
}

function patchValue(value: unknown) {
  return isOwnedPatch(value) ? value.value : value
}

function applyPatches(settings: Settings, patches: Iterable<readonly [string, unknown]>) {
  let draft: Settings | undefined
  const copiedSections = new Set<string>()
  for (const [key, stored] of patches) {
    const [section, field] = key.split("/")
    const value = patchValue(stored)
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
      const member = patchValue(stored[`${listKeyPrefix(generation)}${frontend}//${instance}`])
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

export async function getSettingsGeneration() {
  const stored = await globalThis.chrome.storage.local.get(generationKey)
  return generationOf(stored[generationKey])
}

export async function hasConfiguredInstance(frontend: string, instance: string, generation?: string) {
  const patch = `${patchPrefix(generation)}${frontend}`
  const member = `${listKeyPrefix(generation)}${frontend}//${instance}`
  const stored = await globalThis.chrome.storage.local.get(["options", generationKey, patch, member])
  if (generationOf(stored[generationKey]) !== generation) {
    const settings = await readSettings()
    return !!settings && settingList(settings, frontend).includes(instance)
  }
  const options = stored.options as Settings | undefined
  if (!options) return false
  const membership = patchValue(stored[member])
  if (removedMembership(membership)) return false
  if (membership === true || typeof membership === "string") return true
  const list = Object.hasOwn(stored, patch) ? patchValue(stored[patch]) : options[frontend]
  return Array.isArray(list) && list.includes(instance)
}

export function settingsChanged(changes: Changes) {
  return Object.keys(changes).some(key => key === "options" || key === generationKey || isPatch(key))
}

export function settingsNeedReload(changes: Changes) {
  // Pins depend on independently updated list membership. Read both from one storage snapshot.
  return Object.entries(changes).some(
    ([key, change]) =>
      key.startsWith(listPrefix) ||
      (isPatch(key) &&
        (!Object.hasOwn(change, "newValue") ||
          key.endsWith(`/${prioritySection}`) ||
          key.includes(`/${prioritySection}/`)))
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

export async function writeSetting(section: string, value: unknown, field?: string, validate?: ValidateSettings) {
  const storage = globalThis.chrome.storage.local
  if (section === prioritySection && field !== undefined && typeof value === "string") {
    const stored = await storage.get(null)
    const snapshot = snapshotFromStorage(stored)
    if (!snapshot || !settingList(snapshot.settings, field).includes(value)) return false
    const { generation } = snapshot
    const member = patchValue(stored[`${listKeyPrefix(generation)}${field}//${value}`])
    const changes = {
      [`${patchPrefix(generation)}${section}/${field}`]: {
        instance: value,
        membership: typeof member === "string" ? member : null,
      },
    }
    const saved = await (validate
      ? commitValidatedChanges(snapshot, stored, changes, validate)
      : savePatches(changes, generation))
    if (!saved) return false
    const latest = await readSettingsSnapshot()
    return !!latest && latest.generation === generation && latest.settings.priorityInstances?.[field] === value
  }
  const stored = await storage.get(validate ? null : generationKey)
  const generation = generationOf(stored[generationKey])
  const prefix = patchPrefix(generation)
  const key = field === undefined ? `${prefix}${section}` : `${prefix}${section}/${field}`
  const changes = { [key]: value }
  if (!validate) return savePatches(changes, generation)
  const snapshot = snapshotFromStorage(stored)
  if (!snapshot) throw new Error("Settings have not loaded")
  return commitValidatedChanges(snapshot, stored, changes, validate)
}

async function savePatches(
  changes: Record<string, unknown>,
  generation?: string,
  beforeWrite?: () => boolean | Promise<boolean>
) {
  return withSettingsLock(async () => {
    const storage = globalThis.chrome.storage.local
    if ((await getSettingsGeneration()) !== generation) return false
    // A reset or import sharing this lock must wait for the navigation and its write.
    if (beforeWrite && (!(await beforeWrite()) || (await getSettingsGeneration()) !== generation)) return false
    if (!Object.keys(changes).length) return true
    await storage.set(changes)
    if ((await getSettingsGeneration()) === generation) return true
    await storage.remove(Object.keys(changes)).catch(console.error)
    return false
  })
}

function pendingEdit(value: unknown) {
  if (isRecord(value) && typeof value.expires === "number" && isRecord(value.changes)) {
    return { expires: value.expires, changes: value.changes }
  }
}

async function commitValidatedChanges(
  snapshot: SettingsSnapshot,
  stored: Record<string, unknown>,
  changes: Record<string, unknown>,
  validate?: ValidateSettings,
  beforeCommit?: BeforeCommit
) {
  if (validate) {
    const proposed = snapshotFromStorage({ ...stored, ...changes })
    if (!proposed) throw new Error("Settings have not loaded")
    await validate(proposed.settings)
  }
  const storage = globalThis.chrome.storage.local
  const now = Date.now()
  const expired = Object.keys(stored).filter(
    key => key.startsWith(pendingPrefix) && (pendingEdit(stored[key])?.expires ?? 0) <= now
  )
  if (expired.length) await storage.remove(expired).catch(console.error)
  const prefix = `${pendingPrefix}${snapshot.generation ?? "legacy"}/`
  const key = prefix + crypto.randomUUID()
  const expires = Date.now() + pendingLifetime
  // Keep unfinished edits visible to budget checks across split profiles.
  // Normal settings reads continue to see only committed patches.
  await storage.set({ [key]: { expires, changes } })
  try {
    const current = await storage.get(null)
    const proposed = snapshotFromStorage({ ...current, ...changes })
    if (!proposed || proposed.generation !== snapshot.generation) return false
    if (validate) {
      await validate(proposed.settings)
      const pending: Record<string, unknown> = {}
      const checkedAt = Date.now()
      for (const [candidate, value] of Object.entries(current)) {
        if (candidate === key || !candidate.startsWith(prefix)) continue
        const edit = pendingEdit(value)
        if (edit && edit.expires > checkedAt) Object.assign(pending, edit.changes)
      }
      if (Object.keys(pending).length) {
        const combined = snapshotFromStorage({ ...current, ...pending, ...changes })
        if (combined) await validate(combined.settings)
      }
    }
    // Retire the payload in the same write so it does not use quota twice.
    return await savePatches(
      { ...changes, [key]: null },
      snapshot.generation,
      () => Date.now() < expires && (!beforeCommit || beforeCommit(proposed.settings, snapshot.settings))
    )
  } finally {
    await storage.remove([key]).catch(console.error)
  }
}

export async function replaceSettings(
  replacement: SettingsReplacement,
  {
    clearPingCache,
    preserveInstanceHistory,
    expected,
  }: { clearPingCache?: boolean; preserveInstanceHistory?: boolean; expected?: { generation?: string } } = {}
) {
  return withSettingsLock(async () => {
    const storage = globalThis.chrome.storage.local
    const stored = preserveInstanceHistory || typeof replacement === "function" ? await storage.get(null) : undefined
    const settings =
      typeof replacement === "function" ? replacement(stored && snapshotFromStorage(stored)?.settings) : replacement
    const expectedGeneration =
      expected ??
      (typeof replacement === "function" ? { generation: generationOf(stored?.[generationKey]) } : undefined)
    const previous = (stored ? Object.keys(stored) : await storage.getKeys()).filter(
      key =>
        isPatch(key) ||
        key.startsWith(pendingPrefix) ||
        (clearPingCache && (key === "pingCache" || key.startsWith(pingPrefix)))
    )
    const generation = crypto.randomUUID()
    const updates: Record<string, unknown> = { options: settings, [generationKey]: generation }
    if (stored && preserveInstanceHistory) {
      for (const [frontend, instance] of removedInstanceEntries(stored)) {
        const configured = settings[frontend]
        if (Array.isArray(configured) && !configured.includes(instance)) {
          updates[`${listKeyPrefix(generation)}${frontend}//${instance}`] = false
        }
      }
    }
    if (clearPingCache) updates[pingGenerationKey] = generation
    if (expectedGeneration && (await getSettingsGeneration()) !== expectedGeneration.generation) return false
    await storage.set(updates)
    if (previous.length) await storage.remove(previous).catch(console.error)
    return true
  })
}

export async function getPingCacheGeneration() {
  const stored = await globalThis.chrome.storage.local.get(pingGenerationKey)
  return generationOf(stored[pingGenerationKey]) ?? "legacy"
}

export function pingCacheCleared(changes: Changes) {
  const generation = changes[pingGenerationKey]
  return !!generation && generation.oldValue !== generation.newValue
}

export async function readPingCache(): Promise<PingCache> {
  const storage = globalThis.chrome.storage.local
  for (;;) {
    const generation = await getPingCacheGeneration()
    const prefix = `${pingPrefix}${generation}/`
    const keys = (await storage.getKeys()).filter(key => key.startsWith(prefix))
    const stored = await storage.get(generation === "legacy" ? ["pingCache", ...keys] : keys)
    if ((await getPingCacheGeneration()) !== generation) continue
    const results: PingCache = { ...(stored.pingCache as PingCache | undefined) }
    for (const key of keys) {
      if (Object.hasOwn(stored, key)) results[key.slice(prefix.length)] = stored[key] as PingCache[string]
    }
    return results
  }
}

export async function savePingResults(generation: string, results: PingCache) {
  const storage = globalThis.chrome.storage.local
  const entries = Object.entries(results).map(([url, result]) => [`${pingPrefix}${generation}/${url}`, result] as const)
  if (!entries.length) return
  if (generation !== (await getPingCacheGeneration())) return
  await storage.set(Object.fromEntries(entries))
  if (generation !== (await getPingCacheGeneration())) await storage.remove(entries.map(([key]) => key))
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
  for (const [key, value] of entries) {
    if (!key.startsWith(prefix)) continue
    const present = patchValue(value)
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
  validate?: ValidateSettings,
  { expected, beforeCommit }: ListEditOptions = {}
) {
  const storage = globalThis.chrome.storage.local
  const stored = await storage.get(null)
  const snapshot = snapshotFromStorage(stored)
  if (!snapshot) throw new Error("Settings have not loaded")
  if (expected && snapshot.generation !== expected.generation) return false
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
      changes[key] = field === undefined ? (removedMembership(patchValue(stored[key])) ?? true) : true
    }
  }
  for (const value of before) {
    if (!after.has(value)) changes[prefix + value] = field === undefined ? { removed: crypto.randomUUID() } : false
  }
  if (Object.keys(changes).length === 0) {
    if (validate && (expected || beforeCommit)) await validate(snapshot.settings)
    if (!beforeCommit) return (await getSettingsGeneration()) === snapshot.generation
    return savePatches(changes, snapshot.generation, () => beforeCommit(snapshot.settings, snapshot.settings))
  }
  if (validate || beforeCommit) return commitValidatedChanges(snapshot, stored, changes, validate, beforeCommit)
  return savePatches(changes, snapshot.generation)
}

const instanceMembership = /^settings-list\/[^/]+\/([^/]+)\/\/(https?:\/\/.+)$/

function* removedInstanceEntries(stored: Record<string, unknown>) {
  const prefix = listKeyPrefix(generationOf(stored[generationKey]))
  for (const [key, present] of Object.entries(stored)) {
    if (!key.startsWith(prefix) || !removedMembership(patchValue(present))) continue
    const entry = instanceMembership.exec(key)
    if (entry) yield [entry[1], entry[2]] as const
  }
}

export async function removedInstances(origin: string): Promise<Record<string, string[]>> {
  const storage = globalThis.chrome.storage.local
  const keys = (await storage.getKeys()).filter(key => {
    const entry = instanceMembership.exec(key)
    return entry && URL.parse(entry[2])?.origin === origin
  })
  const results = Object.create(null) as Record<string, string[]>
  if (!keys.length) return results
  const stored = await storage.get([generationKey, ...keys])
  for (const [frontend, instance] of removedInstanceEntries(stored)) {
    const instances = (results[frontend] ??= [])
    instances.push(instance)
  }
  return results
}

import { isRecord } from "./types.ts"

const itemLimit = 8192
const totalLimit = 102400
const maxItems = 512
const chunkSize = 8000
const chunkPrefix = "options.chunk."
const encoder = new TextEncoder()
let backupWrites = Promise.resolve()

export class SyncBackupError extends Error {
  constructor(readonly code: "tooLarge" | "incomplete") {
    super(code === "tooLarge" ? "Settings exceed the sync quota" : "The synced backup is incomplete")
  }
}

function itemBytes(key: string, value: unknown) {
  return encoder.encode(key + JSON.stringify(value)).length
}

export async function writeSyncBackup(storage: chrome.storage.StorageArea, settings: unknown) {
  const snapshot = new Blob([JSON.stringify(settings)])
  const save = async () => {
    const compressed = snapshot.stream().pipeThrough(new CompressionStream("gzip"))
    const bytes = new Uint8Array(await new Response(compressed).arrayBuffer())
    const encoded = btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(""))
    if (encoded.length > totalLimit) throw new SyncBackupError("tooLarge")

    const existing = await storage.get(null)
    const update: Record<string, unknown> = {}
    // Clear surplus chunks in the same write as the new index.
    for (const key of Object.keys(existing)) {
      if (key.startsWith(chunkPrefix)) update[key] = null
    }

    if (itemBytes("options", encoded) <= itemLimit) {
      update.options = encoded
    } else {
      const generation = crypto.randomUUID()
      const chunks = Math.ceil(encoded.length / chunkSize)
      update.options = { generation, chunks }
      for (let index = 0; index < chunks; index++) {
        const start = index * chunkSize
        update[chunkPrefix + index] = generation + ":" + encoded.slice(start, start + chunkSize)
      }
    }
    const entries = Object.entries({ ...existing, ...update })
    if (
      entries.length > maxItems ||
      entries.reduce((bytes, [key, value]) => bytes + itemBytes(key, value), 0) > totalLimit
    )
      throw new SyncBackupError("tooLarge")
    await storage.set(update)
  }
  // Queue before compression so a later export cannot overtake this snapshot.
  const locks = globalThis.navigator?.locks
  if (locks) return locks.request("libredirect-sync-backup", save)
  const pending = backupWrites.then(save)
  backupWrites = pending.catch(() => {})
  return pending
}

export async function readSyncBackup(storage: chrome.storage.StorageArea): Promise<unknown> {
  const data = await storage.get(null)
  const index: unknown = data.options
  if (index === undefined) return undefined
  let encoded: string
  if (typeof index === "string") {
    encoded = index
  } else {
    if (
      !isRecord(index) ||
      typeof index.generation !== "string" ||
      typeof index.chunks !== "number" ||
      !Number.isInteger(index.chunks) ||
      index.chunks < 1 ||
      index.chunks > Math.ceil(totalLimit / chunkSize)
    ) {
      throw new SyncBackupError("incomplete")
    }
    const prefix = index.generation + ":"
    const chunks: string[] = []
    for (let offset = 0; offset < index.chunks; offset++) {
      const chunk: unknown = data[chunkPrefix + offset]
      if (typeof chunk !== "string" || !chunk.startsWith(prefix)) throw new SyncBackupError("incomplete")
      chunks.push(chunk.slice(prefix.length))
    }
    encoded = chunks.join("")
  }
  if (encoded.length > totalLimit) throw new SyncBackupError("incomplete")
  try {
    const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0))
    const decompressed = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))
    return await new Response(decompressed).json()
  } catch {
    throw new SyncBackupError("incomplete")
  }
}

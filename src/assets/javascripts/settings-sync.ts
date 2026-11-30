import { isRecord } from "./types.ts"

const itemLimit = 8192
const totalLimit = 102400
const chunkSize = 8000
const chunkPrefix = "options.chunk."

export class SyncBackupError extends Error {
  constructor(readonly code: "tooLarge" | "incomplete") {
    super(code === "tooLarge" ? "Settings exceed the sync quota" : "The synced backup is incomplete")
  }
}

function itemBytes(key: string, value: unknown) {
  return new TextEncoder().encode(key + JSON.stringify(value)).length
}

export async function writeSyncBackup(storage: chrome.storage.StorageArea, settings: unknown) {
  const compressed = new Blob([JSON.stringify(settings)]).stream().pipeThrough(new CompressionStream("gzip"))
  const bytes = new Uint8Array(await new Response(compressed).arrayBuffer())
  const encoded = btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(""))
  if (encoded.length > totalLimit) throw new SyncBackupError("tooLarge")
  const existing = await storage.get(null)
  const update: Record<string, unknown> = {}

  // Replacing surplus chunks in the same write avoids a cleanup racing with another export.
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
  const total = Object.entries({ ...existing, ...update }).reduce(
    (bytes, [key, value]) => bytes + itemBytes(key, value),
    0
  )
  if (total > totalLimit) throw new SyncBackupError("tooLarge")
  await storage.set(update)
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
  const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0))
  const decompressed = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))
  return new Response(decompressed).json()
}

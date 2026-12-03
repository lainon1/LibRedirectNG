import { expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { readSyncBackup, writeSyncBackup } from "../src/assets/javascripts/settings-sync.ts"

function syncStorage() {
  const data: Record<string, unknown> = {}
  return {
    data,
    api: {
      get: async () => JSON.parse(JSON.stringify(data)),
      set: async (update: Record<string, unknown>) => {
        for (const [key, value] of Object.entries(update)) {
          expect(new TextEncoder().encode(key + JSON.stringify(value)).length).toBeLessThanOrEqual(8192)
        }
        Object.assign(data, JSON.parse(JSON.stringify(update)))
      },
    } as unknown as chrome.storage.StorageArea,
  }
}

test("imports legacy sync backups and round-trips backups over one item", async () => {
  const { data, api } = syncStorage()
  const legacy = { theme: "dark" }
  data.options = Buffer.from(Bun.gzipSync(JSON.stringify(legacy))).toString("base64")
  expect(await readSyncBackup(api)).toEqual(legacy)

  const large = { exceptions: { url: [randomBytes(18000).toString("base64")] } }
  await writeSyncBackup(api, large)
  const chunkCount = Object.keys(data).filter(key => key.startsWith("options.chunk.")).length
  expect(chunkCount).toBeGreaterThan(1)
  expect(data.options).toHaveProperty("chunks", chunkCount)
  expect(await readSyncBackup(api)).toEqual(large)
  const chunk = data["options.chunk.0"]
  data["options.chunk.0"] = "old-generation:invalid"
  await expect(readSyncBackup(api)).rejects.toMatchObject({ code: "incomplete" })
  data["options.chunk.0"] = chunk

  await writeSyncBackup(api, legacy)
  expect(typeof data.options).toBe("string")
  expect(await readSyncBackup(api)).toEqual(legacy)
  expect(data["options.chunk.0"]).toBeNull()
})

test("preserves an existing backup when the replacement exceeds the total quota", async () => {
  const { api } = syncStorage()
  const saved = { theme: "light" }
  await writeSyncBackup(api, saved)
  const oversized = { exceptions: { url: [randomBytes(96000).toString("base64")] } }
  await expect(writeSyncBackup(api, oversized)).rejects.toMatchObject({ code: "tooLarge" })
  expect(await readSyncBackup(api)).toEqual(saved)
})

test("preserves the old backup when the chunk keys would exceed the item count quota", async () => {
  const { data, api } = syncStorage()
  const saved = { theme: "light" }
  await writeSyncBackup(api, saved)
  for (let index = 0; index < 511; index++) data[`legacy.${index}`] = true
  const replacement = { data: randomBytes(18000).toString("base64") }
  await expect(writeSyncBackup(api, replacement)).rejects.toMatchObject({ code: "tooLarge" })
  expect(await readSyncBackup(api)).toEqual(saved)
  expect(Object.keys(data)).toHaveLength(512)
})

test("reports corrupt sync payloads as incomplete backups", async () => {
  const { data, api } = syncStorage()
  for (const encoded of ["not base64", btoa("not gzip"), Buffer.from(Bun.gzipSync("not JSON")).toString("base64")]) {
    data.options = encoded
    await expect(readSyncBackup(api)).rejects.toMatchObject({ code: "incomplete" })
  }
})

test("saves exports in request order even if the earlier backup compresses more slowly", async () => {
  const { data, api } = syncStorage()
  const descriptor = Object.getOwnPropertyDescriptor(navigator, "locks")
  const OriginalCompression = globalThis.CompressionStream
  let queued: Promise<unknown> = Promise.resolve()
  let locksRequested = 0
  const compressingLarge = Promise.withResolvers<void>()
  const finishLarge = Promise.withResolvers<void>()
  const smallIsQueued = Promise.withResolvers<void>()
  let first = true
  globalThis.CompressionStream = class extends OriginalCompression {
    constructor(format: CompressionFormat) {
      super(format)
      if (!first) return
      first = false
      const readable = this.readable.pipeThrough(
        new TransformStream({
          async transform(chunk, controller) {
            compressingLarge.resolve()
            await finishLarge.promise
            controller.enqueue(chunk)
          },
        })
      )
      Object.defineProperty(this, "readable", { value: readable })
    }
  }
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request(_name: string, operation: () => Promise<unknown>) {
        const saved = queued.then(operation)
        queued = saved.catch(() => {})
        if (++locksRequested === 2) smallIsQueued.resolve()
        return saved
      },
    },
  })
  const large = writeSyncBackup(api, { data: randomBytes(18000).toString("base64") })
  try {
    await compressingLarge.promise
    const saved = { theme: "light" }
    const small = writeSyncBackup(api, saved)
    await Promise.race([smallIsQueued.promise, small])
    finishLarge.resolve()
    await Promise.all([large, small])
    expect(locksRequested).toBe(2)
    expect(await readSyncBackup(api)).toEqual(saved)
    expect(data["options.chunk.0"]).toBeNull()
  } finally {
    finishLarge.resolve()
    await large.catch(() => {})
    globalThis.CompressionStream = OriginalCompression
    if (descriptor) Object.defineProperty(navigator, "locks", descriptor)
    else Reflect.deleteProperty(navigator, "locks")
  }
})

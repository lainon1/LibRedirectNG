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

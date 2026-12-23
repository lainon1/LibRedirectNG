import { mkdir, mkdtemp, rename, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { archiveExtension } from "./build.ts"

const dist = resolve("dist")
const archive = join(dist, "libredirect-chromium.zip")
await mkdir(dist, { recursive: true })
const directory = await mkdtemp(join(dist, ".libredirect-pack-"))
try {
  await rename(await archiveExtension(directory, false), archive)
} finally {
  await rm(directory, { recursive: true, force: true })
}
console.log(`Packed Chromium store upload ${archive}`)

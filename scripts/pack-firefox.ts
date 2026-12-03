import { mkdir, mkdtemp, rename, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { archiveExtension } from "./build.ts"

const dist = resolve("dist")
const archive = join(dist, "libredirect-firefox-unsigned.xpi")
await mkdir(dist, { recursive: true })
const directory = await mkdtemp(join(dist, ".libredirect-pack-"))
try {
  await rename(await archiveExtension(directory, true), archive)
} finally {
  await rm(directory, { recursive: true, force: true })
}
console.log(`Packed unsigned Firefox add-on ${archive}`)

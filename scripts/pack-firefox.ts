import { mkdtemp, rename, rm } from "node:fs/promises"
import { join, resolve } from "node:path"

const build = Bun.spawn(["bun", "run", "build:firefox"], { stdout: "inherit", stderr: "inherit" })
if (await build.exited) process.exit(1)

const archive = resolve("dist/libredirect-firefox-unsigned.xpi")
const directory = await mkdtemp(join(resolve("dist"), "firefox-pack-"))
try {
  const temporary = join(directory, "extension.xpi")
  const zip = Bun.spawn(["zip", "-q", "-X", "-r", temporary, "."], {
    cwd: "dist/libredirect-firefox",
    stderr: "inherit",
  })
  if (await zip.exited) throw new Error("Could not package the Firefox extension")
  await rename(temporary, archive)
} finally {
  await rm(directory, { recursive: true, force: true })
}
console.log(`Packed unsigned Firefox add-on ${archive}`)

import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

test("preserves the last unpacked build when a replacement cannot compile", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "libredirect-build-test-"))
  try {
    const build = fileURLToPath(new URL("../scripts/build.ts", import.meta.url))
    const dist = join(workspace, "dist")
    const output = join(dist, "libredirect-mv3")
    await mkdir(output, { recursive: true })
    await mkdir(join(workspace, "src"))
    await Bun.write(join(workspace, "LICENSE"), "test fixture")
    await Bun.write(join(workspace, "src", "source-only.html"), "should stay out of the last good build")
    await Bun.write(join(output, "manifest.json"), '{"version":"1"}')

    const job = Bun.spawn([process.execPath, build], { cwd: workspace, stdout: "ignore", stderr: "pipe" })
    const [status, error] = await Promise.all([job.exited, new Response(job.stderr).text()])
    expect(status).not.toBe(0)
    expect(error).toContain("src/pages/background/")
    expect(await Bun.file(join(output, "manifest.json")).text()).toBe('{"version":"1"}')
    expect(await readdir(output)).toEqual(["manifest.json"])
    expect(await readdir(dist)).toEqual(["libredirect-mv3"])
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test("builds both browsers from the checkout and packages the manifest despite local ZIP options", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "libredirect-build-inputs-"))
  try {
    const build = fileURLToPath(new URL("../scripts/build.ts", import.meta.url))
    const src = join(workspace, "src")
    await mkdir(join(src, "pages", "background"), { recursive: true })
    await mkdir(join(src, "pages", "options", ".local"), { recursive: true })
    const manifest = {
      version: "9.8.7",
      background: { service_worker: "pages/background/background.js", type: "module" },
      permissions: ["storage", "offscreen"],
      default_locale: "en",
    }
    const messages = {
      hello: {
        message: "Hello, $NAME$",
        description: "A greeting",
        placeholders: { name: { content: "$1", example: "Alice" } },
      },
    }
    await Promise.all([
      Bun.write(join(workspace, "LICENSE"), "test fixture"),
      Bun.write(join(src, "manifest.json"), JSON.stringify(manifest)),
      Bun.write(join(src, "config.json"), "{}"),
      Bun.write(join(src, "_locales", "en", "messages.json"), JSON.stringify(messages, null, 2)),
      Bun.write(join(src, ".env.local"), "FIXTURE=placeholder"),
      Bun.write(join(src, "pages", "options", ".local", "scratch.json"), "{}"),
      Bun.write(join(src, "pages", "options", "index.html"), "<!doctype html>"),
      ...["background", "redirect", "clipboard", "twitter-widgets"].map(name =>
        Bun.write(join(src, "pages", "background", `${name}.ts`), "console.debug('fixture')")
      ),
      ...["options", "popup", "messages"].map(name =>
        Bun.write(join(src, "pages", name, "main.ts"), "console.debug('fixture')")
      ),
    ])

    for (const firefox of [false, true]) {
      const job = Bun.spawn([process.execPath, build, ...(firefox ? ["--firefox"] : [])], {
        cwd: workspace,
        stdout: "ignore",
        stderr: "pipe",
      })
      const [status, error] = await Promise.all([job.exited, new Response(job.stderr).text()])
      expect({ status, error }).toEqual({ status: 0, error: "" })
      const output = join(workspace, "dist", firefox ? "libredirect-firefox" : "libredirect-mv3")
      const built = await Bun.file(join(output, "manifest.json")).json()
      expect(built.version).toBe(manifest.version)
      expect(built.permissions).toEqual(firefox ? ["storage"] : manifest.permissions)
      expect(await Bun.file(join(output, "pages", "options", "index.html")).exists()).toBe(true)
      expect(await Bun.file(join(output, "pages", "options", "build", "bundle.js")).exists()).toBe(true)
      expect(await Bun.file(join(output, "pages", "options", "main.ts")).exists()).toBe(false)
      expect(await Bun.file(join(output, "config.json")).exists()).toBe(false)
      expect(await Bun.file(join(output, "_locales", "en", "messages.json")).json()).toEqual({
        hello: { message: messages.hello.message, placeholders: { name: { content: "$1" } } },
      })
      expect(await Bun.file(join(output, ".env.local")).exists()).toBe(false)
      expect(await Bun.file(join(output, "pages", "options", ".local", "scratch.json")).exists()).toBe(false)
    }

    const pack = fileURLToPath(new URL("../scripts/pack-firefox.ts", import.meta.url))
    const job = Bun.spawn([process.execPath, pack], {
      cwd: workspace,
      env: { ...process.env, ZIPOPT: "-x *.json" },
      stdout: "ignore",
      stderr: "pipe",
    })
    const [status, error] = await Promise.all([job.exited, new Response(job.stderr).text()])
    expect({ status, error }).toEqual({ status: 0, error: "" })
    const archive = Buffer.from(
      await Bun.file(join(workspace, "dist", "libredirect-firefox-unsigned.xpi")).arrayBuffer()
    )
    expect(archive.includes("manifest.json")).toBe(true)
    expect(archive.includes("_locales/en/messages.json")).toBe(true)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test("rejects a CRX signing key inside source or build output before modifying either directory", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "libredirect-pack-test-"))
  try {
    const pack = fileURLToPath(new URL("../scripts/pack.ts", import.meta.url))
    const unpacked = join(workspace, "dist", "libredirect-mv3")
    await mkdir(unpacked, { recursive: true })
    await mkdir(join(workspace, "src"))
    await symlink(unpacked, join(workspace, "output-link"), "dir")
    const existing = Bun.file(join(unpacked, "existing.pem"))
    await Bun.write(existing, "test fixture")

    for (const key of ["src/key.pem", "dist/libredirect-mv3/existing.pem", "output-link/key.pem"]) {
      const job = Bun.spawn([process.execPath, pack], {
        cwd: workspace,
        env: { ...process.env, LIBREDIRECT_PACK_KEY: key },
        stdout: "ignore",
        stderr: "pipe",
      })
      const [status, error] = await Promise.all([job.exited, new Response(job.stderr).text()])
      expect(status).not.toBe(0)
      expect(error).toContain("Keep the CRX signing key outside the src and dist directories")
    }

    expect(await existing.text()).toBe("test fixture")
    expect(await Bun.file(join(workspace, "dist", "libredirect-mv3.crx")).exists()).toBe(false)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

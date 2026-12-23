import { chmod, cp, lstat, mkdir, mkdtemp, readdir, rename, rm, utimes } from "node:fs/promises"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { compile, compileModule } from "svelte/compiler"

async function compactLocales(output: string) {
  const directory = join(output, "_locales")
  const locales = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (fileError(error, "ENOENT")) return []
    throw error
  })
  await Promise.all(
    locales
      .filter(locale => locale.isDirectory())
      .map(async ({ name }) => {
        const file = join(directory, name, "messages.json")
        const messages: Record<string, { description?: string; placeholders?: Record<string, { example?: string }> }> =
          await Bun.file(file).json()
        // Keep translator notes in source. Browsers only need messages and placeholder values.
        for (const message of Object.values(messages)) {
          delete message.description
          for (const placeholder of Object.values(message.placeholders ?? {})) delete placeholder.example
        }
        await Bun.write(file, JSON.stringify(messages))
      })
  )
}

export async function buildExtension(output: string, firefox: boolean) {
  // Firefox exposes its promise-based extension APIs in the browser namespace.
  const define = firefox ? { chrome: "globalThis.browser", "globalThis.chrome": "globalThis.browser" } : undefined
  const sourceDirectory = resolve("src") + sep
  const configPath = join(sourceDirectory, "config.json")
  await mkdir(output, { recursive: true })
  await cp("src", output, {
    recursive: true,
    filter: async path => {
      const name = basename(path)
      // The bundler already includes the service configuration in the scripts.
      return (
        !name.startsWith(".") &&
        !/(?:^build|\.(?:ts|svelte|py|pem|key|p12|pfx))$/i.test(name) &&
        resolve(path) !== configPath &&
        !(await lstat(path)).isSymbolicLink()
      )
    },
  })
  await Promise.all([cp("LICENSE", join(output, "LICENSE")), compactLocales(output)])

  if (firefox) {
    const manifestPath = join(output, "manifest.json")
    const manifest: typeof import("../src/manifest.json") = await Bun.file(manifestPath).json()
    const { minimum_chrome_version, incognito, ...shared } = manifest
    await Bun.write(
      manifestPath,
      JSON.stringify(
        {
          ...shared,
          background: { scripts: [shared.background.service_worker], type: "module" },
          permissions: shared.permissions.filter(permission => permission !== "offscreen"),
          browser_specific_settings: {
            gecko: {
              id: "libredirectng@lainon1.github.io",
              strict_min_version: "143.0",
              data_collection_permissions: { required: ["browsingActivity", "locationInfo", "searchTerms"] },
            },
          },
        },
        null,
        2
      ) + "\n"
    )
  }

  const background = await Bun.build({
    entrypoints: ["background", "redirect", "clipboard", "twitter-widgets"].map(
      name => `src/pages/background/${name}.ts`
    ),
    outdir: join(output, "pages", "background"),
    naming: "[name].[ext]",
    target: "browser",
    format: "esm",
    minify: true,
    define,
  })
  if (!background.success) throw new AggregateError(background.logs, "Could not build the extension background scripts")

  for (const page of ["options", "popup", "messages"]) {
    const styles = new Map<string, string>()
    const result = await Bun.build({
      entrypoints: [`src/pages/${page}/main.ts`],
      outdir: join(output, "pages", page, "build"),
      naming: "bundle.[ext]",
      target: "browser",
      format: "iife",
      conditions: ["svelte", "browser", "production"],
      minify: true,
      define,
      plugins: [
        {
          name: "svelte",
          setup(build) {
            build.onLoad({ filter: /\.svelte$/ }, async ({ path }) => {
              const source = await Bun.file(path).text()
              const compiled = compile(source, {
                filename: path,
                generate: "client",
                runes: path.startsWith(sourceDirectory) ? true : undefined,
              })
              if (compiled.css?.code) styles.set(path, compiled.css.code)
              for (const warning of compiled.warnings) {
                console.warn(`${basename(path)}: ${warning.message.split("\n")[0]}`)
              }
              return { contents: compiled.js.code, loader: "js" }
            })
            build.onLoad({ filter: /\.svelte\.js$/ }, async ({ path }) => {
              const compiled = compileModule(await Bun.file(path).text(), { filename: path, generate: "client" })
              return { contents: compiled.js.code, loader: "js" }
            })
          },
        },
      ],
    })
    if (!result.success) throw new AggregateError(result.logs, `Could not build ${page}`)
    const css = join(output, "pages", page, "build", "bundle.css")
    const bundledCss = Bun.file(css)
    const importedStyles = (await bundledCss.exists()) ? await bundledCss.text() : ""
    const componentStyles = [...styles.keys()].sort().map(path => styles.get(path))
    await Bun.write(css, [importedStyles, ...componentStyles].join("\n"))
  }
}

export async function archiveExtension(directory: string, firefox: boolean) {
  const output = join(directory, "extension")
  await buildExtension(output, firefox)
  const archive = resolve(directory, "extension.zip")
  const entries = await readdir(output, { recursive: true, withFileTypes: true })
  const files = entries.filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name))
  // Stable member order, timestamps and modes across checkouts of the same source.
  const timestamp = new Date("2000-01-01T00:00:00Z")
  await Promise.all(files.map(path => Promise.all([chmod(path, 0o644), utimes(path, timestamp, timestamp)])))

  // Info-ZIP can apply options from the user's environment before these arguments.
  const env: NodeJS.ProcessEnv = { ...process.env, TZ: "UTC" }
  delete env.ZIP
  delete env.ZIPOPT
  const members = files.map(path => relative(output, path)).sort()
  const zip = Bun.spawn(["zip", "-q", "-X", archive, "--", ...members], { cwd: output, env, stderr: "inherit" })
  if (await zip.exited) throw new Error("Could not create the extension ZIP")
  return archive
}

function fileError(error: unknown, ...codes: string[]) {
  return error instanceof Error && "code" in error && typeof error.code === "string" && codes.includes(error.code)
}

async function buildUnpacked(output: string, firefox: boolean) {
  const dist = dirname(output)
  await mkdir(dist, { recursive: true })
  const staging = await mkdtemp(join(dist, ".libredirect-build-"))
  const next = join(staging, "extension")
  let previous: string | undefined
  let keepStaging = false
  try {
    await buildExtension(next, firefox)
    for (let attempt = 0; ; attempt++) {
      const backup = join(staging, `previous-${attempt}`)
      try {
        await rename(output, backup)
        previous = backup
      } catch (error) {
        if (!fileError(error, "ENOENT")) throw error
      }
      try {
        await rename(next, output)
        return
      } catch (error) {
        // A competing build may have published a complete directory in the gap.
        if (!fileError(error, "EEXIST", "ENOTEMPTY")) throw error
      }
    }
  } catch (error) {
    if (previous) {
      try {
        await rename(previous, output)
      } catch (restoreError) {
        if (!fileError(restoreError, "EEXIST", "ENOTEMPTY")) {
          keepStaging = true
          throw new AggregateError([error, restoreError], `Could not publish the build. Previous build: ${previous}`, {
            cause: restoreError,
          })
        }
      }
    }
    throw error
  } finally {
    if (!keepStaging) await rm(staging, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const firefox = process.argv.includes("--firefox")
  const output = firefox ? "dist/libredirect-firefox" : "dist/libredirect-mv3"
  await buildUnpacked(output, firefox)
  console.log(`Built ${output}`)
}

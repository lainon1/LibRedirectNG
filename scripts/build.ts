import { cp, mkdir, rm } from "node:fs/promises"
import { basename, join, resolve, sep } from "node:path"
import { compile, compileModule } from "svelte/compiler"

const output = "dist/libredirect-mv3"
const sourceDirectory = resolve("src") + sep
await rm(output, { recursive: true, force: true })
await mkdir(output, { recursive: true })
await cp("src", output, {
  recursive: true,
  filter: path => !/(_src|\/build|\.(?:ts|svelte|py))$/.test(path),
})
await cp("LICENSE", join(output, "LICENSE"))

const background = await Bun.build({
  entrypoints: ["background", "redirect", "clipboard"].map(name => `src/pages/background/${name}.ts`),
  outdir: join(output, "pages", "background"),
  naming: "[name].[ext]",
  target: "browser",
  format: "esm",
  minify: true,
})
if (!background.success) throw new AggregateError(background.logs, "Could not build the extension background scripts")

for (const page of ["options", "popup", "messages"]) {
  const styles = new Map<string, string>()
  const result = await Bun.build({
    entrypoints: [`src/pages/${page}_src/main.ts`],
    outdir: join(output, "pages", page, "build"),
    naming: "bundle.[ext]",
    target: "browser",
    format: "iife",
    conditions: ["svelte", "browser", "production"],
    minify: true,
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
  await Bun.write(css, [importedStyles, ...styles.values()].join("\n"))
}

console.log(`Built ${output}`)

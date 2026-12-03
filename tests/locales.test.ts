import { expect, test } from "bun:test"
import { readdir } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import english from "../src/_locales/en/messages.json"

type Message = {
  message: string
  placeholders?: Record<string, { content: string }>
}

function placeholders({ placeholders = {} }: Message) {
  return Object.fromEntries(Object.entries(placeholders).map(([name, { content }]) => [name.toLowerCase(), content]))
}

test("locale catalogs contain all messages with the same substitution values", async () => {
  const root = new URL("../src/_locales/", import.meta.url)
  const keys = Object.keys(english).sort()
  const directories = await readdir(fileURLToPath(root), { withFileTypes: true })
  for (const { name } of directories.filter(entry => entry.isDirectory())) {
    const catalog: Record<string, Message> = await Bun.file(new URL(`${name}/messages.json`, root)).json()
    expect(Object.keys(catalog).sort(), name).toEqual(keys)
    for (const [key, original] of Object.entries(english)) {
      const entry = catalog[key]
      const label = `${name}/${key}`
      expect(entry.message.trim(), label).not.toBe("")
      const declared = placeholders(entry)
      expect(declared, label).toEqual(placeholders(original))
      const referenced = new Set(
        Array.from(entry.message.replaceAll("$$", "").matchAll(/\$(\w+)\$/g), match => match[1].toLowerCase())
      )
      expect(referenced, label).toEqual(new Set(Object.keys(declared)))
    }
  }
})

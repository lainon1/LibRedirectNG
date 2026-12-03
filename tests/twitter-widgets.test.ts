import { expect, test } from "bun:test"
import { runInNewContext } from "node:vm"

class Element {
  readonly style = {}
  readonly sandbox = { add() {} }
  readonly dataset: Record<string, string> = {}
  readonly children: Element[] = []
  parentElement?: Element
  href = ""
  src = ""

  constructor(readonly name: string) {}

  matches(selector: string) {
    return selector === "blockquote.twitter-tweet" && this.name === "blockquote"
  }

  append(...children: Element[]) {
    this.children.push(...children)
    for (const child of children) child.parentElement = this
  }

  querySelectorAll(selector: string): Element[] {
    return this.children.flatMap(child => {
      const matches = selector === "a[href]" ? Boolean(child.href) : child.matches(selector)
      const descendants = child.querySelectorAll(selector)
      return matches ? [child, ...descendants] : descendants
    })
  }

  before() {}
  after() {}
}

test("renders the attributed post and accepts a newly inserted quote as the load root", async () => {
  function link(href: string) {
    return Object.assign(new Element("a"), { href })
  }
  const original = new Element("blockquote")
  const paragraph = new Element("p")
  paragraph.append(link("https://x.com/another/status/100"))
  original.append(paragraph, link("https://x.com/author/status/200"))
  const body = new Element("body")
  body.append(original)
  const frames: Element[] = []
  const document = {
    readyState: "complete",
    querySelectorAll: (selector: string) => body.querySelectorAll(selector),
    createElement(name: string) {
      const element = new Element(name)
      if (name === "iframe") frames.push(element)
      return element
    },
  }
  const window: { twttr?: { widgets: { load: (root?: Element) => void } } } = {}
  const source = await Bun.file(new URL("../src/pages/background/twitter-widgets.ts", import.meta.url)).text()
  const script = new Bun.Transpiler({ loader: "ts", target: "browser" }).transformSync(source)
  runInNewContext(script, { window, document, URL, HTMLElement: Element })
  expect(frames.map(frame => new URL(frame.src).searchParams.get("id"))).toEqual(["200"])

  const inserted = new Element("blockquote")
  inserted.append(link("https://mobile.x.com/author/status/300"))
  body.append(inserted)
  window.twttr?.widgets.load(inserted)
  window.twttr?.widgets.load(inserted)
  expect(frames.map(frame => new URL(frame.src).searchParams.get("id"))).toEqual(["200", "300"])
})

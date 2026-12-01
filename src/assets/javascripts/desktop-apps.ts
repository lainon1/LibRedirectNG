export const desktopVideoTargets = [
  String.raw`^https?://(?:www\.|m\.)?youtube\.com/watch\?(?:[^#]*&)?v=[^&#]+(?:[&#]|$)`,
  String.raw`^https?://(?:www\.|m\.)?youtube\.com/(?:shorts|live)/[\w-]+(?:[/?#]|$)`,
  String.raw`^https?://(?:www\.)?youtu\.be/[\w-]+(?:[/?#]|$)`,
]
const videoPatterns = desktopVideoTargets.map(pattern => new RegExp(pattern))
const browserScheme =
  /^(?:https?|ftp|file|data|javascript|vbscript|blob|resource|about|view-source|intent|chrome(?:-.*)?|(?:moz|safari|web)-extension)$/i

export function customDesktopProtocol(template: string) {
  if (template !== template.trim() || /[\s\\]/.test(template)) return
  const protocol = /^([a-z][a-z0-9+.-]{1,31}):\/\//i.exec(template)?.[1]
  if (!protocol || browserScheme.test(protocol) || template.split("{url}").length !== 2) return
  if (URL.canParse(template.replace("{url}", encodeURIComponent("https://www.youtube.com/watch?v=example"))))
    return protocol.toLowerCase() + ":"
}

export function desktopVideoSource(url: URL) {
  if (!videoPatterns.some(pattern => pattern.test(url.href))) return
  const source = new URL(url)
  source.searchParams.delete("si")
  if (source.pathname === "/watch" && !source.searchParams.get("v")) return
  return source.href
}

export function customDesktopDestination(url: URL, template?: string) {
  if (!template || !customDesktopProtocol(template)) return
  const source = desktopVideoSource(url)
  if (source) return URL.parse(template.replace("{url}", encodeURIComponent(source)))?.href
}

import type { NavigationMessage, NavigationResponse } from "../../assets/javascripts/types.ts"
import { localizePage } from "../i18n"

const status = document.querySelector<HTMLParagraphElement>("#status")
const retry = document.querySelector<HTMLButtonElement>("#retry")
if (!status || !retry) throw new Error("Missing redirect controls")

localizePage()
const open = document.createElement("a")
open.id = "open"
open.hidden = true
open.textContent = chrome.i18n.getMessage("openDestination")
retry.before(open)
retry.textContent = chrome.i18n.getMessage("tryAgain")
const message: NavigationMessage = { message: "resolveNavigation", routerId: crypto.randomUUID() }
const request = (): Promise<NavigationResponse | undefined> => chrome.runtime.sendMessage(message)
let pending = false

async function resolveRedirect(signal: AbortSignal) {
  const result = await request().catch(() => ({ retryable: true }) as const)
  if (signal.aborted) return
  return !result || result.retryable ? request() : result
}

async function followRedirect() {
  if (!status || !retry || pending) return
  pending = true
  retry.hidden = true
  open.hidden = true
  status.hidden = true
  status.textContent = chrome.i18n.getMessage("redirecting")
  const revealStatus = setTimeout(() => {
    status.hidden = false
  }, 200)
  const controller = new AbortController()
  const deadline = Promise.withResolvers<undefined>()
  const timeout = setTimeout(() => deadline.resolve(undefined), 10000)
  let blocked = false
  try {
    const result = await Promise.race([resolveRedirect(controller.signal), deadline.promise])
    if (result?.url) {
      const url = new URL(result.url)
      status.hidden = true
      if (result.requireClick || !["http:", "https:", location.protocol].includes(url.protocol)) {
        open.href = url.href
        open.hidden = false
      }
      if (!result.requireClick) location.replace(url.href)
      return
    }
    blocked = result?.blocked === true
  } catch (error) {
    console.debug("LibRedirectNG navigation failed", error)
  } finally {
    controller.abort()
    clearTimeout(revealStatus)
    clearTimeout(timeout)
    pending = false
  }
  status.textContent = chrome.i18n.getMessage(blocked ? "redirectBlocked" : "redirectFailed")
  status.hidden = false
  retry.hidden = blocked
}

retry.addEventListener("click", () => void followRedirect())
await followRedirect()

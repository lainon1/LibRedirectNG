import type { NavigationMessage, NavigationResponse } from "../../assets/javascripts/types.ts"
import { localizePage } from "../i18n"

const status = document.querySelector<HTMLParagraphElement>("#status")
const open = document.querySelector<HTMLAnchorElement>("#open")
if (!status || !open) throw new Error("Missing redirect controls")

localizePage()
status.textContent = chrome.i18n.getMessage("redirecting")
open.textContent = chrome.i18n.getMessage("openDestination")

const revealStatus = setTimeout(() => {
  status.hidden = false
}, 200)
let failure: string | undefined

try {
  const message: NavigationMessage = { message: "resolveNavigation" }
  const result: NavigationResponse | undefined = await chrome.runtime.sendMessage(message)
  if (result?.url) {
    status.hidden = true
    const url = new URL(result.url)
    if (!["http:", "https:", location.protocol].includes(url.protocol)) {
      open.href = url.href
      open.hidden = false
    }
    if (!result.requireClick) location.replace(url.href)
  } else {
    failure = chrome.i18n.getMessage(result?.blocked ? "redirectBlocked" : "redirectFailed")
  }
} catch {
  failure = chrome.i18n.getMessage("redirectFailed")
} finally {
  clearTimeout(revealStatus)
  if (failure) {
    status.textContent = failure
    status.hidden = false
  }
}

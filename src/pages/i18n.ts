import type { ServiceDefinition } from "../assets/javascripts/types"

export function localizePage(title = chrome.i18n.getMessage("extensionName")) {
  const direction = chrome.i18n.getMessage("@@bidi_dir")
  document.documentElement.lang = chrome.i18n.getUILanguage()
  document.documentElement.dir = direction
  document.body.dir = direction
  document.title = title
}

export function serviceName(service: ServiceDefinition): string {
  return service.nameMessage ? chrome.i18n.getMessage(service.nameMessage) : service.name
}

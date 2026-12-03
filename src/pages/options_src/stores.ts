import { settingsStore } from "../settings-store.ts"
import type { NavigationMessage, Settings } from "../../assets/javascripts/types.ts"

export const options = settingsStore()

async function sendValidatedChange(request: NavigationMessage) {
  const reply: { valid?: boolean; error?: string } | undefined = await chrome.runtime.sendMessage(request)
  if (!reply?.valid) throw new Error(reply?.error ?? "Could not check the browser's automatic rule limit.")
}

export function validateRuleBudget(settings: Settings) {
  return sendValidatedChange({ message: "validateRuleBudget", settings })
}

export function addException(field: "url" | "regex", value: string) {
  return sendValidatedChange({ message: "addException", field, value })
}

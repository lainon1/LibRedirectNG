import { settingsStore } from "../settings-store.ts"
import type { NavigationMessage, Settings } from "../../assets/javascripts/types.ts"

export const options = settingsStore()

export async function validateRuleBudget(settings: Settings) {
  const request: NavigationMessage = { message: "validateRuleBudget", settings }
  const reply: { valid?: boolean; error?: string } | undefined = await chrome.runtime.sendMessage(request)
  if (!reply?.valid) throw new Error(reply?.error ?? "Could not check the browser's automatic rule limit.")
}

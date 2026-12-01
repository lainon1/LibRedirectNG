import { isRecord } from "../../assets/javascripts/types.ts"

chrome.runtime.onMessage.addListener((request: unknown, sender, respond) => {
  if (!isRecord(request) || request.message !== "clipboard" || sender.id !== chrome.runtime.id || sender.tab) return
  const input = document.querySelector("textarea")
  if (!input || typeof request.text !== "string") return
  input.value = request.text
  input.select()
  const copied = document.execCommand("copy")
  input.value = ""
  respond({ copied })
})

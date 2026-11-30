chrome.runtime.onMessage.addListener((request, sender, respond) => {
  if (request.message !== "clipboard" || sender.id !== chrome.runtime.id || sender.tab) return
  const input = document.querySelector("textarea")
  if (!input || typeof request.text !== "string") return
  input.value = request.text
  input.select()
  const copied = document.execCommand("copy")
  input.value = ""
  respond({ copied })
})

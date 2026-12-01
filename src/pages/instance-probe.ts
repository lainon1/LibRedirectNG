import type { ProbeResult } from "../assets/javascripts/utils.ts"

export function probeInstance(instance: string, signal?: AbortSignal): Promise<ProbeResult> {
  const unavailable = { kind: "unreachable" } as const
  if (signal?.aborted) return Promise.resolve(unavailable)
  let port: chrome.runtime.Port
  try {
    port = chrome.runtime.connect({ name: "instance-probe" })
  } catch {
    return Promise.resolve(unavailable)
  }
  const timeout = AbortSignal.timeout(6500)
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout
  return new Promise(resolve => {
    function dispose(result: ProbeResult) {
      deadline.removeEventListener("abort", abort)
      port.onDisconnect.removeListener(disconnected)
      port.onMessage.removeListener(finish)
      resolve(result)
    }
    function finish(result: ProbeResult) {
      dispose(result)
      port.disconnect()
    }
    function abort() {
      finish(unavailable)
    }
    function disconnected() {
      // Chrome records failed port connections in lastError.
      void chrome.runtime.lastError
      dispose(unavailable)
    }
    deadline.addEventListener("abort", abort, { once: true })
    port.onDisconnect.addListener(disconnected)
    port.onMessage.addListener(finish)
    try {
      port.postMessage(instance)
    } catch {
      finish(unavailable)
    }
  })
}

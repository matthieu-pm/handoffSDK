import type { OnProgress } from "./reliable.js"

export function transferFeedback(): OnProgress {
  let last = 0
  return ({ direction, phase, bytes, total }) => {
    if (phase === "transferring") {
      if (Date.now() - last < 500 && bytes !== total) return
      last = Date.now()
      const amount = total ? `${bytes}/${total}` : String(bytes)
      console.error(direction === "send" ? "Sending" : "Receiving", amount, "bytes")
    } else if (phase === "retrying") console.error("Transfer interrupted. Reconnecting…")
    else if (phase === "resuming") console.error("Resuming at byte", bytes)
    else if (phase === "verifying") console.error("Verifying handoff…")
    else if (phase === "confirmed") console.error("Receiver confirmed validation and private file publication.")
  }
}

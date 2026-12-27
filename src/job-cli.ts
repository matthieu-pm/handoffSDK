import { logs, status, stop } from "./jobs.js"
import type { BackgroundSelection } from "./background.js"
import { printable } from "./review.js"

export function readiness(names: string[], checks: string[] = []): BackgroundSelection[] {
  const selected: BackgroundSelection[] = [...names]
  for (const check of checks) {
    const match = /^([a-zA-Z0-9_-]+):(\d+)(?::(\d+))?$/.exec(check)
    if (!match) throw new Error("Use --ready NAME:PORT[:TIMEOUT_MS]")
    const [, name, port, timeout] = match
    const index = selected.indexOf(name)
    if (index < 0) throw new Error("Use --ready once per selected background task")
    selected[index] = { name, tcpPort: Number(port), timeoutMs: timeout ? Number(timeout) : undefined }
  }
  return selected
}

export async function manageJob(cmd: string, destination: string, name: string, json?: boolean) {
  if (cmd === "logs") {
    const output = await logs(destination, name)
    const safe = process.stdout.isTTY ? output.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "") : output
    return process.stdout.write(safe)
  }
  if (cmd === "stop") return console.log("Stopped", (await stop(destination, name)).name)
  if (name) throw new Error("Use handoff status --in DIR")
  const jobs = await status(destination)
  if (json) return console.log(JSON.stringify(jobs, null, 2))
  if (!jobs.length) console.log("No background jobs.")
  for (const job of jobs) {
    const exit = job.exitCode ?? job.signal
    const detail = exit === null ? "" : ` (exit ${exit})`
    console.log(`${job.name}  ${job.state}${detail}  PID ${job.pid ?? "-"}  Log: ${printable(job.log)}`)
  }
}

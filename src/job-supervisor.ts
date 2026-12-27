import { spawn, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  closeSync, openSync, readdirSync, realpathSync, unlinkSync, watch, writeFileSync, type FSWatcher,
} from "node:fs"
import { connect } from "node:net"
import { join } from "node:path"
import { saveJob, type JobRecord } from "./jobs.js"
import type { StartedTask } from "./background.js"

export type Launch = {
  dir: string
  name: string
  cwd: string
  command: string
  args: string[]
  brief?: string
  ready?: { tcpPort: number; timeoutMs: number }
}
export type Result = { started: StartedTask } | { error: string }

function reply(result: Result) {
  if (process.connected) process.send!(result, () => {
    if (process.connected) process.disconnect()
  })
}

function listening(port: number) {
  return new Promise<boolean>((resolve) => {
    const socket = connect(port, "127.0.0.1")
    function finish(ready: boolean) {
      socket.destroy()
      resolve(ready)
    }
    socket.setTimeout(250, () => finish(false))
    socket.once("connect", () => finish(true))
    socket.once("error", () => finish(false))
  })
}

function launch({ dir, name, cwd, command, args, brief }: Launch, log: string) {
  const output = openSync(log, "wx", 0o600)
  let input
  try {
    if (brief !== undefined) {
      const file = join(dir, randomUUID() + ".brief")
      writeFileSync(file, brief + "\n", { flag: "wx", mode: 0o600 })
      try {
        input = openSync(file, "r")
      } finally {
        unlinkSync(file)
      }
    }
    if (realpathSync(cwd) !== cwd) throw new Error("Unsafe working directory for " + name)
    return spawn(command, args, {
      cwd, windowsHide: true, stdio: [input ?? "ignore", output, output],
    })
  } finally {
    if (input !== undefined) closeSync(input)
    closeSync(output)
  }
}

async function supervise(config: Launch) {
  const { dir, name, ready } = config
  const lock = join(dir, "active")
  const job: JobRecord = {
    name, id: randomUUID(), pid: null, state: "starting",
    startedAt: new Date().toISOString(), exitCode: null, signal: null,
  }
  const log = join(dir, job.id + ".log")
  try {
    writeFileSync(lock, job.id, { flag: "wx", mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error(name + " is already active or has a stale lock. Check handoff status")
    throw error
  }

  let child: ChildProcess
  let monitor: NodeJS.Timeout
  let watcher: FSWatcher | undefined
  let force: NodeJS.Timeout
  let probe: NodeJS.Timeout
  let timeout: NodeJS.Timeout
  let stopping = false
  let failure: string | undefined
  let finished = false
  let announced = false

  function finish(code: number | null, signal: string | null) {
    if (finished) return
    finished = true
    watcher?.close()
    clearInterval(monitor)
    clearTimeout(force)
    clearTimeout(probe)
    clearTimeout(timeout)
    job.exitCode = code
    job.signal = signal
    if (!stopping && !failure) {
      if (code !== 0) failure = `exited with ${signal ?? code}`
      else if (ready && !announced) failure = "exited before TCP readiness"
    }
    job.state = failure ? "failed" : stopping ? "stopped" : "exited"
    try {
      saveJob(dir, job)
      unlinkSync(lock)
    } catch {
      failure = "Could not save final job state or release the lock"
    }
    if (!announced) {
      if (failure || stopping) reply({ error: `${failure ?? "stopped during startup"}. Log: ${log}` })
      else reply({ started: { name, pid: job.pid!, log } })
    }
  }

  function running() {
    return !finished && child.exitCode === null && child.signalCode === null
  }

  function terminate() {
    if (!running() || stopping) return
    stopping = true
    child.kill("SIGTERM")
    force = setTimeout(() => {
      if (running()) child.kill("SIGKILL")
    }, 1500)
  }

  function requests() {
    if (!running()) return
    const prefix = `${job.id}-${job.pid}-`
    for (const file of readdirSync(dir)) {
      if (file.startsWith(prefix + "ping-")) {
        try {
          unlinkSync(join(dir, file))
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        }
      } else if (file.startsWith(prefix + "stop-")) terminate()
    }
  }

  function publish() {
    try {
      saveJob(dir, job)
      return true
    } catch {
      failure = "Could not save job state"
      terminate()
      return false
    }
  }

  async function checkReady() {
    if (ready && !await listening(ready.tcpPort)) {
      if (running() && !stopping) probe = setTimeout(checkReady, 80)
      return
    }
    if (!running() || stopping) return
    clearTimeout(timeout)
    job.state = "running"
    if (!publish()) return
    announced = true
    reply({ started: { name, pid: job.pid!, log } })
  }

  try {
    if (ready && await listening(ready.tcpPort))
      throw new Error(`TCP port ${ready.tcpPort} is already listening`)
    child = launch(config, log)
  } catch (error) {
    unlinkSync(lock)
    throw error
  }
  child.on("error", (error) => {
    if (job.pid !== null) return
    failure = error.message
    finish(null, null)
  })
  child.once("exit", finish)
  child.once("spawn", () => {
    job.pid = child.pid!
    if (!publish()) return
    // Some filesystems drop watch events. Keep a slower fallback for those requests.
    try {
      watcher = watch(dir, (_, file) => {
        if (file?.startsWith(job.id + "-")) requests()
      })
      watcher.on("error", () => watcher?.close())
    } catch {}
    monitor = setInterval(requests, 1000)
    probe = setTimeout(checkReady, ready ? Math.min(250, ready.timeoutMs / 2) : 250)
    if (ready) timeout = setTimeout(() => {
      if (stopping) return
      failure = `TCP readiness timed out on port ${ready.tcpPort}`
      terminate()
    }, ready.timeoutMs)
  })
}

process.once("message", (config: Launch) => {
  supervise(config).catch((error) => reply({ error: error.message }))
})

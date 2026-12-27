import { createHash, randomUUID } from "node:crypto"
import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync,
  readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, relative, sep } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { privateAcl, windows } from "./platform.js"

export type JobStatus = {
  name: string
  pid: number | null
  log: string
  state: "starting" | "running" | "stopped" | "exited" | "failed" | "stale"
  startedAt: string
  exitCode: number | null
  signal: string | null
}

export type JobRecord = Omit<JobStatus, "log" | "state"> & {
  id: string
  state: Exclude<JobStatus["state"], "stale">
}

function contains(parent: string, child: string) {
  const path = relative(parent, child)
  return !isAbsolute(path) && path.split(sep)[0] !== ".."
}

function check(path: string, type: "directory" | "file") {
  const info = lstatSync(path)
  if (
    (type === "directory" ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) ||
    (!windows && (info.uid !== process.getuid!() || info.mode & 0o077))
  ) throw new Error("Unsafe or non-private job " + type)
  return info
}

function directory(path: string) {
  try {
    mkdirSync(path, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  }
  check(path, "directory")
  return path
}

export function jobStore(destination: string) {
  const root = realpathSync.native(destination)
  const home = homedir()
  if (!isAbsolute(home)) throw new Error("Expected an absolute home directory")
  const base = join(realpathSync.native(home), ".handoff-jobs")
  if (contains(root, base) || contains(base, root))
    throw new Error("Private job state must be outside the checkout")
  const info = statSync(root, { bigint: true })
  if (!info.isDirectory()) throw new Error("Expected a checkout directory")
  const key = createHash("sha256").update(JSON.stringify([
    windows ? root.toLowerCase() : root, String(info.dev), String(info.ino),
  ])).digest("hex")
  directory(base)
  privateAcl(base, "protect")
  return directory(join(base, key))
}

function jobKey(name: string) {
  if (typeof name !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(name))
    throw new Error("Invalid background task name")
  return "job-" + name.toLowerCase()
}

export function jobDirectory(store: string, name: string) {
  return directory(join(store, jobKey(name)))
}

export function saveJob(dir: string, job: JobRecord) {
  const temp = join(dir, randomUUID() + ".tmp")
  writeFileSync(temp, JSON.stringify(job), { flag: "wx", mode: 0o600 })
  renameSync(temp, join(dir, "state.json"))
}

function readJob(dir: string, name: string): JobRecord {
  if (!existsSync(dir)) throw new Error("Unknown background task: " + name)
  check(dir, "directory")
  const file = join(dir, "state.json")
  if (!existsSync(file)) throw new Error("Missing job state for " + name)
  if (check(file, "file").size > 4096) throw new Error("Invalid job state")
  const job = JSON.parse(readFileSync(file, "utf8"))
  if (
    !job || jobKey(job.name) !== jobKey(name) ||
    typeof job.id !== "string" || !/^[a-f0-9-]{36}$/.test(job.id) ||
    !["starting", "running", "stopped", "exited", "failed"].includes(job.state) ||
    (job.pid !== null && (!Number.isSafeInteger(job.pid) || job.pid <= 0)) ||
    typeof job.startedAt !== "string" || !Number.isFinite(Date.parse(job.startedAt)) ||
    (job.exitCode !== null && !Number.isInteger(job.exitCode)) ||
    (job.signal !== null && (typeof job.signal !== "string" || !/^SIG[A-Z0-9]+$/.test(job.signal)))
  ) throw new Error("Invalid job state for " + name)
  return job
}

function describe(dir: string, job: JobRecord, stale = false): JobStatus {
  const { name, pid, startedAt, state, exitCode, signal } = job
  return {
    name, pid, startedAt, state: stale ? "stale" : state,
    exitCode, signal, log: join(dir, job.id + ".log"),
  }
}

function active(job: JobRecord) {
  return job.state === "running" || job.state === "starting"
}

// Requests are scoped to one launch. Only its supervisor can acknowledge by removing the file.
async function request(dir: string, job: JobRecord, action: "ping" | "stop") {
  const file = join(dir, `${job.id}-${job.pid}-${action}-${randomUUID()}`)
  writeFileSync(file, "", { flag: "wx", mode: 0o600 })
  try {
    const end = Date.now() + (action === "ping" ? 1500 : 5000)
    while (Date.now() < end) {
      await delay(25)
      if (!existsSync(file)) return true
      const current = readJob(dir, job.name)
      if (current.id !== job.id || !active(current)) break
    }
    return false
  } finally {
    try {
      unlinkSync(file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }
}

export async function status(destination: string): Promise<JobStatus[]> {
  const store = jobStore(destination)
  const names = readdirSync(store).filter((entry) => {
    if (!entry.startsWith("job-")) return false
    const dir = join(store, entry)
    check(dir, "directory")
    return existsSync(join(dir, "state.json"))
  }).sort()
  return Promise.all(names.map(async (entry) => {
    const name = entry.slice(4)
    const dir = join(store, jobKey(name))
    const job = readJob(dir, name)
    if (!active(job) || await request(dir, job, "ping")) return describe(dir, job)
    const latest = readJob(dir, name)
    return describe(dir, latest, latest.id === job.id && active(latest))
  }))
}

export async function stop(destination: string, name: string): Promise<JobStatus> {
  const dir = join(jobStore(destination), jobKey(name))
  const job = readJob(dir, name)
  if (!active(job)) throw new Error(name + " is not running")
  if (!await request(dir, job, "ping"))
    throw new Error("Stale job or unavailable supervisor for " + name + ". Refusing to stop.")
  await request(dir, job, "stop")
  const latest = readJob(dir, name)
  if (latest.id !== job.id || latest.state !== "stopped")
    throw new Error("Could not confirm stop for " + name + ". Check handoff status.")
  return describe(dir, latest)
}

/** The most recent MiB of the latest run's combined stdout and stderr. */
export async function logs(destination: string, name: string): Promise<string> {
  const dir = join(jobStore(destination), jobKey(name))
  const { log } = describe(dir, readJob(dir, name))
  const size = check(log, "file").size
  const buffer = Buffer.alloc(Math.min(size, 1024 * 1024))
  const fd = openSync(log, "r")
  try {
    const bytes = readSync(fd, buffer, 0, buffer.length, size - buffer.length)
    return buffer.toString("utf8", 0, bytes)
  } finally {
    closeSync(fd)
  }
}

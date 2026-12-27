import { fork } from "node:child_process"
import { realpath, stat } from "node:fs/promises"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { jobDirectory, jobStore } from "./jobs.js"
import type { Launch, Result } from "./job-supervisor.js"
import { inspect, type Manifest } from "./core.js"
import { agentArgs, launchEnv } from "./launch.js"
import { executable, windows, windowsAgent } from "./platform.js"
import { git } from "./secrets.js"
import type { BackgroundTask } from "./tasks.js"

export type StartedTask = { name: string; pid: number; log: string }
export type BackgroundSelection = string | { name: string; tcpPort: number; timeoutMs?: number }
export type SelectBackground = (
  tasks: BackgroundTask[],
) => BackgroundSelection[] | Promise<BackgroundSelection[]>

type SelectedTask = BackgroundTask & { ready?: Launch["ready"] }

export class BackgroundLaunchError extends Error {
  constructor(
    message: string,
    readonly started: StartedTask[],
    cause: unknown,
  ) {
    const detail = (cause instanceof Error ? cause.message : String(cause)).replace(/\.$/, "")
    const running = started.length ? " Already launched: " + JSON.stringify(started) : ""
    super(`${message}: ${detail}.${running}`, { cause })
  }
}

export async function selectTasks(task: Manifest, select?: SelectBackground): Promise<SelectedTask[]> {
  const available = task.background ?? []
  if (!select) return []
  const selected = await select(structuredClone(available))
  if (!Array.isArray(selected)) throw new Error("Choose distinct background task names")
  const names = new Set<string>()
  return selected.map((choice) => {
    const name = typeof choice === "string" ? choice : choice?.name
    const job = available.find((item) => item.name === name)
    if (!job) throw new Error("Unknown background task. Check handoff inspect.")
    if (names.has(name)) throw new Error("Choose distinct background task names")
    names.add(name)
    if (typeof choice === "string") return job
    const { tcpPort, timeoutMs = 10000 } = choice
    if (
      Object.keys(choice).some((key) => !["name", "tcpPort", "timeoutMs"].includes(key)) ||
      !Number.isInteger(tcpPort) || tcpPort < 1 || tcpPort > 65535 ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000
    ) throw new Error("Expected TCP port 1–65535 and readiness timeout 1–300000 ms")
    return { ...job, ready: { tcpPort, timeoutMs } }
  })
}

async function directory(root: string, task: BackgroundTask) {
  const cwd = resolve(root, task.cwd ?? ".")
  const actual = await realpath(cwd).catch(() => undefined)
  const path = relative(root, cwd)
  if (
    actual !== cwd ||
    isAbsolute(path) ||
    path.split(sep)[0] === ".." ||
    !(await stat(cwd)).isDirectory()
  )
    throw new Error(`Missing or unsafe working directory for ${task.name}`)
  return cwd
}

async function start(task: SelectedTask, cwd: string, store: string): Promise<StartedTask> {
  const [program, ...args] = task.command ?? [
    ...(windows ? windowsAgent(task.agent) : [task.agent]),
    ...agentArgs(task.agent),
  ]
  const command =
    windows && !/[\\/:]/.test(program) ? executable(program.replace(/\.exe$/i, "")) : program
  const config: Launch = {
    dir: jobDirectory(store, task.name),
    name: task.name,
    cwd, command, args, brief: task.brief, ready: task.ready,
  }
  const supervisor = fork(new URL("./job-supervisor.js", import.meta.url), {
    cwd: store,
    detached: true,
    windowsHide: true,
    execArgv: [],
    env: launchEnv(),
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  })
  return new Promise((resolve, reject) => {
    supervisor.once("error", reject)
    supervisor.once("exit", () => reject(new Error("Job supervisor exited during startup")))
    supervisor.once("message", (result: Result) => {
      supervisor.unref()
      if ("error" in result) reject(new Error(result.error))
      else resolve(result.started)
    })
    supervisor.send(config)
  })
}

export async function startTasks(
  destination: string,
  jobs: SelectedTask[],
  onStart?: (job: StartedTask) => void,
) {
  const started: StartedTask[] = []
  if (!jobs.length) return started
  const root = await realpath(destination)
  for (const job of jobs) await directory(root, job)
  const store = jobStore(root)
  for (const job of jobs) {
    let result
    try {
      result = await start(job, await directory(root, job), store)
    } catch (error) {
      throw new BackgroundLaunchError(`Failed to start ${job.name}`, started, error)
    }
    started.push(result)
    try {
      await onStart?.({ ...result })
    } catch (error) {
      throw new BackgroundLaunchError(`onStart failed for ${job.name}`, started, error)
    }
  }
  return started
}

export async function restart(
  file: string,
  options: {
    destination: string
    selectBackground: SelectBackground
    onStart?: (job: StartedTask) => void
  },
) {
  const task = await inspect(file)
  const destination = await realpath(options.destination)
  const jobs = await selectTasks(task, options.selectBackground)
  if (jobs.length) {
    const head = await git({ dir: destination, args: ["rev-parse", "--show-toplevel", "HEAD"] })
    const root = windows ? destination.replaceAll("\\", "/") : destination
    if (head.toString().trimEnd() !== root + "\n" + task.repo.head)
      throw new Error("Choose the restored checkout root at the handoff commit")
  }
  return startTasks(destination, jobs, options.onStart)
}

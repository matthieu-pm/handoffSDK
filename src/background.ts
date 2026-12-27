import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, open, realpath, stat, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { inspect, type Manifest } from "./core.js"
import { agentArgs, launchEnv } from "./launch.js"
import { executable, privateAcl, windows, windowsAgent } from "./platform.js"
import { git } from "./secrets.js"
import type { BackgroundTask } from "./tasks.js"

export type StartedTask = { name: string; pid: number; log: string }
export type SelectBackground = (tasks: BackgroundTask[]) => string[] | Promise<string[]>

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

export async function selectTasks(task: Manifest, select?: SelectBackground) {
  const available = task.background ?? []
  if (!select) return []
  const names = await select(structuredClone(available))
  if (!Array.isArray(names) || new Set(names).size !== names.length)
    throw new Error("Choose distinct background task names")
  return names.map((name) => {
    const job = available.find((item) => item.name === name)
    if (!job) throw new Error("Unknown background task. Check handoff inspect.")
    return job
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

async function start(task: BackgroundTask, cwd: string, logs: string): Promise<StartedTask> {
  const log = join(logs, task.name + ".log")
  const output = await open(log, "wx", 0o600)
  let input
  try {
    const [program, ...args] = task.command ?? [
      ...(windows ? windowsAgent(task.agent) : [task.agent]),
      ...agentArgs(task.agent),
    ]
    const command =
      windows && !/[\\/:]/.test(program) ? executable(program.replace(/\.exe$/i, "")) : program
    if (task.agent) {
      const path = join(logs, task.name + ".brief")
      await writeFile(path, task.brief + "\n", { flag: "wx", mode: 0o600 })
      try {
        input = await open(path, "r")
      } finally {
        await unlink(path)
      }
    }
    const child = spawn(command, args, {
      windowsHide: true,
      cwd,
      env: launchEnv(),
      detached: true,
      stdio: [input?.fd ?? "ignore", output.fd, output.fd],
    })
    await once(child, "spawn")
    child.unref()
    return { name: task.name, pid: child.pid!, log }
  } finally {
    await input?.close()
    await output.close()
  }
}

export async function startTasks(
  destination: string,
  jobs: BackgroundTask[],
  onStart?: (job: StartedTask) => void,
) {
  const started: StartedTask[] = []
  if (!jobs.length) return started
  const root = await realpath(destination)
  for (const job of jobs) await directory(root, job)
  const logs = await mkdtemp(join(tmpdir(), "handoff-jobs-"))
  privateAcl(logs, "protect")
  for (const job of jobs) {
    let result
    try {
      result = await start(job, await directory(root, job), logs)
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

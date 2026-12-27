import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { access, launch, permission, type Agent, type Allow } from "./launch.js"
import type { Grant } from "./broker.js"
import { core, inspect, restoreSnapshot, type Manifest } from "./core.js"
import type { RestoreOptions } from "./seed.js"
import { describe } from "./review.js"
import { privateAcl } from "./platform.js"
import {
  BackgroundLaunchError,
  selectTasks,
  startTasks,
  type SelectBackground,
  type StartedTask,
} from "./background.js"
import { archiveBytes } from "./archive.js"
import { setup, type SetupOptions } from "./setup.js"

type ResumeOptions = RestoreOptions & {
  agent: Agent
  grant?: Grant
  allow?: Allow
  setup?: boolean | SetupOptions
  selectBackground?: SelectBackground
  onStart?: (job: StartedTask) => void
  approve: (review: string, task: Manifest) => Promise<boolean> | boolean
}

export async function resume(file: string, options: ResumeOptions) {
  const { destination, seed, clone, approveClone, agent, grant, allow, approve } = options
  const { summary } = permission(agent, allow)
  if (grant !== undefined && !grant) throw new Error("Invalid grant")
  const dir = await mkdtemp(join(tmpdir(), "handoff-resume-"))
  try {
    privateAcl(dir, "protect")
    const archive = join(dir, "snapshot.handoff")
    await writeFile(archive, await archiveBytes(file), { flag: "wx", mode: 0o600 })
    const task = await inspect(archive)
    const service = agent === "codex" ? "openai" : "anthropic"
    if (grant) {
      access(grant, service)
      await core(["prompt", archive, grant.archive])
    }
    const login = grant
      ? `${service} grant until ${new Date(grant.expires).toISOString()}`
      : "local login, no grant"
    const review = await describe(archive, task)
    if (
      !(await approve(
        `${review}\n\nLaunch      ${agent} (${login}). API charges may apply.\nAllow       ${summary}`,
        structuredClone(task),
      ))
    )
      throw new Error("Resume cancelled before restore.")
    const selected = await selectTasks(task, options.selectBackground)
    const restored = await restoreSnapshot(archive, { destination, seed, clone, approveClone }, file, task.repo.base)
    let started: StartedTask[] = []
    try {
      const report = options.setup
        ? await setup(destination, options.setup === true ? {} : options.setup)
        : undefined
      started = await startTasks(destination, selected, options.onStart)
      await launch(archive, destination, agent, grant, allow, started)
      return { ...restored, started, ...(report && { setup: report }) }
    } catch (error) {
      const recovery =
        "Restored checkout kept. Use handoff launch for the foreground agent or handoff restart for jobs that did not start"
      const failure =
        error instanceof BackgroundLaunchError
          ? error
          : new BackgroundLaunchError("Resume failed", started, error)
      failure.message += " " + recovery + "."
      throw failure
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

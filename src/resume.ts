import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { access, launch } from "./launch.js"
import type { Grant } from "./broker.js"
import { core, inspect, restore, type Manifest } from "./core.js"
import { describe } from "./review.js"
import {
  BackgroundLaunchError,
  selectTasks,
  startTasks,
  type SelectBackground,
  type StartedTask,
} from "./background.js"
import { archiveBytes } from "./transfer.js"

type ResumeOptions = {
  seed: string
  destination: string
  agent: "codex" | "claude"
  grant?: Grant
  selectBackground?: SelectBackground
  onStart?: (job: StartedTask) => void
  approve: (review: string, task: Manifest) => Promise<boolean> | boolean
}

export async function resume(file: string, options: ResumeOptions) {
  const { seed, destination, agent, grant, approve } = options
  if (agent !== "codex" && agent !== "claude") throw new Error("Choose codex or claude")
  if (grant !== undefined && !grant) throw new Error("Invalid grant")
  const dir = await mkdtemp(join(tmpdir(), "handoff-resume-"))
  try {
    const archive = join(dir, "snapshot.handoff")
    await writeFile(archive, await archiveBytes(file), { flag: "wx", mode: 0o600 })
    const task = await inspect(archive)
    const service = agent === "codex" ? "openai" : "anthropic"
    if (grant) {
      access(grant, service)
      await core(["prompt", archive, grant.archive])
    }
    const permission = grant
      ? `${service} grant until ${new Date(grant.expires).toISOString()}`
      : "local login, no grant"
    const review = await describe(archive, task)
    if (
      !(await approve(
        `${review}\n\nLaunch      ${agent} (${permission}). API charges may apply.`,
        structuredClone(task),
      ))
    )
      throw new Error("Resume cancelled before restore.")
    const selected = await selectTasks(task, options.selectBackground)
    const restored = await restore(archive, seed, destination)
    let started: StartedTask[] = []
    try {
      started = await startTasks(destination, selected, options.onStart)
      await launch(archive, destination, agent, grant, started)
      return { ...restored, started }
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

import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { access, launch, permission, type Agent, type Allow } from "./launch.js"
import type { Grant } from "./broker.js"
import { core, inspect, restore, type Manifest } from "./core.js"
import { describe } from "./review.js"
import { privateAcl } from "./platform.js"
import { archiveBytes } from "./transfer.js"

type ResumeOptions = {
  seed: string
  destination: string
  agent: Agent
  grant?: Grant
  allow?: Allow
  approve: (review: string, task: Manifest) => Promise<boolean> | boolean
}

export async function resume(file: string, options: ResumeOptions) {
  const { seed, destination, agent, grant, allow, approve } = options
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
        task,
      ))
    )
      throw new Error("Resume cancelled before restore.")
    const restored = await restore(archive, seed, destination)
    await launch(archive, destination, agent, grant, allow)
    return restored
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

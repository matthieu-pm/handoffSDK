import { link, mkdtemp, rm } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { redactContext, scanReview, scanSnapshot } from "./secrets.js"
import { runEngine } from "./pool.js"
import { withSeed, type RestoreOptions } from "./seed.js"
import { privateAcl, windows, windowsInclude } from "./platform.js"
import { checkTaskDirectories, decodeTasks, encodeTasks, type BackgroundTask } from "./tasks.js"

export type Context = {
  goal: string
  messages: { role: "user" | "assistant"; text: string }[]
  next: string
  services: string[]
}
export type Manifest = {
  version: 1 | 2 | 3
  background?: BackgroundTask[]
  repo: { base: string; head: string; index: string; work: string }
  context: Context
}

export function core(args: string[], input?: unknown): Promise<string> {
  return runEngine(args, input === undefined ? "" : JSON.stringify(input))
}

/** Returns the verified manifest and review as the canonical JSON stored in the archive. */
export async function verified(file: string) {
  const [manifest, review] = (await core(["verify", file])).split("\n")
  return { manifest, review }
}

function manifest(text: string): Manifest {
  const result = JSON.parse(text)
  if (result.version === 3) result.background = decodeTasks(result.background)
  return result
}

export async function capture(options: {
  background?: BackgroundTask[]
  workspace: string
  file: string
  context: Context
  base?: string
  include?: string[]
}): Promise<Manifest> {
  const { workspace, file, base, include = [], context } = options
  if (base === "")
    throw new Error("Invalid --base. Specify a commit or omit --base for automatic selection.")
  const paths = windows ? include.map(windowsInclude) : include
  const clean = redactContext(context)
  const background = encodeTasks(options.background === undefined ? [] : options.background)
  // Git runs inside the workspace, so scratch paths must not depend on the current directory.
  const temp = await mkdtemp(join(resolve(dirname(file)), ".handoff-"))
  try {
    privateAcl(temp, "protect")
    const draft = join(temp, "draft.handoff")
    const scratch = windows ? temp.replaceAll("\\", "/") : temp
    const [stored, review, objectIds] = (
      await core(["capture-background", workspace, draft, scratch, base ?? "", ...paths], {
        context: clean,
        background,
      })
    ).split("\n")
    const result = manifest(stored)
    // Parsing throws if the engine omits the list, so the credential scan can never be skipped.
    const ids: string[] = JSON.parse(objectIds).split("\n").filter(Boolean)
    const objects = scratch + "/objects"
    const checks = [
      checkTaskDirectories(workspace, result.repo.work, result.background ?? [], objects),
      scanSnapshot(workspace, ids, objects),
    ]
    // Both read the scratch store, so let both finish before cleanup removes it.
    await Promise.allSettled(checks)
    await Promise.all(checks)
    scanReview(JSON.parse(review))
    await link(draft, file).catch((error) => {
      if (error.code === "EEXIST")
        throw new Error("Output already exists. Choose a new archive filename.")
      throw error
    })
    return result
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

export async function transcript(
  format: "carbon" | "codex" | "claude",
  path: string,
): Promise<Context["messages"]> {
  return JSON.parse(await core(["transcript", format, path]))
}

export async function inspect(file: string): Promise<Manifest> {
  return manifest(await core(["inspect", file]))
}

export function prompt(file: string) {
  return core(["prompt", file])
}

export function restore(file: string, options: RestoreOptions | string): Promise<Manifest>
export function restore(file: string, seed: string | undefined, destination: string): Promise<Manifest>
export async function restore(file: string, seed: RestoreOptions | string | undefined, destination?: string) {
  if (typeof seed === "object") return restoreSnapshot(file, seed)
  if (destination !== undefined) return restoreSnapshot(file, { seed, destination })
  if (!seed) throw new Error("Provide a destination directory.")
  return restoreSnapshot(file, { destination: seed })
}

export async function restoreSnapshot(archive: string, options: RestoreOptions, file = archive, base?: string) {
  const { destination, seed, clone, approveClone } = options
  if (!destination) throw new Error("Provide a destination directory.")
  const apply = async (path: string) => manifest(await core(["restore", archive, path, destination]))
  if (seed !== undefined) return apply(seed)
  return withSeed(file, base ?? (await inspect(archive)).repo.base, { destination, clone, approveClone }, apply)
}

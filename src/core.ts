import { link, mkdtemp, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { redactContext, scanReview, scanSnapshot } from "./secrets.js"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { checkTaskDirectories, decodeTasks, encodeTasks, type BackgroundTask } from "./tasks.js"

const binary = fileURLToPath(new URL("../bin/handoff-core", import.meta.url))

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

export async function core(args: string[], input?: unknown): Promise<string> {
  const data = input === undefined ? "" : JSON.stringify(input)
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      env: { PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin" },
    })
    let out = "",
      error = ""
    child.stdout.setEncoding("utf8").on("data", (chunk) => (out += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk) => (error += chunk))
    child.once("error", reject)
    child.once("close", (code) =>
      code === 0 ? resolve(out) : reject(new Error(error.trim() || "Handoff failed")),
    )
    child.stdin.on("error", (e) => {
      if ((e as NodeJS.ErrnoException).code !== "EPIPE") reject(e)
    })
    child.stdin.end(data)
  })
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
  const clean = redactContext(context)
  const background = encodeTasks(options.background === undefined ? [] : options.background)
  const temp = await mkdtemp(join(dirname(file), ".handoff-"))
  try {
    const draft = join(temp, "draft.handoff")
    const result = manifest(
      await core(["capture-background", workspace, draft, base ?? "", ...include], {
        context: clean,
        background,
      }),
    )
    await checkTaskDirectories(workspace, result.repo.work, result.background ?? [])
    await scanSnapshot(workspace, result.repo)
    scanReview(JSON.parse(await core(["review", draft])))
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

export async function restore(file: string, seed: string, destination: string): Promise<Manifest> {
  return manifest(await core(["restore", file, seed, destination]))
}

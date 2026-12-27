import { link, mkdtemp, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { redactContext, scanReview, scanSnapshot } from "./secrets.js"
import { Worker } from "node:worker_threads"
import { privateAcl, systemEnv, windows, windowsInclude } from "./platform.js"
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

export async function core(args: string[], input?: unknown): Promise<string> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./engine.js", import.meta.url), {
      workerData: { args, input: input === undefined ? "" : JSON.stringify(input) },
      env: {
        ...systemEnv(),
        PATH: process.env.PATH,
        ...Object.fromEntries(
          ["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"]
            .filter((name) => process.env[name] !== undefined)
            .map((name) => [name, process.env[name]]),
        ),
      },
      execArgv: [],
    })
    worker.once("message", resolve)
    worker.once("error", reject)
    worker.once("exit", (code) => reject(new Error(`Handoff engine exited early (${code})`)))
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
  const paths = windows ? include.map(windowsInclude) : include
  const clean = redactContext(context)
  const background = encodeTasks(options.background === undefined ? [] : options.background)
  const temp = await mkdtemp(join(dirname(file), ".handoff-"))
  try {
    privateAcl(temp, "protect")
    const draft = join(temp, "draft.handoff")
    const result = manifest(
      await core(["capture-background", workspace, draft, base ?? "", ...paths], {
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

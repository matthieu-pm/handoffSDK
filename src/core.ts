import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

const binary = fileURLToPath(new URL("../bin/handoff-core", import.meta.url))

export type Context = {
  goal: string
  messages: { role: "user" | "assistant"; text: string }[]
  next: string
  services: string[]
}
export type Manifest = {
  version: 1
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

export async function capture(options: {
  workspace: string
  file: string
  context: Context
  base?: string
  include?: string[]
}): Promise<Manifest> {
  const { workspace, file, base = "HEAD", include = [], context } = options
  return JSON.parse(await core(["capture", workspace, file, base, ...include], context))
}

export async function transcript(
  format: "carbon" | "codex" | "claude",
  path: string,
): Promise<Context["messages"]> {
  return JSON.parse(await core(["transcript", format, path]))
}

export async function inspect(file: string): Promise<Manifest> {
  return JSON.parse(await core(["inspect", file]))
}

export function prompt(file: string) {
  return core(["prompt", file])
}

export async function restore(file: string, seed: string, destination: string): Promise<Manifest> {
  return JSON.parse(await core(["restore", file, seed, destination]))
}

import { git, redact } from "./secrets.js"

export type BackgroundTask = { name: string; cwd?: string } & (
  | { command: string[]; agent?: never; brief?: never }
  | { agent: "codex" | "claude"; brief: string; command?: never }
)

type StoredTask = {
  name: string
  cwd: string
  kind: "command" | "codex" | "claude"
  args: string[]
}

function check(tasks: StoredTask[]) {
  const names = new Set<string>()
  if (tasks.length > 32 || Buffer.byteLength(JSON.stringify(tasks)) > 65536)
    throw new Error("Background tasks exceed 32 entries or 64 KiB")
  for (const { name, cwd, kind, args } of tasks) {
    if (
      typeof name !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(name) ||
      names.has(name.toLowerCase())
    )
      throw new Error("Invalid or duplicate background task name")
    names.add(name.toLowerCase())
    if (
      typeof cwd !== "string" ||
      /[\\:\x00-\x1f]/.test(cwd) ||
      (cwd !== "." &&
        cwd.split("/").some((part) => !part || [".", "..", ".git"].includes(part.toLowerCase())))
    )
      throw new Error("Use a checkout-relative background directory")
    if (
      !Array.isArray(args) ||
      args.some((arg) => typeof arg !== "string" || arg.includes("\0")) ||
      !args[0]?.trim() ||
      (kind !== "command" && ((kind !== "codex" && kind !== "claude") || args.length !== 1))
    )
      throw new Error("Expected a command argument array or a codex/claude brief")
    const fields = [name, cwd, ...args]
    if (
      fields.some((s) => redact(s) !== s) ||
      redact(args.join(" ")) !== args.join(" ") ||
      args.some(
        (s) =>
          s !== "--no-password" &&
          /^--?(?:[\w-]*[-_])?(?:password|passwd|pass[-_]?phrase|secret|api[-_]?key|(?:access|auth)?token)(?:=|$)/i.test(
            s,
          ),
      )
    )
      throw new Error("Possible credential in background task. Remove secrets before sharing.")
  }
  return tasks
}

export function encodeTasks(tasks: BackgroundTask[]) {
  if (!Array.isArray(tasks)) throw new Error("Expected a JSON array of background tasks")
  return check(
    tasks.map((task) => {
      if (!task || typeof task !== "object") throw new Error("Invalid background task")
      const { name, cwd = "." } = task
      if (!("command" in task) && task.agent !== "codex" && task.agent !== "claude")
        throw new Error("Choose codex or claude for a background agent")
      const keys = "command" in task ? ["command"] : ["agent", "brief"]
      if (Object.keys(task).some((key) => !["name", "cwd", ...keys].includes(key)))
        throw new Error("Unexpected background task field")
      return "command" in task
        ? { name, cwd, kind: "command", args: task.command! }
        : { name, cwd, kind: task.agent, args: [task.brief] }
    }),
  )
}

export function decodeTasks(tasks: StoredTask[]): BackgroundTask[] {
  return check(tasks).map(({ name, cwd, kind, args }) =>
    kind === "command" ? { name, cwd, command: args } : { name, cwd, agent: kind, brief: args[0] },
  )
}

export async function checkTaskDirectories(
  workspace: string,
  tree: string,
  tasks: BackgroundTask[],
  objects?: string,
) {
  const nested = tasks.filter((task) => task.cwd && task.cwd !== ".")
  if (!nested.length) return
  const paths = nested.map((task) => `${tree}:${task.cwd}\n`).join("")
  const args = ["cat-file", "--batch-check=%(objecttype)"]
  const types = (await git({ dir: workspace, objects, args, input: paths }))
    .toString()
    .split("\n")
  for (const [i, task] of nested.entries()) {
    if (types[i] !== "tree")
      throw new Error(
        `Missing or unsafe working directory for ${task.name}. Check the exact case and include files in the captured directory.`,
      )
  }
}

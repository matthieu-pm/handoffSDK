import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { executable, gitFlags, gitOptions, searchPath, windows } from "./platform.js"

export type GitCall = {
  dir: string
  args: string[]
  input?: string | Uint8Array
  index?: string
  objects?: string
}
export type GitResult = { code: number; out: Buffer }

function exec(file: string, args: string[], options: object, input?: string | Uint8Array) {
  return new Promise<GitResult>((resolve, reject) => {
    const child = execFile(file, args, { ...options, encoding: "buffer" }, (error, stdout) => {
      if (!error) resolve({ code: 0, out: stdout })
      else if (typeof error.code === "number") resolve({ code: error.code, out: stdout })
      else reject(error)
    })
    child.stdin?.on("error", () => {}).end(input)
  })
}

/** Files that a failed capture or restore throws away need no flush to disk. */
const disposable = ["-c", "core.fsync=none"]

export async function runGit(call: GitCall, flags = gitFlags, temporary = !!call.objects): Promise<GitResult> {
  const { dir, args, input, index, objects } = call
  if (temporary) flags = [...flags, ...disposable]
  const options = gitOptions()
  if (index) options.env.GIT_INDEX_FILE = index
  if (objects) options.env.GIT_OBJECT_DIRECTORY = objects
  try {
    return await exec(executable("git"), [...flags, ...args], { ...options, cwd: dir }, input)
  } catch (error) {
    throw new Error(`Cannot run git ${args[0]}: ${(error as Error).message.split("\n", 1)[0]}`)
  }
}

/** Reads only conversion preferences. Git operations still run without user filters and hooks. */
export async function captureSettings(dir: string) {
  // Use the first Git on the user's PATH because its system configuration can differ.
  const first = windows || searchPath().find((path) => existsSync(join(path, "git")))
  const standard = windows || (first === "/usr/bin" && !process.env.DEVELOPER_DIR)
  const { code, out } = await exec(
    standard ? executable("git") : "git",
    ["config", "--null", "--get-regexp", "^core[.](autocrlf|eol|attributesfile)$"],
    { ...gitOptions(), env: process.env, cwd: dir },
  )
  if (code === 1) return { flags: gitFlags, conversions: false }
  if (code !== 0) throw new Error("Cannot read Git line-ending settings for capture")
  const flags = [...gitFlags]
  let conversions = false
  for (const setting of out.toString().split("\0")) {
    if (!setting) continue
    const [key, value = "true"] = setting.split("\n")
    if (key !== "core.attributesfile") flags.push("-c", key + "=" + value)
    // Eol alone converts nothing. It needs an attribute, which the index check looks for.
    if (key === "core.attributesfile" || (key === "core.autocrlf" && value !== "false")) conversions = true
  }
  return { flags, conversions }
}

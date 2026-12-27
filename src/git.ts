import { execFile, spawn } from "node:child_process"
import { executable, gitFlags, gitOptions, systemEnv, windows } from "./platform.js"

export type GitCall = {
  dir: string
  args: string[]
  input?: string | Uint8Array
  index?: string
  objects?: string
  /** Another object store to read from. */
  alternate?: string
  /** Streams this call's output into the next call. */
  pipe?: boolean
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

function prepare(call: GitCall, flags: string[], temporary: boolean) {
  const { dir, args, index, objects, alternate } = call
  const options = { ...gitOptions(), cwd: dir }
  if (index) {
    options.env.GIT_INDEX_FILE = index
    // A split index would write its shared half into the repository.
    flags = [...flags, "-c", "core.splitIndex=false"]
  }
  if (objects) options.env.GIT_OBJECT_DIRECTORY = objects
  if (alternate)
    options.env.GIT_ALTERNATE_OBJECT_DIRECTORIES =
      '"' + alternate.replace(/["\\]/g, "\\$&").replaceAll("\n", "\\n") + '"'
  if (temporary) flags = [...flags, ...disposable]
  return { file: executable("git"), args: [...flags, ...args], options }
}

export async function runGit(call: GitCall, flags = gitFlags, temporary = !!call.objects): Promise<GitResult> {
  const { file, args, options } = prepare(call, flags, temporary)
  try {
    return await exec(file, args, options, call.input)
  } catch (error) {
    throw new Error(`Cannot run git ${call.args[0]}: ${(error as Error).message.split("\n", 1)[0]}`)
  }
}

/** Streams one call into another without holding the output in memory. Returns both exit codes. */
export async function pipeGit(from: GitCall, to: GitCall): Promise<GitResult[]> {
  const [source, target] = [from, to].map((call, i) => {
    const { file, args, options } = prepare(call, gitFlags, true)
    const { env, cwd, timeout, windowsHide } = options
    const stdio = ["pipe", i ? "ignore" : "pipe", "ignore"] as ("pipe" | "ignore")[]
    return spawn(file, args, { env, cwd, timeout, windowsHide, stdio })
  })
  const codes = [source, target].map(
    (child) =>
      new Promise<number>((resolve) => {
        child.once("error", () => resolve(1))
        child.once("close", (code) => resolve(code ?? 1))
      }),
  )
  // Either side can exit early. The exit codes report it.
  source.stdin!.on("error", () => {}).end(from.input)
  target.stdin!.on("error", () => {})
  // Node closes a dead reader's stdin without an error, which would leave the writer blocked.
  target.once("exit", () => source.stdout!.destroy())
  source.stdout!.pipe(target.stdin!)
  source.once("error", () => target.stdin!.end())
  return (await Promise.all(codes)).map((code) => ({ code, out: Buffer.alloc(0) }))
}

/** Reads only conversion preferences. Git operations still run without user filters and hooks. */
export async function captureSettings(dir: string) {
  // Use the user's own Git, because its system configuration can differ. Other GIT_ variables,
  // like GIT_DIR inside a hook, would point it at another repository.
  const env = { ...systemEnv(), PATH: process.env.PATH }
  for (const name of ["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"])
    if (process.env[name] !== undefined) Object.assign(env, { [name]: process.env[name] })
  const { code, out } = await exec(
    windows ? executable("git") : "git",
    ["config", "--null", "--get-regexp", "^core[.](autocrlf|eol|attributesfile)$"],
    { ...gitOptions(), env, cwd: dir },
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

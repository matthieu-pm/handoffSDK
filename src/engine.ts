import { spawnSync } from "node:child_process"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parentPort, workerData } from "node:worker_threads"
import { executable, gitFlags, gitOptions, privateAcl, windows } from "./platform.js"

type Engine = {
  memory: WebAssembly.Memory
  __wasm_call_ctors(): void
  blood_alloc(size: number, alignment: number): number
  handoff(argv: number, length: number, input: number, size: number): number
}

const owned = new Set<string>()
let response: Uint8Array
let status = 0
let sourceFlags: string[] | undefined

function captureFlags(cwd: string) {
  // Read only line-ending preferences. Git operations still run without user filters and hooks.
  const result = spawnSync(
    executable("git"),
    ["config", "--null", "--get-regexp", "^core[.](autocrlf|eol)$"],
    {
      ...gitOptions(),
      env: process.env,
      cwd,
      encoding: "utf8",
    },
  )
  if (result.status === 1) return gitFlags
  if (result.status !== 0) throw new Error("Cannot read Git line-ending settings for capture")
  const flags = [...gitFlags]
  for (const setting of result.stdout.split("\0")) {
    if (!setting) continue
    const [key, value = "true"] = setting.split("\n")
    if (key === "core.autocrlf" || key === "core.eol") flags.push("-c", key + "=" + value)
  }
  return flags
}

function handle([operation, path, option, args]: string[], data: Buffer): Uint8Array | string {
  switch (operation) {
    case "git": {
      const flags = JSON.parse(args) as string[]
      const config =
        ["capture", "capture-background"].includes(workerData.args[0]) && flags[0] === "add"
          ? (sourceFlags ??= captureFlags(path))
          : gitFlags
      const child = spawnSync(executable("git"), [...config, ...flags], {
        ...gitOptions(option),
        cwd: path,
        input: data,
      })
      if (child.error) throw new Error(`Cannot run git ${flags[0]}: ${child.error.message}`)
      if (child.status === null) throw new Error(`git ${flags[0]} interrupted`)
      status = child.status
      return child.stdout
    }
    case "resolve": {
      if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) return ""
      const resolved = realpathSync.native(path)
      return windows ? resolved.replaceAll("\\", "/") : resolved
    }
    case "exists":
      return String(existsSync(path))
    case "regular":
      return String(lstatSync(path).isFile())
    case "read": {
      const stat = lstatSync(path)
      if (!stat.isFile() || stat.size > Number(option))
        throw new Error("Expected a regular file within the size limit")
      const bytes = readFileSync(path)
      if (bytes.length !== stat.size) throw new Error("File changed during read")
      return bytes
    }
    case "create":
      writeFileSync(path, data, { flag: "wx", mode: 0o600 })
      return ""
    case "temp":
      path = mkdtempSync(join(tmpdir(), "handoff-"))
      if (windows) path = path.replaceAll("\\", "/")
      owned.add(path)
      privateAcl(path, "protect")
      return path
    case "mkdir":
      mkdirSync(path, { mode: 0o700 })
      owned.add(path)
      privateAcl(path, "protect")
      return ""
    case "remove":
      unlinkSync(path)
      return ""
    case "discard":
      if (owned.has(path)) rmSync(path, { recursive: true, force: true, maxRetries: 3 })
      owned.delete(path)
      return ""
    default:
      throw new Error("Unknown engine operation")
  }
}

function run(args: string[], input: string) {
  // Each invocation owns a fresh instance, including all Blood allocations.
  const module = new WebAssembly.Module(readFileSync(new URL("./handoff.wasm", import.meta.url)))
  const view = (ptr: number, size: number) => Buffer.from(engine.memory.buffer, ptr >>> 0, size)
  let result = ""
  const engine = new WebAssembly.Instance(module, {
    env: {
      host_send(ptr: number, len: number, data: number, size: number) {
        const meta = view(ptr, len).toString()
        if (meta === "out" || meta === "error") {
          result = view(data, size).toString()
          return 0
        }
        status = 0
        const value = handle(JSON.parse(meta), view(data, size))
        response = typeof value === "string" ? Buffer.from(value) : value
        return response.length
      },
      host_read(ptr: number, size: number) {
        view(ptr, size).set(response)
        return status
      },
    },
  }).exports as unknown as Engine
  engine.__wasm_call_ctors()
  function copy(text: string): [number, number] {
    const size = Buffer.byteLength(text)
    const ptr = engine.blood_alloc(size || 1, 16)
    view(ptr, size).write(text)
    return [ptr, size]
  }
  if (engine.handoff(...copy(JSON.stringify(args)), ...copy(input))) throw new Error(result)
  return result + "\n"
}

try {
  parentPort!.postMessage(run(workerData.args, workerData.input))
} catch (error) {
  for (const dir of owned) rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  throw error
}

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
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parentPort, receiveMessageOnPort } from "node:worker_threads"
import type { GitCall } from "./git.js"
import { clearStaleStats, reusableIndex } from "./git-index.js"
import { privateAcl, windows } from "./platform.js"
import type { EngineMessage, GitReply } from "./pool.js"

type Engine = {
  memory: WebAssembly.Memory
  __wasm_call_ctors(): void
  blood_alloc(size: number, alignment: number): number
  handoff(argv: number, length: number, input: number, size: number): number
}

const owned = new Set<string>()
let response: Uint8Array

let conversions = false
const signal = new Int32Array(new SharedArrayBuffer(4))

/** Blocks this worker while the main thread runs the calls concurrently. */
function git(calls: GitCall[], input: Buffer) {
  if (input.length) calls[0].input = new Uint8Array(input)
  Atomics.store(signal, 0, 0)
  parentPort!.postMessage({ git: calls, signal } satisfies EngineMessage)
  Atomics.wait(signal, 0, 0)
  const reply = receiveMessageOnPort(parentPort!)!.message as GitReply
  if ("error" in reply) throw new Error(reply.error)
  conversions = reply.conversions
  return JSON.stringify(reply.results)
}

function saveIndex(path: string, bytes: Buffer, mtimeMs: number) {
  writeFileSync(path, bytes, { mode: 0o600 })
  // Git rehashes files modified at or after the index time. An older time is always safe.
  const time = Math.floor(mtimeMs - 1) / 1000
  utimesSync(path, time, time)
}

function copyIndex(from: string, to: string) {
  const stat = statSync(from, { throwIfNoEntry: false })
  if (stat) saveIndex(to, readFileSync(from), stat.mtimeMs)
}

/** Returns whether the scratch index was exact, had stale stats cleared, or cannot be trusted. */
function clearStale(path: string, workspace: string) {
  const stat = statSync(path, { throwIfNoEntry: false })
  const result = stat && clearStaleStats(readFileSync(path), workspace)
  if (!result) return "unknown"
  if (result.stale) saveIndex(path, result.bytes, stat.mtimeMs)
  return result.stale ? "cleared" : "exact"
}

/** Creates a private object store that reads the repository's objects without writing to them. */
function objectStore(path: string, source: string) {
  mkdirSync(join(path, "info"), { recursive: true, mode: 0o700 })
  const line = source.includes("\n") ? JSON.stringify(source) : source
  writeFileSync(join(path, "info/alternates"), line + "\n", { flag: "wx", mode: 0o600 })
}

function same(a: string, b: string) {
  if (!existsSync(a) || !existsSync(b)) return existsSync(a) === existsSync(b)
  return readFileSync(a).equals(readFileSync(b))
}

function handle([operation, path, option, attributes]: string[], data: Buffer): Uint8Array | string {
  switch (operation) {
    case "git":
      return git(JSON.parse(path), data)
    case "index":
      copyIndex(path, option)
      return ""
    case "reusable":
      return String(!conversions && reusableIndex(path, option, JSON.parse(attributes)))
    case "stale":
      return clearStale(path, option)
    case "objects":
      objectStore(path, option)
      return ""
    case "same":
      return String(same(path, option))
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

const module = new WebAssembly.Module(readFileSync(new URL("./handoff.wasm", import.meta.url)))

function run(args: string[], input: string) {
  // Each invocation owns a fresh instance, including all Blood allocations.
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
        const value = handle(JSON.parse(meta), view(data, size))
        response = typeof value === "string" ? Buffer.from(value) : value
        return response.length
      },
      host_read(ptr: number, size: number) {
        view(ptr, size).set(response)
        return 0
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

parentPort!.on("message", ({ args, input }: { args: string[]; input: string }) => {
  let reply: EngineMessage
  try {
    reply = { result: run(args, input) }
  } catch (error) {
    for (const dir of owned) rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    reply = { error: (error as Error).message }
  }
  owned.clear()
  parentPort!.postMessage(reply)
})

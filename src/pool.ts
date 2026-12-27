import { Worker } from "node:worker_threads"
import { captureSettings, pipeGit, runGit, type GitCall } from "./git.js"
import { systemEnv } from "./platform.js"

export type EngineMessage =
  | { git: GitCall[]; signal: Int32Array }
  | { result: string }
  | { error: string }

export type GitReply =
  | { results: { code: number; out: string }[]; conversions: boolean }
  | { error: string }

let idle: Worker | undefined

function start() {
  const worker = new Worker(new URL("./engine.js", import.meta.url), { env: systemEnv(), execArgv: [] })
  worker.on("error", () => {})
  worker.once("exit", () => {
    if (idle === worker) idle = undefined
  })
  return worker
}

/** Runs one engine command. A single idle worker stays warm without keeping the process alive. */
export async function runEngine(args: string[], input: string): Promise<string> {
  const worker = idle ?? start()
  idle = undefined
  worker.ref()
  let healthy = false
  let settings: ReturnType<typeof captureSettings> | undefined

  async function git({ git: calls, signal }: { git: GitCall[]; signal: Int32Array }) {
    let reply: GitReply
    try {
      const capturing = args[0].startsWith("capture")
      if (capturing) {
        settings ??= captureSettings(calls[0].dir)
        settings.catch(() => {})
      }
      const pending = calls.map(async (call, i) => {
        if (call.pipe) return pipeGit(call, calls[i + 1])
        if (calls[i - 1]?.pipe) return []
        const files = capturing && call.args[0] === "add"
        return [await runGit(call, files ? (await settings)?.flags : undefined, !!call.objects || args[0] === "restore")]
      })
      // Wait for every process, even after a failure, so none outlives the files it uses.
      await Promise.allSettled(pending)
      reply = {
        results: (await Promise.all(pending)).flat().map(({ code, out }) => ({ code, out: out.toString() })),
        conversions: (await settings)?.conversions ?? false,
      }
    } catch (error) {
      reply = { error: (error as Error).message }
    }
    // The engine blocks on the signal, so the reply must already be queued.
    worker.postMessage(reply)
    Atomics.store(signal, 0, 1)
    Atomics.notify(signal, 0)
  }

  let settle: { resolve(result: string): void; reject(error: Error): void }
  const result = new Promise<string>((resolve, reject) => (settle = { resolve, reject }))
  const failed = (error: Error) => settle.reject(error)
  const exited = (code: number) => settle.reject(new Error(`Handoff engine exited early (${code})`))
  function received(message: EngineMessage) {
    if ("git" in message) return void git(message)
    healthy = true
    if ("error" in message) settle.reject(new Error(message.error))
    else settle.resolve(message.result)
  }
  worker.on("message", received).once("error", failed).once("exit", exited)
  worker.postMessage({ args, input })
  try {
    return await result
  } finally {
    worker.off("message", received).off("error", failed).off("exit", exited)
    worker.unref()
    if (healthy && !idle) idle = worker
    else void worker.terminate()
  }
}

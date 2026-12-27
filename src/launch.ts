import { spawn } from "node:child_process"
import type { StartedTask } from "./background.js"
import type { Grant } from "./broker.js"
import { core, prompt } from "./core.js"

export function access(grant: Grant, service: string) {
  const { port, expires, tokens } = grant
  if (
    !tokens ||
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !Number.isSafeInteger(expires) ||
    expires <= Date.now() ||
    !/^[a-z0-9-]+$/.test(service) ||
    !/^[0-9a-f]{64}$/.test(tokens[service])
  )
    throw new Error("Missing or expired service grant")
  return { url: `http://127.0.0.1:${port}/${service}`, token: tokens[service] }
}

export function agentArgs(agent: "claude" | "codex") {
  return agent === "codex" ? ["exec", "-"] : ["-p"]
}

export function launchEnv() {
  const env: NodeJS.ProcessEnv = {}
  for (const k of ["PATH", "HOME", "USER", "LANG", "TERM", "TMPDIR", "SHELL", "XDG_CONFIG_HOME"]) {
    if (process.env[k]) env[k] = process.env[k]
  }
  return env
}

export async function launch(
  file: string,
  cwd: string,
  agent: "codex" | "claude",
  grant?: Grant,
  started: StartedTask[] = [],
) {
  if (agent !== "codex" && agent !== "claude") throw new Error("Choose codex or claude")
  if (grant !== undefined && !grant) throw new Error("Invalid grant")
  let input = grant ? await core(["prompt", file, grant.archive]) : await prompt(file)
  if (started.length)
    input += `Background tasks already launched here. Check their logs before relying on them: ${JSON.stringify(started)}\n`
  const env = launchEnv()
  const args = agentArgs(agent)
  if (grant) {
    const service = agent === "codex" ? "openai" : "anthropic"
    const { url, token } = access(grant, service)
    if (agent === "codex") {
      env.HANDOFF_ACCESS = token
      args.unshift(
        "-c",
        'model_provider="handoff"',
        "-c",
        `model_providers.handoff={name="Handoff",base_url="${url}/v1",env_key="HANDOFF_ACCESS",wire_api="responses"}`,
      )
    } else {
      env.ANTHROPIC_BASE_URL = url
      env.ANTHROPIC_AUTH_TOKEN = token
    }
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(agent, args, { cwd, env, stdio: ["pipe", "inherit", "inherit"] })
    child.once("error", (error) => {
      reject(
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? new Error(`Cannot start ${agent}. Check the checkout and install ${agent} on PATH.`)
          : error,
      )
    })
    child.stdin.on("error", reject)
    child.stdin.end(input)
    child.once("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`${agent} exited with ${code}`)),
    )
  })
}

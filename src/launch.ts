import { spawn } from "node:child_process"
import { systemEnv, windows, windowsAgent } from "./platform.js"
import type { StartedTask } from "./background.js"
import type { Grant } from "./broker.js"
import { core, prompt } from "./core.js"
import { printable } from "./review.js"

export type Agent = "codex" | "claude"
export type Allow = "edits" | "commands"

const permissions: Record<Agent, Record<Allow, { args: string[]; summary: string }>> = {
  claude: {
    edits: {
      args: ["--permission-mode", "acceptEdits"],
      summary: "edit files in the checkout, other commands may be blocked",
    },
    commands: {
      args: ["--permission-mode", "acceptEdits", "--allowedTools", "Bash"],
      summary: "edit files and run any shell command as you, without a sandbox",
    },
  },
  codex: {
    edits: {
      args: ["--sandbox", "workspace-write", "-c", "sandbox_workspace_write.network_access=false"],
      summary: "edit files and run commands in the Codex sandbox, without network",
    },
    commands: {
      args: ["--sandbox", "workspace-write", "-c", "sandbox_workspace_write.network_access=true"],
      summary: "edit files and run commands in the Codex sandbox, with network",
    },
  },
}

/** Returns the CLI flags and a readable summary for an access level. Throws on unknown values. */
export function permission(agent: Agent, allow: Allow = "edits") {
  if (agent !== "codex" && agent !== "claude") throw new Error("Choose codex or claude")
  if (allow !== "edits" && allow !== "commands") throw new Error("Choose --allow edits or commands")
  return permissions[agent][allow]
}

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
  const env = systemEnv()
  for (const k of [
    "PATH",
    "HOME",
    "USER",
    "LANG",
    "TERM",
    "TMPDIR",
    "SHELL",
    "XDG_CONFIG_HOME",
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    ...(windows ? ["USERNAME", "HOMEDRIVE", "HOMEPATH", "ProgramFiles", "CLAUDE_CODE_GIT_BASH_PATH"] : []),
  ]) {
    if (process.env[k]) env[k] = process.env[k]
  }
  return env
}

type ClaudeResult = {
  type?: string
  result?: unknown
  is_error?: boolean
  permission_denials?: { tool_name?: string; tool_input?: { command?: unknown; file_path?: unknown } }[]
}

function claudeResult(output: string): ClaudeResult | undefined {
  try {
    const data = JSON.parse(output)
    // Claude's verbose setting returns every event instead of the result alone.
    const row = Array.isArray(data) ? data.findLast((item) => item?.type === "result") : data
    return row?.type === "result" ? row : undefined
  } catch {
    return undefined
  }
}

function blocked(result: ClaudeResult | undefined) {
  if (!Array.isArray(result?.permission_denials)) return []
  const actions = result.permission_denials.map(({ tool_name, tool_input }) => {
    const detail = tool_input?.command ?? tool_input?.file_path
    const text = typeof detail === "string" ? `${tool_name}: ${detail}` : String(tool_name)
    return printable(text.length > 200 ? text.slice(0, 200) + "…" : text)
  })
  return [...new Set(actions)]
}

/** Runs the agent in a restored checkout. Rejects if it fails or, for Claude, if an action was blocked. */
export async function launch(
  file: string,
  cwd: string,
  agent: Agent,
  grant?: Grant,
  allowOrStarted: Allow | StartedTask[] = "edits",
  started: StartedTask[] = [],
) {
  const allow = Array.isArray(allowOrStarted) ? "edits" : allowOrStarted
  if (Array.isArray(allowOrStarted)) started = allowOrStarted
  const { args: allowed } = permission(agent, allow)
  if (grant !== undefined && !grant) throw new Error("Invalid grant")
  let input = grant ? await core(["prompt", file, grant.archive]) : await prompt(file)
  if (started.length)
    input += `Background tasks already launched here. Check their logs before relying on them: ${JSON.stringify(started)}\n`
  const env = launchEnv()
  const args =
    agent === "codex" ? ["exec", ...allowed, "-"] : ["-p", "--output-format", "json", ...allowed]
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
  const chunks: Buffer[] = []
  const code = await new Promise<number | null>((resolve, reject) => {
    const [program, ...prefix] = windows ? windowsAgent(agent) : [agent]
    const child = spawn(program, [...prefix, ...args], {
      windowsHide: true,
      cwd,
      env,
      stdio: ["pipe", agent === "claude" ? "pipe" : "inherit", "inherit"],
    })
    child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk))
    child.once("error", (error) => {
      reject(
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? new Error(`Cannot start ${agent}. Check the checkout and install ${agent} on PATH.`)
          : error,
      )
    })
    child.stdin!.on("error", reject)
    child.stdin!.end(input)
    child.once("close", resolve)
  })
  const output = Buffer.concat(chunks).toString()
  const result = claudeResult(output)
  const text = typeof result?.result === "string" ? result.result : output
  if (text) process.stdout.write(text.endsWith("\n") ? text : text + "\n")
  if (code !== 0) throw new Error(`${agent} exited with ${code}`)
  if (result?.is_error) throw new Error(`${agent} reported an error. Its changes remain in the checkout.`)
  const actions = blocked(result)
  if (actions.length)
    throw new Error(
      [
        `${agent} stopped, but these actions were blocked, so the task may be unfinished:`,
        ...actions.map((action) => "  " + action),
        "Its changes remain in the checkout. Review them" +
          (allow === "edits"
            ? ", then use handoff launch with --allow commands to let it run shell commands."
            : "."),
      ].join("\n"),
    )
}

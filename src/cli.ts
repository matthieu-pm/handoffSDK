#!/usr/bin/env node
import { manageJob, readiness } from "./job-cli.js"
import { receivePayload } from "./transfer.js"
import { parseArgs } from "node:util"
import { link, readFile, writeFile, unlink, lstat, mkdtemp, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { networkInterfaces, tmpdir } from "node:os"
import { createInterface } from "node:readline/promises"
import {
  capture,
  applyTask,
  returnTask,
  delta,
  expand,
  type ApplyPlan,
  inspect,
  restore,
  prompt,
  launch,
  broker,
  describe,
  discoverSessions,
  sessionContext,
  redactContext,
  resume,
  restart,
  type BackgroundTask,
  type StartedTask,
  send,
  relay,
  type Grant,
  type Context,
} from "./index.js"
import { transferFeedback } from "./transfer-feedback.js"
import { privateAcl, windows } from "./platform.js"
import { git } from "./secrets.js"
import { hasActiveSessionHint } from "./session.js"
import { backgroundReview, printable } from "./review.js"
import { integrate, integrateUsage } from "./integrate.js"
import { protectCommand, protectHelp } from "./protect-cli.js"
import { formatSetup, setup, type SetupOptions } from "./setup.js"

const help = `Handoff

  ${integrateUsage}
  handoff capture [FILE] [--workspace DIR] [--base REF] [--include PATH ...]
    [--background jobs.json] [--context task.json | --session LOG --format carbon|codex|claude]
    [--goal TEXT] [--next TEXT] [--service NAME ...] [--compact | --brief]
  handoff transcript LOG --format carbon|codex|claude
    [--goal TEXT] [--next TEXT] [--service NAME ...] [--compact | --brief]
  handoff return FILE --original ARCHIVE [--workspace DIR] [--include PATH ...] [--next TEXT]
  handoff apply FILE --original ARCHIVE [--workspace DIR] [--check | --yes]
  handoff delta NEW --previous PRIOR --output DELTA
  handoff expand DELTA --previous PRIOR --output NEW
  handoff inspect FILE [--json]
${protectHelp}
  handoff prompt FILE
  handoff restore FILE --to NEW_DIR [--seed REPO] [--clone HTTPS_URL] [--yes]
  handoff setup --in DIR [--install | --json]
  handoff broker FILE --policy routes.json --grant access.grant
  handoff launch FILE --in DIR --agent codex|claude [--allow edits|commands] [--grant access.grant]
  handoff resume FILE --to NEW_DIR --agent codex|claude [--seed REPO] [--clone HTTPS_URL] [--allow edits|commands]
    [--grant access.grant] [--setup] [--restart NAME ...] [--yes]
  handoff restart FILE --in DIR [--restart NAME ...] [--ready NAME:PORT[:TIMEOUT_MS] ...] [--yes]
  handoff status --in DIR [--json]
  handoff logs NAME --in DIR
  handoff stop NAME --in DIR
  handoff send [FILE] [--host IP | --relay HOST:PORT] [--seconds N] [--reliable]
  handoff receive [CODE] [--output FILE] [--agent codex|claude --to NEW_DIR [--seed REPO] [--clone HTTPS_URL]]
    [--allow edits|commands] [--grant access.grant] [--setup] [--restart NAME ...] [--yes]
  handoff relay [--host IP] [--port PORT]

Capture defaults to task.handoff. Only explicit --include paths add untracked files.
Send without a file accepts capture options, including --brief. Share the one-use code privately.
Use --brief for attributed decisions, constraints, failures, test results and remaining work.
Keep the original archive for return and apply. Use apply --check for a preview.
Without --seed, try this checkout and nearby clones. --clone permits an HTTPS
fallback after confirmation. --yes preapproves it.
Agents may edit the checkout by default. --allow commands also lets Claude run any
shell command as you, and gives sandboxed Codex commands network access.
Background tasks require explicit selection. --yes alone never starts them.
Use --ready on restart, resume or receive to wait for a selected job on 127.0.0.1.
Setup reports by default. --install and --setup ask separately for each install.
Use trusted archives and seeds. A grant is a separate, temporary secret.`

async function ask(question: string) {
  const io = createInterface({ input: process.stdin, output: process.stderr })
  try {
    const abort = new AbortController()
    io.once("close", () => abort.abort())
    return (
      await io.question(question, { signal: abort.signal }).catch(() => {
        throw new Error("Input closed before confirmation. Run again in a terminal.")
      })
    ).trim()
  } finally {
    io.close()
  }
}

async function choose(workspace: string) {
  const sessions = await discoverSessions(workspace)
  const active = sessions.filter((s) => s.active)
  if (active.length === 1) return active[0]
  if (!active.length && hasActiveSessionHint() && sessions.length <= 1)
    throw new Error(
      "Cannot verify the active conversation for this checkout. Specify --session LOG --format codex|claude|carbon or --context task.json.",
    )
  if (sessions.length === 1) return sessions[0]
  if (!sessions.length)
    throw new Error(
      "No matching conversation. Use --session LOG --format codex|claude|carbon or --context task.json.",
    )
  for (const [i, session] of sessions.entries())
    console.error(
      `${i + 1}. ${session.format}  ${printable(session.path)}${session.active ? " (active)" : ""}`,
    )
  if (!process.stdin.isTTY)
    throw new Error(
      "Several conversations match. Specify --session LOG and --format, or choose in a terminal.",
    )
  const selected = Number(await ask("Choose a conversation by number > "))
  if (!Number.isInteger(selected) || !sessions[selected - 1])
    throw new Error("Invalid conversation number.")
  return sessions[selected - 1]
}

async function json(path: string) {
  const data = await readFile(path, "utf8")
  try {
    return JSON.parse(data)
  } catch {
    throw new Error(`Invalid JSON in ${printable(path)}. Check the file syntax and retry.`)
  }
}

async function main() {
  const command = process.argv[2]
  if (command === "integrate") return integrate(process.argv.slice(3))
  if (command === "seal" || command === "unseal" || command === "verify" || command === "keygen")
    return process.argv[3] === "--help" || process.argv[3] === "-h"
      ? console.log(protectHelp)
      : protectCommand(command, process.argv.slice(3))
  const string = { type: "string" } as const
  const flag = { type: "boolean" } as const
  const many = { type: "string", multiple: true } as const
  const { positionals, values: v } = parseArgs({
    options: {
      format: string,
      goal: string,
      next: string,
      service: many,
      context: string,
      workspace: string,
      original: string,
      previous: string,
      check: flag,
      base: string,
      include: many,
      background: string,
      restart: many,
      ready: many,
      seed: string,
      clone: string,
      to: string,
      policy: string,
      grant: string,
      agent: string,
      allow: string,
      in: string,
      install: flag,
      setup: flag,
      session: string,
      compact: flag,
      brief: flag,
      json: flag,
      yes: flag,
      host: string,
      port: string,
      relay: string,
      reliable: flag,
      seconds: string,
      output: string,
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
  })
  const [cmd, file] = positionals
  if (v.help || !cmd) return console.log(help)
  if (file === "") throw new Error("Provide a nonempty filename or pairing code.")
  if (cmd === "setup" && file) throw new Error("Use handoff setup --in DIR.")
  if (positionals.length > 2 || (!file && !["capture", "send", "receive", "relay", "setup", "status"].includes(cmd)))
    throw new Error(help)

  const taskOptions = ["format", "goal", "next", "service", "compact", "brief"]
  const captureOptions = [
    ...taskOptions,
    "workspace",
    "base",
    "include",
    "context",
    "session",
    "background",
  ]
  const restoreOptions = ["seed", "clone", "to", "yes"]
  const resumeOptions = ["agent", "allow", "grant", "restart", "setup", "ready", ...restoreOptions]
  const allowed: Record<string, string[]> = {
    capture: captureOptions,
    transcript: taskOptions,
    return: ["original", "workspace", "include", "next"],
    apply: ["original", "workspace", "check", "yes"],
    delta: ["previous", "output"],
    expand: ["previous", "output"],
    inspect: ["json"],
    prompt: [],
    restore: restoreOptions,
    setup: ["in", "install", "json"],
    broker: ["policy", "grant"],
    launch: ["in", "agent", "allow", "grant"],
    resume: resumeOptions,
    restart: ["in", "restart", "ready", "yes"],
    status: ["in", "json"],
    logs: ["in"],
    stop: ["in"],
    send: ["host", "seconds", "relay", "reliable", ...(file ? [] : captureOptions)],
    receive: ["output", ...resumeOptions],
    relay: ["host", "port"],
  }
  if (!Object.hasOwn(allowed, cmd)) throw new Error(help)
  for (const [key, value] of Object.entries(v)) {
    if (!allowed[cmd].includes(key))
      throw new Error(`Unexpected --${key} for ${cmd}. See handoff --help.`)
    if (value === "" && key !== "next") throw new Error(`Missing value for --${key}.`)
  }

  function required(key: keyof typeof v) {
    const value = v[key]
    if (typeof value !== "string" || !value)
      throw new Error("Missing --" + key + ". See handoff --help.")
    return value
  }

  function agent() {
    const name = required("agent")
    if (name !== "codex" && name !== "claude") throw new Error("Choose codex or claude")
    return name
  }

  function allow() {
    const level = v.allow ?? "edits"
    if (level !== "edits" && level !== "commands") throw new Error("Choose --allow edits or commands")
    return level
  }

  async function grant(): Promise<Grant | undefined> {
    if (v.grant === undefined) return
    const path = required("grant")
    const stat = await lstat(path)
    if (!stat.isFile()) throw new Error("Use a regular grant file")
    if (windows) privateAcl(path, "verify")
    else if (stat.mode & 0o077) throw new Error("Use a private grant file (chmod 600)")
    const value = await json(path)
    if (!value || typeof value.archive !== "string" || !/^[a-f0-9]{64}$/.test(value.archive))
      throw new Error("Invalid grant. Request a fresh grant from the broker.")
    return value
  }

  async function context(workspace: string, log?: string): Promise<Context> {
    if (v.compact && v.brief) throw new Error("Choose either --compact or --brief.")
    if (v.context && !log) {
      if (v.session || v.format || v.compact || v.brief || v.service || v.goal || v.next)
        throw new Error("Use --context on its own or select a session with context options.")
      return json(v.context)
    }
    let session
    if (log || v.session) {
      const format = required("format")
      if (format !== "carbon" && format !== "codex" && format !== "claude")
        throw new Error("Unknown format")
      session = { path: log || required("session"), format } as const
    } else {
      if (v.format) throw new Error("Specify --session LOG with --format.")
      session = await choose(workspace)
      console.error(`Using ${session.format} conversation ${printable(session.path)}`)
    }
    return sessionContext(session.format, session.path, {
      goal: v.goal,
      next: v.next,
      services: v.service,
      compact: v.compact,
      brief: v.brief,
    })
  }

  async function snapshot(output: string) {
    const workspace =
      v.workspace ??
      (
        await git({ dir: ".", args: ["rev-parse", "--show-toplevel"] }).catch(() => {
          throw new Error("Run capture in a Git checkout or specify --workspace DIR.")
        })
      )
        .toString()
        .trimEnd()
    const task = await context(workspace)
    const result = await capture({
      file: output,
      workspace,
      base: v.base,
      include: v.include,
      background: v.background ? await json(v.background) : undefined,
      context: task,
    })
    if (JSON.stringify(result.context).includes("[REDACTED]"))
      console.error("Sensitive text was redacted. Review with handoff prompt before sharing.")
    console.error(
      `Captured ${result.repo.head.slice(0, 12)} from base ${result.repo.base.slice(0, 12)} in ${printable(output)}`,
    )
  }

  function onStart(job: StartedTask) {
    console.error(`Started ${job.name} (PID ${job.pid}). Log: ${printable(job.log)}`)
  }

  async function selectBackground(tasks: BackgroundTask[]) {
    return readiness(await chooseBackground(tasks), v.ready)
  }

  async function chooseBackground(tasks: BackgroundTask[]) {
    if (!tasks.length) {
      if (v.restart) throw new Error("No background tasks in this archive.")
      return []
    }
    if (cmd === "restart") console.error(backgroundReview(tasks))
    if (v.yes) return v.restart ?? []
    if (!process.stdin.isTTY)
      throw new Error("Select tasks in a terminal or use --restart NAME with --yes.")
    if (v.restart) {
      const answer = await ask(`Start ${printable(v.restart.join(", "))} in the background? [y/N] `)
      return /^y(es)?$/i.test(answer) ? v.restart : []
    }
    const names = await ask("Background tasks to start (space-separated names, Enter for none) > ")
    return names ? names.split(/\s+/) : []
  }

  function restoreConfig() {
    return {
      destination: required("to"),
      seed: v.seed,
      clone: v.clone,
      async approveClone(url: string) {
        if (v.yes) return true
        if (!process.stdin.isTTY)
          throw new Error("Confirm --clone in a terminal or pass --yes to approve the HTTPS clone.")
        return /^y(es)?$/i.test(await ask(`Clone ${printable(url)} temporarily over HTTPS? [y/N] `))
      },
    }
  }

  const interactiveSetup: SetupOptions = {
    onReport(report) {
      console.error(formatSetup(report))
      if (report.installs.length && !process.stdin.isTTY) {
        if (v.install) throw new Error("Confirm each install in a terminal.")
        console.error("Skipping installs without a terminal.")
      }
    },
    async approve(command) {
      if (!process.stdin.isTTY) return false
      return /^y(es)?$/i.test(await ask(`Run ${command.join(" ")}? This can execute project code as you. [y/N] `))
    },
  }

  async function continueTask(path: string) {
    const config = restoreConfig()
    await resume(path, {
      ...config,
      setup: v.setup ? interactiveSetup : undefined,
      agent: agent(),
      allow: allow(),
      selectBackground,
      onStart,
      grant: await grant(),
      async approve(review) {
        console.error(review + "\nDestination " + printable(config.destination))
        if (v.yes) return true
        if (!process.stdin.isTTY)
          throw new Error("Review the archive and pass --yes to resume noninteractively.")
        return /^y(es)?$/i.test(await ask("Trust this archive, restore and launch? [y/N] "))
      },
    })
  }

  if (cmd === "capture") {
    await snapshot(file || "task.handoff")
  } else if (cmd === "return") {
    await returnTask({
      original: required("original"),
      workspace: v.workspace ?? ".",
      file,
      include: v.include,
      next: v.next,
    })
    console.log("Created return archive", printable(file))
  } else if (cmd === "delta" || cmd === "expand") {
    const convert = cmd === "delta" ? delta : expand
    const previous = required("previous")
    const output = required("output")
    await convert(file, { previous, output })
    console.log(cmd === "delta" ? "Created delta" : "Expanded archive", printable(output))
  } else if (cmd === "apply") {
    if (v.check && v.yes) throw new Error("Choose --check or --yes.")
    function review(plan: ApplyPlan) {
      for (const change of plan.changes) console.error(change.action, printable(change.path))
      for (const path of plan.conflicts) console.error("conflict", printable(path))
    }
    const plan = await applyTask({
      original: required("original"),
      workspace: v.workspace ?? ".",
      file,
      check: v.check,
      async approve(changes) {
        review(changes)
        if (v.yes) return true
        if (!process.stdin.isTTY)
          throw new Error("Review with --check and pass --yes to apply noninteractively.")
        return /^y(es)?$/i.test(await ask("Apply these changes to your working files? [y/N] "))
      },
    })
    if (v.check || plan.conflicts.length) review(plan)
    if (plan.conflicts.length) throw new Error("Conflicting changes. No files written.")
    console.log(v.check ? "Would apply" : "Applied", plan.changes.length, "changes.")
  } else if (cmd === "transcript") {
    console.log(JSON.stringify(redactContext(await context(".", file)), null, 2))
  } else if (cmd === "inspect") {
    console.log(v.json ? JSON.stringify(await inspect(file), null, 2) : await describe(file))
  } else if (cmd === "prompt") {
    process.stdout.write(await prompt(file))
  } else if (cmd === "restore") {
    const result = await restore(file, restoreConfig())
    console.log("Restored", result.repo.head, "in", v.to)
  } else if (cmd === "setup") {
    if (v.install && v.json) throw new Error("Choose --install or --json.")
    const report = await setup(required("in"), v.install ? interactiveSetup : undefined)
    if (!v.install) console.log(v.json ? JSON.stringify(report, null, 2) : formatSetup(report))
    else for (const item of report.installs) console.log(item.status, item.command.join(" "))
  } else if (cmd === "launch") {
    await launch(file, required("in"), agent(), await grant(), allow())
  } else if (cmd === "status" || cmd === "logs" || cmd === "stop") {
    await manageJob(cmd, required("in"), file, v.json)
  } else if (cmd === "restart") {
    if (v.yes && !v.restart) throw new Error("Specify --restart NAME with --yes.")
    const jobs = await restart(file, { destination: required("in"), selectBackground, onStart })
    if (!jobs.length) console.error("No background tasks started.")
  } else if (cmd === "resume") {
    await continueTask(file)
  } else if (cmd === "send") {
    if (v.relay && v.host) throw new Error("Choose either --host IP or --relay HOST:PORT.")
    const dir = file ? undefined : await mkdtemp(join(tmpdir(), "handoff-send-"))
    try {
      const path = file || join(dir!, "task.handoff")
      if (!file) await snapshot(path)
      const host =
        v.host ??
        Object.values(networkInterfaces())
          .flat()
          .find((ip) => ip?.family === "IPv4" && !ip.internal)?.address ??
        "127.0.0.1"
      const live = await send(path, {
        host,
        relay: v.relay,
        reliable: v.reliable,
        onProgress: transferFeedback(),
        seconds: v.seconds ? Number(v.seconds) : undefined,
      })
      process.once("SIGINT", live.close)
      process.once("SIGTERM", live.close)
      console.log(live.code)
      await live.closed
      if (!live.claimed)
        throw new Error("Pairing ended without a recipient. Run handoff send again for a new code.")
      if (v.reliable && !live.confirmed)
        throw new Error("Delivery unconfirmed. Check with the recipient before sending again.")
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true })
    }
  } else if (cmd === "receive") {
    const path = v.output ?? "received.handoff"
    if (v.agent || v.to || v.seed || v.clone || v.grant || v.allow || v.restart || v.setup || v.ready) {
      agent()
      allow()
      required("to")
    }
    const code = file ?? (await ask("Paste pairing code > "))
    const kind = await receivePayload(code, path, { onProgress: transferFeedback() })
    console.error("Received", printable(path))
    if (kind === "sealed")
      console.log("Sealed file saved. Use handoff unseal with your passphrase and --verify for signed files before resuming.")
    else if (kind === "delta")
      console.log("Delta saved. Use handoff expand with --previous and --output before resuming.")
    else if (v.agent) await continueTask(path)
    else console.log(await describe(path))
  } else if (cmd === "relay") {
    if (file) throw new Error("Use handoff relay --host IP --port PORT.")
    const server = await relay(v.host, Number(v.port ?? 7766))
    process.once("SIGINT", server.close)
    process.once("SIGTERM", server.close)
    console.log(`Listening on ${v.host ?? "127.0.0.1"}:${server.port}`)
    await server.closed
  } else if (cmd === "broker") {
    const path = required("grant")
    if (!path.endsWith(".grant")) throw new Error("Choose a private file ending in .grant")
    const live = await broker(file, await json(required("policy")))
    try {
      process.once("SIGINT", live.revoke)
      process.once("SIGTERM", live.revoke)
      const issued = JSON.stringify(live.grant)
      if (windows) {
        const dir = await mkdtemp(join(dirname(path), ".handoff-"))
        try {
          privateAcl(dir, "protect")
          const draft = join(dir, "access.grant")
          await writeFile(draft, issued, { flag: "wx" })
          privateAcl(draft, "verify")
          await link(draft, path)
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      } else await writeFile(path, issued, { flag: "wx", mode: 0o600 })
      console.log(
        `Listening on 127.0.0.1:${live.grant.port} until ${new Date(live.grant.expires).toISOString()}. Stop to revoke.`,
      )
      const commands = createInterface({ input: process.stdin })
      console.error("Commands: usage, revoke SERVICE, quit")
      commands.on("line", (line) => {
        const [action, service] = line.trim().split(/\s+/)
        if (action === "usage") console.log(JSON.stringify(live.usage()))
        else if (action === "revoke" && service)
          console.log(live.revokeService(service) ? "Revoked" : "Unknown or revoked service")
        else if (action === "quit") live.revoke()
      })
      await live.closed
      commands.close()
      if ((await readFile(path, "utf8").catch(() => "")) === issued) await unlink(path)
    } finally {
      live.revoke()
    }
  } else throw new Error(help)
}

main().catch((e) => {
  console.error("handoff:", e.message)
  process.exitCode = 1
})

#!/usr/bin/env node
import { parseArgs } from "node:util"
import { readFile, writeFile, unlink, lstat } from "node:fs/promises"
import {
  capture,
  transcript,
  inspect,
  restore,
  prompt,
  launch,
  broker,
  type Grant,
  type Context,
} from "./index.js"

const help = `Handoff 0.1.0

  handoff capture FILE --context task.json [--workspace DIR] [--base REF] [--include PATH ...]
  handoff transcript LOG --format carbon|codex|claude --goal TEXT [--next TEXT] [--service NAME ...]
  handoff inspect FILE
  handoff prompt FILE
  handoff restore FILE --seed REPO --to NEW_DIR
  handoff broker FILE --policy routes.json --grant access.grant
  handoff launch FILE --in DIR --agent codex|claude [--grant access.grant]

Use a trusted checkout as the seed. Capture includes tracked edits and only
explicitly named untracked files. A grant is a separate, temporary secret.`

async function main() {
  const { positionals, values: v } = parseArgs({
    options: {
      format: { type: "string" },
      goal: { type: "string" },
      next: { type: "string" },
      service: { type: "string", multiple: true },
      context: { type: "string" },
      workspace: { type: "string" },
      base: { type: "string" },
      include: { type: "string", multiple: true },
      seed: { type: "string" },
      to: { type: "string" },
      policy: { type: "string" },
      grant: { type: "string" },
      agent: { type: "string" },
      in: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
  })
  const [cmd, file] = positionals
  if (v.help || !cmd) return console.log(help)
  if (positionals.length !== 2) throw new Error(help)
  function required(key: string) {
    const value = v[key as keyof typeof v]
    if (typeof value !== "string" || !value) throw new Error("Missing --" + key)
    return value
  }
  async function json(path: string) {
    const data = await readFile(path, "utf8")
    try {
      return JSON.parse(data)
    } catch {
      throw new Error("Invalid JSON file")
    }
  }
  if (cmd === "capture") {
    const context: Context = await json(required("context"))
    const result = await capture({
      file,
      workspace: v.workspace ?? ".",
      base: v.base,
      include: v.include,
      context,
    })
    console.log("Captured", result.repo.head, "in", file)
  } else if (cmd === "transcript") {
    const format = required("format")
    if (format !== "carbon" && format !== "codex" && format !== "claude")
      throw new Error("Unknown format")
    const messages = await transcript(format, file)
    console.log(
      JSON.stringify(
        { goal: required("goal"), messages, next: v.next ?? "", services: v.service ?? [] },
        null,
        2,
      ),
    )
  } else if (cmd === "inspect") {
    console.log(JSON.stringify(await inspect(file), null, 2))
  } else if (cmd === "prompt") {
    process.stdout.write(await prompt(file))
  } else if (cmd === "restore") {
    const result = await restore(file, required("seed"), required("to"))
    console.log("Restored", result.repo.head, "in", v.to)
  } else if (cmd === "launch") {
    const agent = required("agent")
    if (agent !== "codex" && agent !== "claude") throw new Error("Choose codex or claude")
    let grant: Grant | undefined
    if (v.grant) {
      const stat = await lstat(v.grant)
      if (!stat.isFile() || stat.mode & 0o077) throw new Error("Use a private grant file (chmod 600)")
      grant = await json(v.grant)
    }
    await launch(file, required("in"), agent, grant)
  } else if (cmd === "broker") {
    const path = required("grant")
    if (!path.endsWith(".grant")) throw new Error("Choose a private file ending in .grant")
    const live = await broker(file, await json(required("policy")))
    try {
      process.once("SIGINT", live.revoke)
      process.once("SIGTERM", live.revoke)
      const issued = JSON.stringify(live.grant)
      await writeFile(path, issued, { flag: "wx", mode: 0o600 })
      console.log(
        `Listening on 127.0.0.1:${live.grant.port} until ${new Date(live.grant.expires).toISOString()}. Stop to revoke.`,
      )
      await live.closed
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

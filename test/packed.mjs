import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { capture, inspect, receive, restart, restore, send } from "@carbonhq_/handoff-sdk"

const cli = fileURLToPath(new URL("./cli.js", import.meta.resolve("@carbonhq_/handoff-sdk")))
const windows = process.platform === "win32"

test("installed SDK and CLI exchange an archive and launch with a private grant", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "handoff 文 & test-"))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const workspace = join(root, "source")
  const destination = join(root, "restored")
  const file = join(root, "work.handoff")
  const received = join(root, "received.handoff")
  const git = (cwd, ...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    ).trim()
  git(root, "init", "-q", "--template=", workspace)
  git(workspace, "config", "core.autocrlf", "true")
  writeFileSync(join(workspace, "unchanged.txt"), "clean\r\n")
  writeFileSync(join(workspace, "tracked"), "base")
  git(workspace, "add", "tracked", "unchanged.txt")
  git(workspace, "commit", "-qm", "base")
  writeFileSync(join(workspace, "tracked"), "local")
  git(workspace, "commit", "-qam", "local")
  writeFileSync(join(workspace, "tracked"), "staged")
  git(workspace, "add", "tracked")
  const binary = Buffer.from([0, 255, 13, 10, 0, 1])
  writeFileSync(join(workspace, "tracked"), binary)
  const extra = join("notes", "文.txt")
  mkdirSync(join(workspace, "notes"))
  writeFileSync(join(workspace, extra), "included")
  const context = { goal: "Keep staged changes", next: "", messages: [], services: ["openai"] }
  await assert.rejects(
    capture({ workspace, file, include: [join("notes", ".env")], context }),
    /non-sensitive/,
  )
  const background = [
    { name: "check", cwd: "notes", agent: "codex", brief: "Check staged changes" },
    { name: "report", command: ["node", "-e", "console.log('report ready')"] },
  ]
  const task = await capture({ workspace, file, base: "HEAD~", include: [extra], context, background })
  assert.equal(task.version, 3)
  assert.ok(!JSON.parse(readFileSync(file)).data.review.working.includes("unchanged.txt"))
  assert.deepEqual(JSON.parse(execFileSync(process.execPath, [cli, "inspect", file, "--json"])), task)
  const sender = await send(file, {})
  t.after(sender.close)
  await receive(sender.code, received)
  await sender.closed
  assert.deepEqual(await inspect(received), task)
  assert.deepEqual(await restore(received, workspace, destination), task)
  assert.deepEqual(readFileSync(join(destination, "tracked")), binary)
  assert.equal(git(destination, "show", ":tracked"), "staged")
  assert.equal(git(destination, "show", "HEAD:tracked"), "local")
  assert.equal(readFileSync(join(destination, extra), "utf8"), "included")

  const agent = windows ? join(root, "node_modules/@openai/codex/bin/codex.js") : join(root, "codex")
  mkdirSync(dirname(agent), { recursive: true })
  if (windows) writeFileSync(join(root, "codex.cmd"), "exit /b 1")
  writeFileSync(
    agent,
    `#!/usr/bin/env node
const fs = require("node:fs")
if (process.env.OPENAI_API_KEY) process.exit(1)
if (process.env.HANDOFF_ACCESS) fs.writeFileSync("prompt", fs.readFileSync(0))
else console.log(fs.readFileSync(0, "utf8").trim())
`,
    { mode: 0o700 },
  )
  const policy = join(root, "policy.json")
  const grant = join(root, "access.grant")
  writeFileSync(
    policy,
    JSON.stringify({
      seconds: 90,
      requests: 1,
      routes: [
        {
          service: "openai",
          origin: "https://example.invalid",
          path: "/v1/responses",
          method: "POST",
          secret: "OPENAI_API_KEY",
          auth: "bearer",
        },
      ],
    }),
  )
  const env = { ...process.env, OPENAI_API_KEY: "synthetic", PATH: root + delimiter + process.env.PATH }
  if (windows) delete env.Path
  const previous = process.env.PATH
  process.env.PATH = env.PATH
  try {
    const jobs = await restart(received, {
      destination,
      selectBackground: () => ["check", "report"],
    })
    t.after(() => rmSync(dirname(jobs[0].log), { recursive: true, force: true, maxRetries: 5 }))
    for (const [i, expected] of [background[0].brief, "report ready"].entries()) {
      await t.waitFor(() => readFileSync(jobs[i].log, "utf8").trim() === expected, { timeout: 10000 })
    }
  } finally {
    process.env.PATH = previous
  }
  const broker = spawn(
    process.execPath,
    [cli, "broker", received, "--policy", policy, "--grant", grant],
    {
      env,
      stdio: ["pipe", "pipe", "inherit"],
    },
  )
  t.after(() => broker.kill())
  const closed = once(broker, "close")
  try {
    const message = await Promise.race([once(broker.stdout, "data"), closed])
    assert.match(String(message[0]), /Listening/)
    execFileSync(
      process.execPath,
      [cli, "launch", received, "--in", destination, "--agent", "codex", "--grant", grant],
      { env },
    )
    assert.match(readFileSync(join(destination, "prompt"), "utf8"), /Keep staged changes/)
    if (windows) {
      const publicFile = join(root, "public.grant")
      writeFileSync(publicFile, "{}")
      execFileSync("icacls.exe", [publicFile, "/grant", "*S-1-1-0:R"])
      assert.throws(
        () =>
          execFileSync(
            process.execPath,
            [cli, "launch", received, "--in", destination, "--agent", "codex", "--grant", publicFile],
            { env, stdio: "pipe" },
          ),
        /private Windows permissions/,
      )
    }
  } finally {
    broker.stdin.end("quit\n")
    await closed
  }
  assert.ok(!existsSync(grant))
})

test("installed CLI creates a brief, finds a seed and brings work back", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "handoff roundtrip 文-"))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const source = join(root, "source")
  const restored = join(root, "restored")
  const original = join(root, "original.handoff")
  const result = join(root, "result.handoff")
  const log = join(root, "events.jsonl")
  const run = (cwd, ...args) =>
    execFileSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", stdio: "pipe" })
  const git = (...args) =>
    execFileSync("git", [
      "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
      "-c", "core.autocrlf=false", "-c", "core.hooksPath=/dev/null", ...args,
    ], { cwd: source, encoding: "utf8" })
  mkdirSync(source)
  git("init", "--template=", "-q")
  writeFileSync(join(source, "module"), "base")
  git("add", "module")
  git("commit", "-qm", "base")
  writeFileSync(join(source, "module"), "staged")
  git("add", "module")
  writeFileSync(join(source, "module"), "work")
  writeFileSync(log, [
    { payload: { type: "user_message", text: "Fix retries. Keep the public API." } },
    { payload: { type: "assistant_text", text: "Tests passed. Next: handle a timeout." } },
  ].map(row => JSON.stringify(row)).join("\n"))
  run(source, "capture", original, "--session", log, "--format", "carbon", "--brief")
  assert.match(run(root, "prompt", original), /Test results/)
  run(root, "restore", original, "--to", restored)
  writeFileSync(join(restored, "module"), "done")
  run(restored, "return", result, "--original", original)
  run(source, "apply", result, "--original", original, "--check")
  assert.equal(readFileSync(join(source, "module"), "utf8"), "work")
  run(source, "apply", result, "--original", original, "--yes")
  assert.equal(readFileSync(join(source, "module"), "utf8"), "done")
  assert.equal(git("show", ":module"), "staged")
})

test("installed CLI ships integration instructions, policy and documentation", (t) => {
  const root = mkdtempSync(join(tmpdir(), "handoff packed integrations-"))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const home = join(root, "home")
  mkdirSync(home)
  execFileSync(process.execPath, [cli, "integrate", "codex", "carbon", "claude"], {
    cwd: root,
    env: { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot },
  })
  assert.match(readFileSync(join(root, ".agents/skills/handoff/SKILL.md"), "utf8"), /name: handoff/)
  assert.match(readFileSync(join(root, ".agents/skills/handoff/agents/openai.yaml"), "utf8"),
    /allow_implicit_invocation: false/)
  assert.match(readFileSync(join(root, ".claude/commands/handoff.md"), "utf8"), /\$ARGUMENTS/)
  assert.match(readFileSync(join(dirname(cli), "../docs/integrations.md"), "utf8"), /handoff integrate/)
})

test("installed tools deliver a signed incremental handoff and prepare its checkout", async (t) => {
  const { keygen, seal, unseal } = await import("@carbonhq_/handoff-sdk")
  const root = mkdtempSync(join(tmpdir(), "handoff delivery 文-"))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const run = (...args) =>
    execFileSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8", stdio: "pipe" })
  const git = (...args) =>
    execFileSync("git", [
      "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
      "-c", "core.autocrlf=false", "-c", "core.hooksPath=/dev/null", ...args,
    ], { cwd: root, stdio: "pipe" })
  const previous = join(root, "first.handoff")
  const current = join(root, "next.handoff")
  const patch = join(root, "changes.delta")
  const sealed = join(root, "signed.sealed")
  const key = join(root, "sender")
  const delivered = join(root, "received")
  const expanded = join(root, "expanded.handoff")
  const restored = join(root, "checkout")
  git("init", "--template=", "-q")
  writeFileSync(join(root, "package.json"), '{"private":true}')
  writeFileSync(join(root, "env.example"), "HANDOFF_PACKED_TEST_REQUIRED=\n")
  writeFileSync(join(root, "message"), "base")
  git("add", "message", "package.json", "env.example")
  git("commit", "-qm", "base")
  const context = { goal: "Continue the signed task", next: "", messages: [], services: [] }
  await capture({ workspace: root, file: previous, context })
  writeFileSync(join(root, "message"), "new state")
  await capture({ workspace: root, file: current, context })
  run("delta", current, "--previous", previous, "--output", patch)
  await keygen(key)
  const passphrase = "synthetic test phrase"
  await seal(patch, sealed, { passphrase, sign: key })
  const live = await send(sealed, { reliable: true, seconds: 30 })
  t.after(live.close)
  const receiver = spawn(process.execPath, [
    cli, "receive", "--output", delivered, "--agent", "codex", "--to", restored, "--yes",
  ], { cwd: root })
  const closed = once(receiver, "close")
  let output = ""
  for (const stream of [receiver.stdout, receiver.stderr])
    stream.on("data", (chunk) => { output += chunk })
  receiver.stdin.end(live.code + "\n")
  const [code] = await closed
  assert.equal(code, 0, output)
  assert.match(output, /unseal/)
  assert.ok(!output.includes(live.code))
  assert.ok(!existsSync(restored))
  await live.closed
  assert.equal(live.confirmed, true)
  assert.deepEqual(readFileSync(delivered), readFileSync(sealed))
  const opened = join(root, "opened.delta")
  await unseal(delivered, opened, { passphrase, verify: key + ".pub" })
  run("expand", opened, "--previous", previous, "--output", expanded)
  assert.deepEqual(readFileSync(expanded), readFileSync(current))
  run("restore", expanded, "--seed", root, "--to", restored)
  assert.equal(readFileSync(join(restored, "message"), "utf8"), "new state")
  const report = JSON.parse(run("setup", "--in", restored, "--json"))
  assert.ok(report.missingEnv.includes("HANDOFF_PACKED_TEST_REQUIRED"))
  assert.deepEqual(JSON.parse(run("status", "--in", restored, "--json")), [])
})

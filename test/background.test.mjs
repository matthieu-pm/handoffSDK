import test from "node:test"
import assert from "node:assert/strict"
import { execFile, execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { promisify } from "node:util"
import { setTimeout as delay } from "node:timers/promises"
import {
  capture,
  inspect,
  describe,
  send,
  receive,
  restore,
  restart,
  resume,
  prompt,
} from "../dist/index.js"

const context = { goal: "Fix retry", messages: [], next: "Verify", services: [] }
const command = { name: "check", cwd: "app", command: ["node", "check.cjs", "$(touch injected)"] }
const claude = { name: "review", agent: "claude", brief: "Check retry logic.\nReport failures." }
const codex = { name: "tests", agent: "codex", brief: "Write more tests." }
const background = [command, claude, codex]
const cli = resolve("dist/cli.js")

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "handoff-background-"))
  const workspace = join(root, "source")
  const destination = join(root, "restored")
  const file = join(root, "task.handoff")
  const starts = []
  const onStart = (job) => starts.push(job)
  t.after(() => {
    rmSync(root, { force: true, recursive: true })
    for (const { log } of starts) rmSync(dirname(log), { force: true, recursive: true })
  })
  mkdirSync(join(workspace, "app"), { recursive: true })
  writeFileSync(
    join(workspace, "app/check.cjs"),
    `
    console.log("job output")
    require("fs").writeFileSync("result", JSON.stringify([process.argv[2], process.env.HANDOFF_ACCESS]))
  `,
  )
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "user.name=Test",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: workspace },
    )
  git("init", "--template=", "-q")
  git("add", "app")
  git("commit", "-qm", "base")
  const env = { ...process.env, PATH: root + ":" + process.env.PATH, HANDOFF_ACCESS: "private" }
  for (const agent of ["codex", "claude"])
    writeFileSync(
      join(root, agent),
      `#!/bin/sh
echo "${agent} $*"
cat > ${agent}.txt
`,
      { mode: 0o700 },
    )
  const run = (...args) =>
    execFileSync(process.execPath, [cli, ...args], { env, encoding: "utf8", stdio: "pipe" })
  return {
    root,
    workspace,
    file,
    destination,
    starts,
    onStart,
    run,
    env,
    options: { workspace, file, context, background },
  }
}

async function until(path, expected) {
  for (let n = 0; n < 150; n++) {
    if (existsSync(path) && readFileSync(path, "utf8").includes(expected)) return
    await delay(20)
  }
  assert.fail(`Missing ${expected} in ${path}`)
}

test("v3 transfers exact reviewed tasks without injecting them into the main prompt or running on restore", async (t) => {
  const { root, file, workspace, destination, options } = fixture(t)
  const task = await capture(options)
  assert.equal(task.version, 3)
  assert.deepEqual(
    task.background,
    background.map((job) => ({ cwd: ".", ...job })),
  )
  assert.match(await describe(file), /Check retry logic/)
  assert.doesNotMatch(await prompt(file), /Check retry logic/)
  const live = await send(file, {})
  t.after(() => live.close())
  const out = join(root, "received")
  await receive(live.code, out)
  assert.deepEqual(await inspect(out), task)
  assert.deepEqual(await restore(out, workspace, destination), task)
  assert(!existsSync(join(destination, "app/result")))
  const archive = JSON.parse(readFileSync(file))
  archive.data.manifest.background[0].args[1] = "changed"
  writeFileSync(file, JSON.stringify(archive))
  await assert.rejects(inspect(file), /checksum/i)
  archive.data.manifest.background[0].args = ["echo", "sk-" + "x".repeat(26)]
  archive.sha256 = createHash("sha256").update(JSON.stringify(archive.data)).digest("hex")
  writeFileSync(file, JSON.stringify(archive))
  await assert.rejects(send(file, {}), /credential/i)
  await assert.rejects(inspect(file), /credential/i)
})

test("restart launches selected tasks with literal arguments, local env and private logs", async (t) => {
  const { file, workspace, destination, starts, onStart, options } = fixture(t)
  await capture(options)
  await restore(file, workspace, destination)
  const jobs = await restart(file, {
    destination,
    onStart,
    selectBackground(list) {
      list[0].command[1] = "different"
      return ["check"]
    },
  })
  assert.deepEqual(starts, jobs)
  assert.equal(jobs.length, 1)
  assert(jobs[0].pid > 0)
  await until(join(destination, "app/result"), '["$(touch injected)",null]')
  assert(!existsSync(join(destination, "app/injected")))
  assert(!existsSync(join(destination, "claude.txt")))
  assert.equal(statSync(jobs[0].log).mode & 0o777, 0o600)
  await until(jobs[0].log, "job output")
})

test("resume reviews, selects and launches a brief before the foreground agent", async (t) => {
  const { file, workspace, destination, onStart, starts, options, env } = fixture(t)
  const old = process.env.PATH
  process.env.PATH = env.PATH
  t.after(() => {
    process.env.PATH = old
  })
  await capture(options)
  const config = { seed: workspace, destination, agent: "codex", onStart }
  await assert.rejects(
    resume(file, { ...config, approve: () => false, selectBackground: () => assert.fail() }),
    /cancelled/,
  )
  assert(!existsSync(destination))
  await resume(file, {
    ...config,
    approve(review, manifest) {
      assert.match(review, /Check retry logic/)
      manifest.background[1].brief = "tamper"
      return true
    },
    selectBackground: () => ["review"],
  })
  assert.equal(starts.length, 1)
  await until(join(destination, "claude.txt"), claude.brief)
  await until(starts[0].log, "claude -p")
  const input = readFileSync(join(destination, "codex.txt"), "utf8")
  assert(input.includes(starts[0].log))
  assert(!input.includes(codex.brief))
  assert(!existsSync(join(destination, "app/result")))
})

test("CLI --yes alone starts no jobs and explicit standalone restart dispatches a Codex brief", async (t) => {
  const { file, root, workspace, destination, run, env, starts } = fixture(t)
  writeFileSync(join(root, "tasks.json"), JSON.stringify(background))
  run(
    "capture",
    file,
    "--workspace",
    workspace,
    "--context",
    "examples/task.json",
    "--background",
    join(root, "tasks.json"),
  )
  assert.equal(JSON.parse(run("inspect", file, "--json")).background.length, 3)
  run("resume", file, "--seed", workspace, "--to", destination, "--agent", "claude", "--yes")
  assert(!existsSync(join(destination, "codex.txt")))
  assert(!existsSync(join(destination, "app/result")))
  assert.throws(() => run("restart", file, "--in", destination, "--yes"), /Specify --restart/)
  const result = spawnSync(
    process.execPath,
    [cli, "restart", file, "--in", destination, "--restart", "tests", "--yes"],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  )
  assert.equal(result.status, 0, result.stderr.toString())
  const log = result.stderr.toString().match(/Log: (.*)/)[1]
  starts.push({ log })
  await until(log, "codex exec -")
  await until(join(destination, "codex.txt"), codex.brief)
})

test("rejects malformed or sensitive definitions before export", async (t) => {
  const { options, file } = fixture(t)
  for (const list of [
    [command, command],
    [null],
    [{ ...command, name: "../x" }],
    [{ ...command, cwd: "/tmp" }],
    [{ ...command, cwd: "../tmp" }],
    [{ ...command, command: [] }],
    [{ ...command, command: "true" }],
    [{ ...claude, command: ["true"] }],
    [{ ...command, env: { KEY: "abc" } }],
    [{ ...claude, agent: "command" }],
    [{ ...claude, agent: "shell" }],
    [{ ...codex, brief: "" }],
    [{ ...command, command: ["a\0b"] }],
    [{ ...command, command: ["a", "--token", "abc"] }],
    [{ ...codex, brief: "sk-" + "x".repeat(25) }],
    [{ ...codex, brief: "x".repeat(65536) }],
  ]) {
    await assert.rejects(capture({ ...options, background: list }))
    assert(!existsSync(file))
  }
})

test("rejects duplicate or unknown selections, escaping directories, and missing programs", async (t) => {
  const { root, workspace, destination, file, options } = fixture(t)
  await capture({
    ...options,
    background: [command, { name: "bad", command: ["missing-handoff-program"] }],
  })
  await restore(file, workspace, destination)
  const start = (...names) => restart(file, { destination, selectBackground: () => names })
  await assert.rejects(start("check", "other"), /Unknown/)
  await assert.rejects(start("check", "check"), /distinct/)
  await assert.rejects(start("bad"), /Failed to start bad/)
  rmSync(join(destination, "app"), { recursive: true })
  symlinkSync(root, join(destination, "app"))
  await assert.rejects(start("check"), /unsafe/)
  assert(!existsSync(join(root, "result")))
})

test("receive launches a selected server that serves requests after the CLI exits", async (t) => {
  const { root, workspace, file, options, destination, env, starts } = fixture(t)
  writeFileSync(
    join(workspace, "app/server.cjs"),
    `
    const server = require("node:http").createServer((req, res) => {
      res.end("restored")
      server.close()
    })
    server.listen(0, "127.0.0.1", () => console.log(server.address().port))
    setTimeout(() => process.exit(1), 10000).unref()
  `,
  )
  await capture({
    ...options,
    include: ["app/server.cjs"],
    background: [{ name: "web", cwd: "app", command: ["node", "server.cjs"] }, codex],
  })
  const live = await send(file, {})
  t.after(() => live.close())
  const { stderr } = await promisify(execFile)(
    process.execPath,
    [
      cli,
      "receive",
      live.code,
      "--output",
      join(root, "received"),
      "--seed",
      workspace,
      "--to",
      destination,
      "--agent",
      "claude",
      "--restart",
      "web",
      "--yes",
    ],
    { env },
  )
  const log = stderr.match(/Log: (.*)/)[1]
  starts.push({ log })
  await until(log, "\n")
  const port = Number(readFileSync(log, "utf8"))
  const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) })
  assert.equal(await response.text(), "restored")
  assert(!existsSync(join(destination, "codex.txt")))
  assert(readFileSync(join(destination, "claude.txt"), "utf8").includes(log))
})

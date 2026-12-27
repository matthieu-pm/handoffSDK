import assert from "node:assert/strict"
import { ChildProcess, execFile, execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import test from "node:test"
import { promisify } from "node:util"
import { capture, restore, resume, send } from "../dist/index.js"

const cli = resolve("dist/cli.js")
const clone = "https://example.invalid/team/project.git"

function git(cwd, ...args) {
  return execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=/dev/null", ...args,
  ], { cwd, encoding: "utf8" }).trim()
}

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "handoff seed 文-"))
  const nearby = join(root, "nearby")
  const inbox = join(nearby, "inbox")
  const workspace = join(root, "sender", "project")
  const file = join(inbox, "task.handoff")
  const destination = join(nearby, "restored")
  const cwd = process.cwd()
  t.after(() => {
    process.chdir(cwd)
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  mkdirSync(inbox, { recursive: true })
  process.chdir(inbox)
  git(root, "init", "-q", "--template=", workspace)
  writeFileSync(join(workspace, "tracked"), "base")
  git(workspace, "add", "tracked")
  git(workspace, "commit", "-qm", "base")
  writeFileSync(join(workspace, "tracked"), "working")
  const context = { goal: "Review https://sender.invalid/archive.git", next: "", messages: [], services: [] }
  const task = await capture({ workspace, file, context })
  const copy = (path) => {
    git(root, "clone", "-q", "--no-local", "--template=", workspace, path)
    return path
  }
  return { root, nearby, inbox, workspace, file, destination, task, copy }
}

test("current checkout wins from a subdirectory, unless an explicit seed was supplied", async (t) => {
  const { file, destination, nearby, copy, task } = await fixture(t)
  const repo = copy(join(nearby, "current"))
  copy(join(nearby, "other"))
  mkdirSync(join(repo, "nested"))
  process.chdir(join(repo, "nested"))
  const options = { destination, clone, approveClone: assert.fail }
  await assert.rejects(restore(file, { ...options, seed: "missing" }), /--seed/)
  assert.deepEqual(await restore(file, options), task)
  assert.equal(readFileSync(join(destination, "tracked"), "utf8"), "working")
})

test("discovers a sibling worktree containing the exact base and ignores unrelated repositories", async (t) => {
  const { nearby, workspace, file, destination, task } = await fixture(t)
  git(nearby, "init", "-q", "--template=", "other")
  git(workspace, "worktree", "add", "-q", "--detach", join(nearby, "linked"))
  assert.deepEqual(await restore(file, undefined, destination), task)
  assert.equal(git(destination, "rev-parse", "HEAD"), task.repo.head)
})

test("discovery cannot fetch a missing commit from a partial checkout's configured remote", async (t) => {
  const { nearby, workspace, file, destination, task } = await fixture(t)
  const partial = join(nearby, "partial")
  git(nearby, "init", "-q", "--template=", partial)
  git(partial, "remote", "add", "origin", workspace)
  git(partial, "config", "remote.origin.promisor", "true")
  await assert.rejects(restore(file, destination), new RegExp(task.repo.base + ".*--seed"))
  assert.equal(git(partial, "count-objects", "-v").match(/^in-pack: (\d+)/m)[1], "0")
  assert.ok(!existsSync(destination))
})

test("ambiguity never chooses or clones, and explicit seeds still work", async (t) => {
  const { file, nearby, inbox, destination, copy, task } = await fixture(t)
  const seed = copy(join(inbox, "one"))
  copy(join(nearby, "two"))
  const options = { destination, clone, approveClone: assert.fail }
  await assert.rejects(restore(file, options), /Multiple.*--seed/)
  assert.ok(!existsSync(destination))
  assert.deepEqual(await restore(file, { ...options, seed }), task)
  assert.deepEqual(await restore(file, seed, destination + "2"), task)
})

test("does not recurse, follow directory links or select from a truncated directory", async (t) => {
  const { file, nearby, workspace, destination, copy, task } = await fixture(t)
  copy(join(nearby, "nested", "project"))
  symlinkSync(workspace, join(nearby, "link"), "junction")
  await assert.rejects(restore(file, destination), new RegExp(task.repo.base + ".*--seed.*--clone"))
  copy(join(nearby, "visible"))
  for (let i = 0; i < 128; i++) writeFileSync(join(nearby, String(i)), "")
  await assert.rejects(restore(file, destination), /--seed/)
  assert.ok(!existsSync(destination))
})

test("clone requires a clean receiver HTTPS URL and affirmative consent", async (t) => {
  const { file, destination } = await fixture(t)
  const options = { destination, approveClone: assert.fail }
  await assert.rejects(restore(file, options), /--seed.*--clone/)
  for (const url of [
    "ext::command", "file:///repo", "ssh://example.invalid/repo", "http://example.invalid",
    "--upload-pack=foo", "https://user:secret@example.invalid/repo", clone + "?token=secret",
    clone + "#foo", "https://host\\other", "https:///host", clone + "\n",
  ]) {
    await assert.rejects(restore(file, { ...options, clone: url }), /HTTPS repository URL/)
  }
  await assert.rejects(restore(file, { destination, clone }), /not approved/)
  await assert.rejects(restore(file, { destination, clone, approveClone: (url) => {
    assert.equal(url, clone)
    return false
  } }), /not approved/)
  await assert.rejects(resume(file, {
    ...options, clone, agent: "codex", approve: () => false,
  }), /cancelled before restore/)
  const run = (...args) => spawnSync(process.execPath, [cli, "restore", file, "--to", destination, ...args], {
    input: "", encoding: "utf8",
  })
  assert.match(run("--clone", clone).stderr, /--yes/)
  assert.match(run("--clone", "ext::command", "--yes").stderr, /HTTPS repository URL/)
  assert.ok(!existsSync(destination))
})

test("temporary clone is isolated, checked and removed on success and failures", async (t) => {
  const { root, workspace, file, destination, task } = await fixture(t)
  const empty = join(root, "empty")
  git(root, "init", "-q", "--template=", empty)
  const spawn = ChildProcess.prototype.spawn
  const calls = []
  let source = empty
  t.mock.method(ChildProcess.prototype, "spawn", function (options) {
    if (options.args.includes("clone")) {
      calls.push({ ...options, args: [...options.args] })
      // Substitute a local transport only at the subprocess boundary.
      options.args[options.args.indexOf(clone)] = source
      options.envPairs = options.envPairs.map((pair) =>
        pair.startsWith("GIT_ALLOW_PROTOCOL=") ? "GIT_ALLOW_PROTOCOL=file" : pair,
      )
    }
    return spawn.call(this, options)
  })
  const config = { destination, clone, approveClone: async (url) => url === clone }
  await assert.rejects(restore(file, config), /missing base commit/)
  source = join(root, "missing")
  await assert.rejects(restore(file, config), /HTTPS clone failed/)
  source = workspace
  await assert.rejects(restore(file, { ...config, destination: dirname(file) }), /already exists/)
  assert.deepEqual(await restore(file, config), task)
  assert.equal(calls.length, 4)
  for (const { cwd, args, envPairs } of calls) {
    assert.deepEqual(args.slice(-3), ["--", clone, "seed"])
    assert.ok(args.includes("http.followRedirects=false"))
    assert.ok(envPairs.includes("GIT_ALLOW_PROTOCOL=https"))
    assert.ok(envPairs.includes("GIT_TERMINAL_PROMPT=0"))
    assert.ok(!existsSync(cwd))
  }
  assert.equal(git(destination, "remote"), "")
  assert.equal(git(destination, "show", "HEAD:tracked"), "base")
})

test("restore, resume and receive CLIs can use a checkout beside the original archive", async (t) => {
  const { root, inbox, copy, file, destination } = await fixture(t)
  copy(join(inbox, "project"))
  const cwd = join(root, "receiver", "cwd")
  mkdirSync(cwd, { recursive: true })
  const windows = process.platform === "win32"
  const agent = windows ? join(root, "node_modules/@openai/codex/bin/codex.js") : join(root, "codex")
  mkdirSync(dirname(agent), { recursive: true })
  if (windows) writeFileSync(join(root, "codex.cmd"), "exit /b 1")
  writeFileSync(agent, '#!/usr/bin/env node\nrequire("node:fs").writeFileSync("prompt", require("node:fs").readFileSync(0))\n', { mode: 0o700 })
  const env = { ...process.env, PATH: root + delimiter + process.env.PATH }
  if (windows) delete env.Path
  const run = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { cwd, env })
  await run("restore", file, "--to", destination)
  assert.equal(readFileSync(join(destination, "tracked"), "utf8"), "working")
  const agentArgs = ["--agent", "codex", "--yes"]
  const resumed = join(root, "outputs", "resumed")
  mkdirSync(dirname(resumed))
  await run("resume", file, "--to", resumed, ...agentArgs)
  const sender = await send(file, { host: "127.0.0.1" })
  t.after(sender.close)
  await run("receive", sender.code, "--output", join(inbox, "received.handoff"), "--to", join(cwd, "received"), ...agentArgs)
  for (const path of [resumed, join(cwd, "received")])
    assert.match(readFileSync(join(path, "prompt"), "utf8"), /Review https/)
})

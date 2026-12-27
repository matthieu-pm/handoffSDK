import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { applyTask, capture, restore, returnTask } from "../dist/index.js"

const cli = resolve("dist/cli.js")
const git = (cwd, ...args) =>
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  )
const text = (dir, path) => readFileSync(join(dir, path), "utf8")
const initial = "start\n2\n3\n4\n5\n6\nend\n"

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "handoff roundtrip-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const workspace = join(dir, "source")
  const remote = join(dir, "restored")
  const original = join(dir, "original.handoff")
  const file = join(dir, "return.handoff")
  git(dir, "init", "-q", "--template=", workspace)
  writeFileSync(join(workspace, "main"), "old")
  writeFileSync(join(workspace, "a"), "old")
  git(workspace, "add", ".")
  git(workspace, "commit", "-qm", "base")
  writeFileSync(join(workspace, "main"), "staged")
  git(workspace, "add", "main")
  writeFileSync(join(workspace, "main"), initial)
  writeFileSync(join(workspace, "extra"), "untracked")
  await capture({
    workspace,
    file: original,
    include: ["extra"],
    context: { goal: "Complete work", next: "", messages: [], services: [] },
  })
  await restore(original, workspace, remote)
  return { dir, remote, workspace, original, file, options: { workspace, original, file } }
}

test("applies only the returned delta over local changes and leaves staging intact", async (t) => {
  const { workspace, remote, options } = await setup(t)
  writeFileSync(join(remote, "main"), initial.replace("end", "remote"))
  git(remote, "commit", "-qam", "finish")
  rmSync(join(remote, "extra"))
  mkdirSync(join(remote, "data"))
  const binary = Buffer.from([0, 1, 0, 255])
  writeFileSync(join(remote, "data/new 文"), binary)
  await returnTask({ ...options, workspace: remote, include: ["data/new 文"] })
  writeFileSync(join(workspace, "main"), initial.replace("start", "local"))
  const index = readFileSync(join(workspace, ".git/index"))
  const head = git(workspace, "rev-parse", "HEAD")
  const preview = await applyTask({ ...options, check: true })
  assert.deepEqual(preview.conflicts, [])
  assert.equal(preview.changes.length, 3)
  assert.equal(existsSync(join(workspace, "extra")), true)
  assert.deepEqual(await applyTask(options), preview)
  assert.equal(text(workspace, "main"), "local\n2\n3\n4\n5\n6\nremote\n")
  assert.equal(existsSync(join(workspace, "extra")), false)
  assert.deepEqual(readFileSync(join(workspace, "data/new 文")), binary)
  assert.deepEqual(readFileSync(join(workspace, ".git/index")), index)
  assert.equal(git(workspace, "rev-parse", "HEAD"), head)
  assert.deepEqual(await applyTask(options), { changes: [], conflicts: [] })
})

test("CLI conflicts block all writes, including earlier clean paths", async (t) => {
  const { workspace, remote, file, original } = await setup(t)
  writeFileSync(join(remote, "main"), "theirs")
  writeFileSync(join(remote, "a"), "clean")
  writeFileSync(join(workspace, "main"), "ours")
  execFileSync(process.execPath, [cli, "return", file, "--original", original], { cwd: remote })
  const apply = (flag) =>
    spawnSync(process.execPath, [cli, "apply", file, "--original", original, flag], {
      cwd: workspace,
      encoding: "utf8",
    })
  const blocked = apply("--yes")
  assert.equal(blocked.status, 1)
  assert.match(blocked.stderr, /conflict main/)
  assert.equal(text(workspace, "a"), "old")
  assert.equal(text(workspace, "main"), "ours")
  writeFileSync(join(workspace, "main"), initial)
  assert.equal(apply("--check").status, 0)
  assert.equal(text(workspace, "a"), "old")
  assert.equal(apply("--yes").status, 0)
  assert.equal(text(workspace, "a"), "clean")
  assert.equal(text(workspace, "main"), "theirs")
})

test("rejects mismatched returns and rechecks local edits after approval", async (t) => {
  const { options, remote, workspace } = await setup(t)
  await assert.rejects(applyTask({ ...options, file: options.original }), /does not match/)
  writeFileSync(join(remote, "a"), "clean")
  writeFileSync(join(remote, "main"), "theirs")
  await returnTask({ ...options, workspace: remote })
  await assert.rejects(applyTask({ ...options, approve: () => false }), /cancelled/)
  await assert.rejects(
    applyTask({
      ...options,
      approve() {
        writeFileSync(join(workspace, "main"), "later")
        return true
      },
    }),
    /changed during review/,
  )
  assert.equal(text(workspace, "a"), "old")
  assert.equal(text(workspace, "main"), "later")
})

test("protects new local files, deleted files and symlink ancestors", async (t) => {
  const { options, remote, workspace, dir } = await setup(t)
  mkdirSync(join(remote, "nested"))
  writeFileSync(join(remote, "nested/file"), "added")
  writeFileSync(join(remote, "b"), "added")
  writeFileSync(join(remote, "main"), "remote")
  await returnTask({ ...options, workspace: remote, include: ["nested/file", "b"] })
  rmSync(join(workspace, "main"))
  writeFileSync(join(workspace, "b"), "mine")
  symlinkSync(dir, join(workspace, "nested"), "dir")
  const plan = await applyTask(options)
  assert.deepEqual(plan.conflicts, ["b", "main", "nested/file"])
  assert.equal(existsSync(join(dir, "file")), false)
  assert.equal(text(workspace, "b"), "mine")
})

test("refuses a checkout that switched commits during review", async (t) => {
  const { options, remote, workspace } = await setup(t)
  writeFileSync(join(remote, "main"), "finished")
  await returnTask({ ...options, workspace: remote })
  await assert.rejects(
    applyTask({
      ...options,
      approve() {
        git(workspace, "commit", "-qm", "meanwhile")
        return true
      },
    }),
    /HEAD changed/,
  )
  assert.equal(text(workspace, "main"), initial)
})

test("binary divergence and delete versus edit both block a clean addition", async (t) => {
  const { options, remote, workspace } = await setup(t)
  writeFileSync(join(remote, "main"), Buffer.from([0, 2]))
  writeFileSync(join(workspace, "main"), Buffer.from([0, 3]))
  writeFileSync(join(workspace, "extra"), "keep this edit")
  rmSync(join(remote, "extra"))
  writeFileSync(join(remote, "added"), "incoming")
  await returnTask({ ...options, workspace: remote, include: ["added"] })
  const plan = await applyTask(options)
  assert.deepEqual(plan.conflicts, ["extra", "main"])
  assert.equal(existsSync(join(workspace, "added")), false)
  assert.equal(text(workspace, "extra"), "keep this edit")
  assert.deepEqual(readFileSync(join(workspace, "main")), Buffer.from([0, 3]))
})

for (const [concurrent, title] of [
  ["none", "an interrupted write restores earlier files and removes new directories"],
  ["edit", "rollback preserves concurrent edits and keeps original backups for recovery"],
  ["delete", "rollback preserves concurrent deletions and keeps original backups for recovery"],
]) {
  test(title, async (t) => {
    const { options, remote, workspace } = await setup(t)
    const { default: fs } = await import("node:fs/promises")
    const { syncBuiltinESMExports } = await import("node:module")
    writeFileSync(join(remote, "a"), "updated")
    mkdirSync(join(remote, "added/nested"), { recursive: true })
    writeFileSync(join(remote, "added/nested/file"), "new file")
    writeFileSync(join(remote, "main"), "finished")
    await returnTask({ ...options, workspace: remote, include: ["added/nested/file"] })
    const target = await fs.realpath(join(workspace, "main"))
    const link = fs.link
    let interrupted = false
    const mock = t.mock.method(fs, "link", async (from, to) => {
      if (!interrupted && to === target) {
        interrupted = true
        if (concurrent === "edit") writeFileSync(join(workspace, "a"), "concurrent edit")
        if (concurrent === "delete") rmSync(join(workspace, "a"))
        throw new Error("interrupted write")
      }
      return link(from, to)
    })
    syncBuiltinESMExports()
    try {
      await assert.rejects(
        applyTask(options),
        concurrent === "none" ? /interrupted write/ : /Rollback incomplete/,
      )
    } finally {
      mock.mock.restore()
      syncBuiltinESMExports()
    }
    assert.ok(interrupted)
    if (concurrent === "delete") assert.equal(existsSync(join(workspace, "a")), false)
    else assert.equal(text(workspace, "a"), concurrent === "edit" ? "concurrent edit" : "old")
    const staging = readdirSync(workspace).filter((entry) => entry.startsWith(".handoff-apply-"))
    assert.equal(staging.length, concurrent === "none" ? 0 : 1)
    if (concurrent !== "none") assert.equal(text(join(workspace, staging[0], "originals"), "a"), "old")
    assert.equal(text(workspace, "main"), initial)
    assert.equal(existsSync(join(workspace, "added")), false)
  })
}

test("return never turns an unstaged new file still on disk into a deletion", async (t) => {
  const { dir, workspace, options } = await setup(t)
  const original = join(dir, "staged.handoff")
  const remote = join(dir, "second")
  writeFileSync(join(workspace, "new"), "staged")
  git(workspace, "add", "new")
  await capture({
    workspace,
    file: original,
    context: { goal: "Keep staged work", messages: [], next: "", services: [] },
  })
  await restore(original, workspace, remote)
  git(remote, "reset", "-q", "HEAD", "--", "new")
  writeFileSync(join(remote, "new"), "edited after unstaging")
  const trip = { ...options, workspace: remote, original }
  await assert.rejects(returnTask(trip), /untracked.*--include/i)
  assert.ok(!existsSync(options.file))
  await returnTask({ ...trip, include: ["new"] })
  assert.deepEqual((await applyTask({ ...options, original })).conflicts, [])
  assert.equal(text(workspace, "new"), "edited after unstaging")
  assert.equal(git(workspace, "show", ":new"), "staged")
})

test("apply respects the source CRLF setting when merging non-overlapping edits", async (t) => {
  const { remote, workspace, options } = await setup(t)
  git(workspace, "config", "core.autocrlf", "true")
  writeFileSync(join(workspace, "main"), initial.replace("start", "local").replaceAll("\n", "\r\n"))
  writeFileSync(join(remote, "main"), initial.replace("end", "remote"))
  await returnTask({ ...options, workspace: remote })
  assert.deepEqual((await applyTask(options)).conflicts, [])
  assert.equal(text(workspace, "main"), "local\r\n2\r\n3\r\n4\r\n5\r\n6\r\nremote\r\n")
})

test("apply treats local case-only renames and renamed ancestors as conflicts", async (t) => {
  const { dir, workspace, options } = await setup(t)
  if (!existsSync(join(workspace, "MAIN"))) return t.skip("Requires case-insensitive storage")
  const original = join(dir, "nested.handoff")
  const remote = join(dir, "second")
  mkdirSync(join(workspace, "lib"))
  writeFileSync(join(workspace, "lib/file"), "nested")
  git(workspace, "add", "lib/file")
  await capture({
    workspace,
    file: original,
    include: ["extra"],
    context: { goal: "Keep renamed work", messages: [], next: "", services: [] },
  })
  await restore(original, workspace, remote)
  for (const path of ["main", "extra", "lib/file"]) rmSync(join(remote, path))
  writeFileSync(join(remote, "a"), "clean")
  await returnTask({ ...options, workspace: remote, original })
  git(workspace, "mv", "-f", "main", "MAIN")
  const { rename } = await import("node:fs/promises")
  for (const name of ["extra", "lib"])
    await rename(join(workspace, name), join(workspace, name.toUpperCase()))
  const plan = await applyTask({ ...options, original })
  assert.deepEqual(plan.conflicts, ["extra", "lib/file", "main"])
  assert.equal(text(workspace, "a"), "old")
  assert.equal(text(workspace, "MAIN"), initial)
  assert.equal(text(workspace, "EXTRA"), "untracked")
  assert.equal(text(workspace, "LIB/file"), "nested")
})

test("apply handles clean CRLF deletions and local LF files under autocrlf", async (t) => {
  const { dir, workspace, options } = await setup(t)
  const original = join(dir, "eol.handoff")
  const remote = join(dir, "second")
  git(workspace, "config", "core.autocrlf", "true")
  writeFileSync(join(workspace, "a"), "clean\r\n")
  git(workspace, "commit", "-qam", "new base")
  await capture({
    workspace,
    file: original,
    context: { goal: "Keep line endings", messages: [], next: "", services: [] },
  })
  await restore(original, workspace, remote)
  rmSync(join(remote, "a"))
  writeFileSync(join(remote, "main"), initial.replace("end", "remote"))
  await returnTask({ ...options, workspace: remote, original })
  assert.deepEqual((await applyTask({ ...options, original })).conflicts, [])
  assert.equal(existsSync(join(workspace, "a")), false)
  assert.equal(text(workspace, "main"), initial.replace("end", "remote"))
})

test("apply respects core.eol for files with a text attribute", async (t) => {
  const { dir, workspace, options } = await setup(t)
  const original = join(dir, "text.handoff")
  const remote = join(dir, "second")
  git(workspace, "config", "core.autocrlf", "false")
  git(workspace, "config", "core.eol", "crlf")
  writeFileSync(join(workspace, ".gitattributes"), "main text\n")
  writeFileSync(join(workspace, "main"), initial.replaceAll("\n", "\r\n"))
  git(workspace, "add", ".gitattributes", "main")
  git(workspace, "commit", "-qm", "explicit line endings")
  await capture({
    workspace,
    file: original,
    context: { goal: "Keep text attributes", messages: [], next: "", services: [] },
  })
  await restore(original, workspace, remote)
  writeFileSync(join(remote, "main"), initial.replace("end", "remote"))
  await returnTask({ ...options, workspace: remote, original })
  assert.deepEqual((await applyTask({ ...options, original })).conflicts, [])
  assert.equal(text(workspace, "main"), initial.replace("end", "remote").replaceAll("\n", "\r\n"))
})

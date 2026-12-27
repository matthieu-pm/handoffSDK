import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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

test("an interrupted write restores earlier files and removes new directories", async (t) => {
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
      throw new Error("interrupted write")
    }
    return link(from, to)
  })
  syncBuiltinESMExports()
  try {
    await assert.rejects(applyTask(options), /interrupted write/)
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
  assert.ok(interrupted)
  assert.equal(text(workspace, "a"), "old")
  assert.equal(text(workspace, "main"), initial)
  assert.equal(existsSync(join(workspace, "added")), false)
})

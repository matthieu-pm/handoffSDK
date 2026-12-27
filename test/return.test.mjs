import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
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
import { join } from "node:path"
import test from "node:test"
import { capture, restore } from "../dist/core.js"
import { returnTask } from "../dist/return.js"
import { receive, send } from "../dist/transfer.js"

function git(cwd, ...args) {
  return execFileSync("git", [
    "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
    "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args,
  ], { cwd, encoding: "utf8" }).trim()
}

async function fixture(t, { include = ["notes/draft one", "keep"], background } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "handoff-return-test-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const source = join(dir, "source")
  const original = join(dir, "original.handoff")
  const workspace = join(dir, "restored")
  const file = join(dir, "return.handoff")
  const dest = join(dir, "received")
  git(dir, "init", "-q", "--template=", source)
  writeFileSync(join(source, "tracked"), "shared")
  git(source, "add", "tracked")
  git(source, "commit", "-qm", "base")
  const base = git(source, "rev-parse", "HEAD")
  writeFileSync(join(source, "tracked"), "original head")
  git(source, "commit", "-qam", "outbound")
  mkdirSync(join(source, "notes"))
  writeFileSync(join(source, "notes/draft one"), "draft")
  writeFileSync(join(source, "keep"), "unchanged")
  const manifest = await capture({
    workspace: source,
    file: original,
    base,
    include,
    context: {
      goal: "private goal",
      messages: [{ role: "user", text: "private conversation" }],
      next: "private instructions",
      services: ["openai"],
    },
    background,
  })
  await restore(original, source, workspace)
  return { dir, source, dest, manifest, options: { original, workspace, file } }
}

test("a v2 return transfers commits, index and work with only the new summary and original checksum", async (t) => {
  const { dir, source, dest, manifest, options } = await fixture(t, {
    background: [{ name: "private-job", command: ["private-command"] }],
  })
  const { original, workspace, file } = options
  const bytes = readFileSync(original)
  git(workspace, "add", "keep")
  git(workspace, "commit", "-qm", "commit selected file")
  writeFileSync(join(workspace, "tracked"), "staged")
  git(workspace, "add", "tracked")
  writeFileSync(join(workspace, "tracked"), "working")
  writeFileSync(join(workspace, "private.grant"), "local grant")
  const index = readFileSync(join(workspace, ".git/index"))
  const next = "Ready for review"
  const result = await returnTask({ ...options, next })
  assert.equal(result.version, 2)
  assert.equal(result.background, undefined)
  assert.deepEqual(result.context, {
    goal: "Return of handoff " + JSON.parse(bytes).sha256,
    messages: [], next, services: [],
  })
  assert.equal(result.repo.base, manifest.repo.head)
  assert.equal(result.repo.head, git(workspace, "rev-parse", "HEAD"))
  assert.deepEqual(readFileSync(original), bytes)
  assert.deepEqual(readFileSync(join(workspace, ".git/index")), index)
  const live = await send(file, { host: "127.0.0.1" })
  t.after(live.close)
  const received = join(dir, "received.handoff")
  await receive(live.code, received)
  await live.closed
  assert.deepEqual(await restore(received, source, dest), result)
  assert.equal(git(dest, "show", "HEAD:keep"), "unchanged")
  assert.equal(git(dest, "show", ":tracked"), "staged")
  assert.equal(readFileSync(join(dest, "tracked"), "utf8"), "working")
  assert.ok(!existsSync(join(dest, "private.grant")))
})

test("only actual selected files and explicit additions travel, even with misleading review metadata", async (t) => {
  const { source, dest, options } = await fixture(t)
  const { original, workspace, file } = options
  const archive = JSON.parse(readFileSync(original))
  archive.data.review.working = "A\0notes/private\0"
  archive.sha256 = createHash("sha256").update(JSON.stringify(archive.data)).digest("hex")
  writeFileSync(original, JSON.stringify(archive))
  writeFileSync(join(workspace, "notes/draft one"), "edited")
  writeFileSync(join(workspace, "notes/private"), "private")
  writeFileSync(join(workspace, "notes/new"), "requested")
  writeFileSync(join(workspace, "other"), "not requested")
  const result = await returnTask({ ...options, include: [join("notes", "new"), "notes/new"] })
  assert.equal(result.context.next, "")
  assert.equal(result.context.goal, "Return of handoff " + archive.sha256)
  await restore(file, source, dest)
  assert.equal(readFileSync(join(dest, "notes/draft one"), "utf8"), "edited")
  assert.equal(readFileSync(join(dest, "keep"), "utf8"), "unchanged")
  assert.equal(readFileSync(join(dest, "notes/new"), "utf8"), "requested")
  assert.equal(git(dest, "ls-files"), "tracked")
  assert.ok(!existsSync(join(dest, "notes/private")))
  assert.ok(!existsSync(join(dest, "other")))
})

test("deletions of selected files and tracked work survive a return without includes", async (t) => {
  const { source, dest, options } = await fixture(t)
  const { workspace, file } = options
  rmSync(join(workspace, "notes"), { recursive: true })
  rmSync(join(workspace, "keep"))
  rmSync(join(workspace, "tracked"))
  writeFileSync(join(workspace, "local"), "private")
  await returnTask(options)
  await restore(file, source, dest)
  assert.equal(git(dest, "show", ":tracked"), "original head")
  for (const name of ["keep", "notes", "tracked", "local"]) assert.ok(!existsSync(join(dest, name)))
})

test("a clean checkout with no selections returns no new untracked files", async (t) => {
  const { options, manifest, source, dest } = await fixture(t, { include: [] })
  writeFileSync(join(options.workspace, "keep"), "local only")
  const result = await returnTask(options)
  assert.deepEqual(result.repo, { ...manifest.repo, base: manifest.repo.head })
  await restore(options.file, source, dest)
  assert.ok(!existsSync(join(dest, "keep")))
})

test("an explicit missing file or an unsafe replacement cannot silently become a deletion", async (t) => {
  const { options } = await fixture(t)
  const path = join(options.workspace, "keep")
  rmSync(path)
  await assert.rejects(returnTask({ ...options, include: ["keep"] }), /existing regular/i)
  mkdirSync(path)
  writeFileSync(join(path, "private"), "local only")
  await assert.rejects(returnTask(options), /regular/i)
  assert.ok(!existsSync(options.file))
})

test("missing and invalid checksums and unrelated checkouts produce no return", async (t) => {
  const { manifest, options } = await fixture(t)
  const { original, workspace, file } = options
  const bytes = readFileSync(original)
  const { data } = JSON.parse(bytes)
  writeFileSync(original, JSON.stringify({ data }))
  await assert.rejects(returnTask(options), /missing|invalid/i)
  writeFileSync(original, JSON.stringify({ sha256: "0".repeat(64), data }))
  await assert.rejects(returnTask(options), /checksum/i)
  writeFileSync(original, bytes)
  git(workspace, "switch", "-q", "--detach", manifest.repo.base)
  git(workspace, "commit", "--allow-empty", "-qm", "diverged")
  await assert.rejects(returnTask(options), /descend|ancestor/i)
  assert.ok(!existsSync(file))
})

test("return requires the checkout root before resolving selected paths", async (t) => {
  const { options } = await fixture(t)
  for (const name of ["notes", ".git"]) {
    const workspace = join(options.workspace, name)
    await assert.rejects(returnTask({ ...options, workspace, include: ["missing"] }), /checkout root/i)
  }
  assert.ok(!existsSync(options.file))
})

test("a clone at the same HEAD must have both original snapshot trees", async (t) => {
  const { dir, source, manifest, options } = await fixture(t)
  const workspace = join(dir, "other")
  git(dir, "clone", "-q", "--no-local", source, workspace)
  assert.equal(git(workspace, "rev-parse", "HEAD"), manifest.repo.head)
  const headTree = git(workspace, "rev-parse", "HEAD^{tree}")
  assert.equal(manifest.repo.index, headTree)
  assert.notEqual(manifest.repo.work, headTree)
  writeFileSync(join(workspace, "keep"), "private to this clone")
  await assert.rejects(returnTask({ ...options, workspace }), /original.*work.*tree/i)

  writeFileSync(join(source, "tracked"), "only staged")
  git(source, "add", "tracked")
  writeFileSync(join(source, "tracked"), "original head")
  const original = join(dir, "staged.handoff")
  const { repo } = await capture({ workspace: source, file: original, context: manifest.context })
  assert.equal(repo.work, headTree)
  assert.notEqual(repo.index, headTree)
  await assert.rejects(returnTask({ ...options, original, workspace }), /original.*index.*tree/i)
  assert.ok(!existsSync(options.file))
})

test("selected and explicit paths cannot cross a symlink, even if its target lacks the file", async (t) => {
  const { dir, options } = await fixture(t)
  const { workspace, file } = options
  const outside = join(dir, "outside")
  mkdirSync(outside)
  writeFileSync(join(outside, "private"), "private")
  const type = process.platform === "win32" ? "junction" : "dir"
  symlinkSync(outside, join(workspace, "alias"), type)
  await assert.rejects(returnTask({ ...options, include: ["alias/private"] }), /symlink/i)
  rmSync(join(workspace, "notes"), { recursive: true })
  symlinkSync(outside, join(workspace, "notes"), type)
  await assert.rejects(returnTask(options), /symlink/i)
  assert.ok(!existsSync(file))
})

test("selected files still pass through capture's credential checks", async (t) => {
  const { options } = await fixture(t)
  writeFileSync(join(options.workspace, "keep"), "Bearer abcdefghijklmnopqrst")
  await assert.rejects(returnTask(options), /credential/i)
  assert.ok(!existsSync(options.file))
})

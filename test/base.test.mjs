import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { capture, restore } from "../dist/index.js"

function git(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
    {
      cwd,
      encoding: "utf8",
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    },
  ).trim()
}

function commit(repo, text) {
  writeFileSync(join(repo, "file"), text)
  git(repo, "add", "file")
  git(repo, "commit", "-qm", text)
  return git(repo, "rev-parse", "HEAD")
}

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), "handoff-base-"))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const seed = join(temp, "seed")
  const workspace = join(temp, "source")
  const dest = join(temp, "restored")
  const file = join(temp, "work.handoff")
  git(temp, "init", "-q", "--template=", "-b", "trunk", seed)
  const shared = commit(seed, "shared")
  git(temp, "clone", "-q", "--no-local", seed, workspace)
  const context = { goal: "Continue the task", messages: [], next: "", services: [] }
  return { temp, seed, workspace, dest, file, shared, options: { workspace, file, context } }
}

test("a diverged upstream takes priority over origin's default and transfers unpushed commits", async (t) => {
  const { seed, workspace, dest, file, options } = fixture(t)
  git(seed, "switch", "-qc", "feature")
  const fork = commit(seed, "feature")
  git(workspace, "fetch", "-q", "origin")
  git(workspace, "switch", "-q", "--track", "origin/feature")
  const head = commit(workspace, "local")
  commit(seed, "remote")
  git(workspace, "fetch", "-q", "origin")
  const manifest = await capture(options)
  assert.equal(manifest.repo.base, fork)
  assert.equal(manifest.repo.head, head)
  assert.deepEqual(await restore(file, seed, dest), manifest)
  assert.equal(git(dest, "show", "HEAD:file"), "local")
})

test("uses origin/HEAD without an upstream, even on detached HEAD", async (t) => {
  const { workspace, shared, file, options } = fixture(t)
  git(workspace, "switch", "-qc", "topic")
  commit(workspace, "local")
  assert.equal((await capture(options)).repo.base, shared)
  git(workspace, "switch", "-q", "--detach")
  assert.equal((await capture({ ...options, file: file + ".second" })).repo.base, shared)
})

test("uses origin/main when origin/HEAD is missing and ignores local lookalikes", async (t) => {
  const { workspace, shared, options } = fixture(t)
  git(workspace, "switch", "-qc", "topic")
  commit(workspace, "local")
  git(workspace, "remote", "set-head", "origin", "-d")
  git(workspace, "update-ref", "refs/remotes/origin/main", shared)
  git(workspace, "branch", "origin/main")
  assert.equal((await capture(options)).repo.base, shared)
})

test("local-only repositories keep HEAD and explicit revisions always win", async (t) => {
  const { workspace, seed, file, options } = fixture(t)
  const first = commit(workspace, "first")
  const head = commit(workspace, "second")
  assert.equal((await capture({ ...options, base: "HEAD" })).repo.base, head)
  assert.equal((await capture({ ...options, file: file + ".ref", base: "HEAD~" })).repo.base, first)
  git(seed, "switch", "-qc", "local", "--track", "trunk")
  const local = commit(seed, "local only")
  assert.equal((await capture({ ...options, file: file + ".local", workspace: seed })).repo.base, local)
})

test("bad explicit refs and non-ancestors never silently fall back", async (t) => {
  const { workspace, seed, file, options } = fixture(t)
  commit(seed, "ahead")
  git(workspace, "fetch", "-q", "origin")
  for (const base of ["unknown", "--help", "^HEAD", "HEAD@{999}", ""]) {
    await assert.rejects(capture({ ...options, base }), /invalid.*--base.*commit/i)
  }
  await assert.rejects(capture({ ...options, base: "origin/trunk" }), /ancestor.*--base/i)
  assert.equal(existsSync(file), false)
})

test("refuses to guess a base for missing or unrelated tracking history", async (t) => {
  const { workspace, file, options } = fixture(t)
  const unrelated = git(workspace, "commit-tree", "HEAD^{tree}", "-m", "unrelated")
  git(workspace, "update-ref", "refs/remotes/origin/trunk", unrelated)
  await assert.rejects(capture(options), /merge base.*git fetch.*--base/i)
  git(workspace, "update-ref", "-d", "refs/remotes/origin/trunk")
  await assert.rejects(capture(options), /upstream.*git fetch.*--base/i)
  assert.equal(existsSync(file), false)
  const { repo } = await capture({ ...options, base: "HEAD" })
  assert.equal(repo.base, repo.head)
})

test("missing base identifies the commit and gives the receiver a recovery path", async (t) => {
  const { workspace, seed, file, dest, options } = fixture(t)
  const head = commit(workspace, "unpublished")
  await capture({ ...options, base: "HEAD" })
  await assert.rejects(restore(file, seed, dest), new RegExp(`base.*${head}.*git fetch.*--base`, "i"))
  assert.equal(existsSync(dest), false)
})

test("diagnoses missing paths, non-repositories, subdirectories, unborn HEAD and bad seeds", async (t) => {
  const { workspace, temp, file, dest, options } = fixture(t)
  for (const dir of [temp, dest]) {
    await assert.rejects(capture({ ...options, workspace: dir }), /git repository.*--workspace/i)
  }
  const sub = join(workspace, "sub")
  mkdirSync(sub)
  await assert.rejects(capture({ ...options, workspace: sub }), /root.*--workspace/i)
  git(temp, "init", "-q", "--template=", dest)
  await assert.rejects(capture({ ...options, workspace: dest }), /HEAD.*git commit/i)
  await capture(options)
  await assert.rejects(restore(file, temp, join(temp, "out")), /git repository.*--seed/i)
})

test("reports busy and unsupported checkouts before writing an archive", async (t) => {
  const { workspace, file, options } = fixture(t)
  for (const [marker, message] of [
    ["index.lock", /index.lock.*wait/i],
    ["MERGE_HEAD", /merge.*git status/i],
    ["rebase-merge", /rebase.*git status/i],
  ]) {
    const path = join(workspace, ".git", marker)
    writeFileSync(path, "")
    await assert.rejects(capture(options), message)
    rmSync(path)
  }
  git(workspace, "sparse-checkout", "init", "--cone")
  await assert.rejects(capture(options), /sparse.*git sparse-checkout disable/i)
  assert.equal(existsSync(file), false)
})

test("explains unsupported repository types and submodules", async (t) => {
  const { temp, workspace, file, options } = fixture(t)
  const bare = join(temp, "bare")
  const sha256 = join(temp, "sha256")
  git(temp, "init", "-q", "--template=", "--bare", bare)
  git(temp, "init", "-q", "--template=", "--object-format=sha256", sha256)
  await assert.rejects(capture({ ...options, workspace: bare }), /working tree.*--workspace/i)
  await assert.rejects(capture({ ...options, workspace: sha256 }), /format.*SHA-1.*--workspace/i)
  writeFileSync(join(workspace, ".gitmodules"), "")
  git(workspace, "add", ".gitmodules")
  await assert.rejects(capture(options), /submodules.*separately.*--workspace/i)
  assert.equal(existsSync(file), false)
})

test("diagnoses unresolved index conflicts without an operation marker", async (t) => {
  const { seed, workspace, shared, file, options } = fixture(t)
  const local = commit(workspace, "local")
  const remote = commit(seed, "remote")
  git(workspace, "fetch", "-q", "origin")
  git(workspace, "read-tree", "-m", shared, local, remote)
  await assert.rejects(capture(options), /unmerged.*git status.*resolve/i)
  assert.equal(existsSync(file), false)
})

test("existing outputs and destinations stay intact", async (t) => {
  const { seed, file, dest, options } = fixture(t)
  await capture(options)
  const saved = readFileSync(file)
  await assert.rejects(capture(options), /output.*already exists.*new/i)
  assert.deepEqual(readFileSync(file), saved)
  mkdirSync(dest)
  await assert.rejects(restore(file, seed, dest), /already exists.*--to/i)
  assert.equal(existsSync(join(dest, ".git")), false)
})

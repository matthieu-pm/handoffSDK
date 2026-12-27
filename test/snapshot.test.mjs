import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { subscribe, unsubscribe } from "node:diagnostics_channel"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"

const dist = resolve(process.env.HANDOFF_DIST ?? "dist")
const sdk = pathToFileURL(join(dist, "index.js")).href
const { capture, restore, inspect } = await import(sdk)
// Keep the machine's own line-ending settings out of the results.
process.env.GIT_CONFIG_NOSYSTEM = "1"
const context = { goal: "Continue", messages: [], next: "", services: [] }

function git(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
    { cwd, encoding: "utf8", env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } },
  ).trim()
}

function fixture(t, name = "source") {
  const temp = mkdtempSync(join(tmpdir(), "handoff-snapshot-"))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const seed = join(temp, "seed")
  const workspace = join(temp, name)
  git(temp, "init", "-q", "--template=", "-b", "main", seed)
  for (const file of ["a", "b", "c"]) writeFileSync(join(seed, file), file + " base\n")
  git(seed, "add", ".")
  git(seed, "commit", "-qm", "base")
  git(temp, "clone", "-q", "--no-local", seed, workspace)
  const file = join(temp, "work.handoff")
  const dest = join(temp, "restored")
  const read = (path) => readFileSync(join(dest, path), "utf8")
  return { temp, seed, workspace, file, dest, read, options: { workspace, file, context } }
}

function objects(dir) {
  return readdirSync(join(dir, ".git/objects"), { recursive: true }).sort()
}

for (const version of [2, 4]) {
  test(`edits hidden by index flags still travel and intent-to-add files stay out (index v${version})`, async (t) => {
    const { workspace, seed, file, dest, read, options } = fixture(t)
    git(workspace, "update-index", "--index-version", String(version))
    git(workspace, "update-index", "--assume-unchanged", "a")
    writeFileSync(join(workspace, "a"), "hidden edit\n")
    writeFileSync(join(workspace, "b"), "plain edit\n")
    await capture(options)
    await restore(file, seed, dest)
    assert.deepEqual([read("a"), read("b"), read("c")], ["hidden edit\n", "plain edit\n", "c base\n"])

    git(workspace, "update-index", "--no-assume-unchanged", "a")
    git(workspace, "update-index", "--skip-worktree", "c")
    writeFileSync(join(workspace, "c"), "skipped edit\n")
    writeFileSync(join(workspace, "private.txt"), "not selected\n")
    git(workspace, "add", "-N", "private.txt")
    await capture({ ...options, file: file + ".2" })
    await restore(file + ".2", seed, dest + ".2")
    assert.equal(readFileSync(join(dest + ".2", "c"), "utf8"), "skipped edit\n")
    assert.ok(!existsSync(join(dest + ".2", "private.txt")))
  })
}

test("same-size edits with a restored modification time are still captured", async (t) => {
  const { workspace, seed, file, dest, read, options } = fixture(t)
  const path = join(workspace, "a")
  const { atime, mtime } = statSync(path)
  writeFileSync(path, "a EDIT\n")
  utimesSync(path, atime, mtime)
  await capture(options)
  await restore(file, seed, dest)
  assert.equal(read("a"), "a EDIT\n")
})

test("capture leaves the source index and object store untouched", async (t) => {
  const { workspace, options } = fixture(t)
  writeFileSync(join(workspace, "a"), "staged\n")
  git(workspace, "add", "a")
  writeFileSync(join(workspace, "a"), "working\n")
  const before = [objects(workspace), readFileSync(join(workspace, ".git/index"))]
  await capture(options)
  assert.deepEqual([objects(workspace), readFileSync(join(workspace, ".git/index"))], before)
})

test("restore copies the base history without other seed branches or stashes", async (t) => {
  const { workspace, seed, file, dest, options } = fixture(t)
  git(seed, "switch", "-qc", "private")
  writeFileSync(join(seed, "a"), "unrelated secret\n")
  git(seed, "commit", "-qam", "private work")
  const hidden = git(seed, "rev-parse", "HEAD")
  git(seed, "switch", "-q", "main")
  writeFileSync(join(workspace, "a"), "edit\n")
  await capture(options)
  await restore(file, seed, dest)
  assert.notEqual(spawnSync("git", ["cat-file", "-e", hidden], { cwd: dest }).status, 0)
  assert.equal(git(dest, "fsck", "--strict", "--no-dangling"), "")
  assert.deepEqual(readdirSync(join(dest, ".git")).filter((name) => name.startsWith("handoff")), [])
  rmSync(seed, { recursive: true })
  assert.equal(git(dest, "show", "HEAD:a"), "a base")
})

test("linked worktrees and awkward paths work from capture through restore", { skip: process.platform === "win32" }, async (t) => {
  for (const name of ['odd:"#name', "line\nbreak"]) {
    const { temp, workspace, seed, options } = fixture(t, name)
    const linked = join(temp, "linked\ntree")
    git(workspace, "worktree", "add", "-q", "--detach", linked)
    for (const [i, dir] of [workspace, linked].entries()) {
      writeFileSync(join(dir, "b"), "edit " + i)
      const file = join(temp, i + ".handoff")
      await capture({ ...options, workspace: dir, file, base: "HEAD" })
      await restore(file, seed, join(temp, "out" + i))
      assert.equal(readFileSync(join(temp, "out" + i, "b"), "utf8"), "edit " + i)
    }
  }
})

test("concurrent handoffs and failures do not disturb each other", async (t) => {
  const { temp, workspace, seed, options } = fixture(t)
  writeFileSync(join(workspace, "a"), "edit\n")
  mkdirSync(join(temp, "taken"))
  const results = await Promise.allSettled(
    Array.from({ length: 12 }, async (_, i) => {
      const file = join(temp, i + ".handoff")
      const manifest = await capture({ ...options, file, base: i % 4 === 3 ? "missing" : undefined })
      assert.deepEqual(await inspect(file), manifest)
      await restore(file, seed, join(temp, i % 4 === 2 ? "taken" : "out" + i))
    }),
  )
  assert.deepEqual(results.map((r) => r.status === "fulfilled"), results.map((_, i) => i % 4 < 2))
})

test("relative archive, workspace, seed and destination paths work from another directory", async (t) => {
  const { temp, workspace, read } = fixture(t)
  writeFileSync(join(workspace, "a"), "edit\n")
  const script = `import { capture, restore } from ${JSON.stringify(sdk)}
    await capture({ workspace: "source", file: "work.handoff", context: ${JSON.stringify(context)} })
    await restore("work.handoff", "seed", "restored")`
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: temp, encoding: "utf8" })
  assert.deepEqual([run.status, run.stderr], [0, ""])
  assert.equal(read("a"), "edit\n")
  assert.deepEqual(readdirSync(temp).sort(), ["restored", "seed", "source", "work.handoff"])
})

test("a warm engine never keeps the caller's process alive", async (t) => {
  const { options } = fixture(t)
  const script = `import { capture } from ${JSON.stringify(sdk)}; await capture(${JSON.stringify(options)})`
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 10000 })
  assert.deepEqual([run.status, run.stderr], [0, ""])
})

test("edits made while capture runs are rejected instead of mixing two states", async (t) => {
  const { workspace, file, options } = fixture(t)
  // Packing starts after the work tree is recorded and before the final consistency check.
  function editDuringPack({ process: child }) {
    child.once("spawn", () => {
      if (child.spawnargs.includes("pack-objects")) writeFileSync(join(workspace, "a"), "changed during capture\n")
    })
  }
  subscribe("child_process", editDuringPack)
  t.after(() => unsubscribe("child_process", editDuringPack))
  await assert.rejects(capture(options), /Workspace changed during capture/)
  assert.equal(readFileSync(join(workspace, "a"), "utf8"), "changed during capture\n")
  assert.ok(!existsSync(file))
})

test("refreshed file stats and a rewritten index do not look like edits", async (t) => {
  const { workspace, options } = fixture(t)
  const touch = setInterval(() => utimesSync(join(workspace, "a"), new Date(), new Date()), 1)
  t.after(() => clearInterval(touch))
  const { repo } = await capture(options)
  assert.equal(repo.work, git(workspace, "rev-parse", "HEAD^{tree}"))
})

test("a shallow seed is rejected without leaving a destination behind", async (t) => {
  const { temp, seed, workspace, file, dest, options } = fixture(t)
  writeFileSync(join(workspace, "a"), "second\n")
  git(workspace, "commit", "-qam", "second")
  git(seed, "fetch", "-q", workspace, "HEAD:refs/heads/next")
  const shallow = join(temp, "shallow")
  git(temp, "clone", "-q", "--depth", "1", "-b", "next", "file://" + seed, shallow)
  await capture({ ...options, base: "HEAD" })
  await assert.rejects(restore(file, shallow, dest), /Check .*seed.* git fsck/)
  assert.ok(!existsSync(dest))
})

const old = 1e9
for (const [name, configure] of Object.entries({
  "default settings": () => {},
  "core.trustctime=false": (dir) => git(dir, "config", "core.trustctime", "false"),
  "core.checkStat=minimal": (dir) => git(dir, "config", "core.checkStat", "minimal"),
})) {
  for (const version of ["2", "4"])
    test(`same-size edits that keep an old modification time travel with ${name} (index v${version})`, async (t) => {
      const { workspace, seed, file, dest, read, options } = fixture(t)
      configure(workspace)
      const path = join(workspace, "a")
      utimesSync(path, old, old)
      // Land the edit in the same second as the refresh, which Git's own comparison cannot see.
      await new Promise((resolve) => setTimeout(resolve, 1010 - (Date.now() % 1000)))
      git(workspace, "update-index", "--index-version", version, "--refresh")
      writeFileSync(path, "a EDIT\n")
      utimesSync(path, old, old)
      await capture(options)
      await restore(file, seed, dest)
      assert.deepEqual([read("a"), read("b")], ["a EDIT\n", "b base\n"])
    })
}

test("Git variables inherited from a hook cannot redirect capture settings", async (t) => {
  const { temp, workspace, seed, file, dest, read, options } = fixture(t)
  const other = join(temp, "other")
  git(temp, "init", "-q", "--template=", other)
  git(other, "config", "core.autocrlf", "input")
  writeFileSync(join(workspace, "a"), "edit\r\n")
  process.env.GIT_DIR = join(other, ".git")
  t.after(() => delete process.env.GIT_DIR)
  await capture(options)
  await restore(file, seed, dest)
  delete process.env.GIT_DIR
  assert.equal(read("a"), "edit\r\n")
})

test("restore rejects a corrupt seed object and never writes to the seed", async (t) => {
  const { workspace, seed, file, dest, options } = fixture(t)
  writeFileSync(join(workspace, "a"), "edit\n")
  await capture(options)
  const before = objects(seed)
  await restore(file, seed, dest)
  assert.deepEqual(objects(seed), before)
  const loose = (name) => {
    const id = git(seed, "rev-parse", "HEAD:" + name)
    return join(seed, ".git/objects", id.slice(0, 2), id.slice(2))
  }
  rmSync(loose("a"), { force: true })
  writeFileSync(loose("a"), readFileSync(loose("b")))
  await assert.rejects(restore(file, seed, dest + ".2"), /seed/)
  assert.ok(!existsSync(dest + ".2"))
})

test("a directory named .gitattributes does not stop capture", async (t) => {
  const { workspace, seed, file, dest, read, options } = fixture(t)
  mkdirSync(join(workspace, ".gitattributes"))
  writeFileSync(join(workspace, "a"), "edit\n")
  await capture(options)
  await restore(file, seed, dest)
  assert.equal(read("a"), "edit\n")
})

test("split-index and upstream-free repositories capture without new files in .git", async (t) => {
  const { workspace, seed, file, dest, read, options } = fixture(t)
  git(workspace, "switch", "-qc", "topic")
  git(workspace, "update-index", "--split-index")
  writeFileSync(join(workspace, "a"), "edit\n")
  const before = readdirSync(join(workspace, ".git")).sort()
  await capture(options)
  assert.deepEqual(readdirSync(join(workspace, ".git")).sort(), before)
  await restore(file, seed, dest)
  assert.equal(read("a"), "edit\n")
})

const crlf = "one\r\ntwo\r\n"
for (const [name, configure] of Object.entries({
  "a tracked attribute": (dir) => writeFileSync(join(dir, ".gitattributes"), "*.txt text\n"),
  "automatic detection": (dir) => writeFileSync(join(dir, ".gitattributes"), "* text=auto\n"),
  "a nested untracked attribute": (dir) => writeFileSync(join(dir, "sub/.gitattributes"), "*.txt eol=lf\n"),
  "repository attributes": (dir) => {
    mkdirSync(join(dir, ".git/info"), { recursive: true })
    writeFileSync(join(dir, ".git/info/attributes"), "*.txt text\n")
  },
  "a deleted tracked attribute": (dir) => {
    writeFileSync(join(dir, ".gitattributes"), "*.txt text\n")
    git(dir, "update-index", "--add", ".gitattributes")
    rmSync(join(dir, ".gitattributes"))
  },
  "a custom attributes file": (dir) => {
    writeFileSync(join(dir, "../attributes"), "*.txt text\n")
    git(dir, "config", "core.attributesFile", join(dir, "../attributes"))
  },
  "core.autocrlf": (dir) => git(dir, "config", "core.autocrlf", "input"),
  "an ident attribute": (dir) => writeFileSync(join(dir, ".gitattributes"), "*.txt ident\n"),
})) {
  for (const version of ["2", "4"])
    test(`files stored before ${name} applied restore cleanly (index v${version})`, async (t) => {
      const { workspace, seed, file, dest, options } = fixture(t)
      mkdirSync(join(workspace, "sub"))
      for (const path of ["root.txt", "sub/nested.txt"]) writeFileSync(join(workspace, path), "$Id: old$" + crlf)
      git(workspace, "add", ".")
      git(workspace, "commit", "-qm", "unnormalised")
      // An old index time keeps every entry clean by file stats alone.
      for (const path of ["root.txt", "sub/nested.txt", "a", "b", "c"]) utimesSync(join(workspace, path), 1e9, 1e9)
      git(workspace, "update-index", "--index-version", version, "--refresh")
      configure(workspace)
      const { repo } = await capture(options)
      const expected = process.env.HANDOFF_BASELINE && (await import(process.env.HANDOFF_BASELINE))
      if (expected) assert.equal(repo.work, (await expected.capture({ ...options, file: file + ".old" })).repo.work)
      await restore(file, seed, dest)
    })
}

test("restore rejects files that do not read back as captured", async (t) => {
  const { workspace, seed, file, dest, options } = fixture(t)
  await capture(options)
  const saved = JSON.parse(readFileSync(file))
  writeFileSync(join(workspace, "a"), "$Id: stale$\n")
  git(workspace, "add", "a")
  writeFileSync(join(workspace, ".gitattributes"), "a ident\n")
  git(workspace, "add", ".gitattributes")
  const { repo } = saved.data.manifest
  repo.work = git(workspace, "write-tree")
  const pack = (revs) =>
    execFileSync("git", ["pack-objects", "-q", "--revs", "--stdout"], { cwd: workspace, input: revs })
  saved.data.pack = pack(`${repo.work}\n^${repo.base}\n^${repo.base}^{tree}\n`).toString("base64")
  saved.sha256 = createHash("sha256").update(JSON.stringify(saved.data)).digest("hex")
  writeFileSync(file, JSON.stringify(saved))
  await assert.rejects(restore(file, seed, dest), /Working files did not match/)
  assert.ok(!existsSync(dest))
})

test("a reader that dies before any data arrives does not stall the writer", { timeout: 20000 }, async (t) => {
  const { pipeGit } = await import(pathToFileURL(join(dist, "git.js")).href)
  const { workspace: dir } = fixture(t)
  const slow = { dir, args: ["-c", "alias.slow=!sleep 1; yes | head -c 5000000", "slow"] }
  const start = performance.now()
  const [, reader] = await pipeGit(slow, { dir, args: ["index-pack", "--unknown-option"] })
  assert.notEqual(reader.code, 0)
  assert.ok(performance.now() - start < 10000)
})

import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { cpus, platform, release, tmpdir } from "node:os"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { capture, send, receive, restore, prompt } from "../dist/index.js"
import { fixture, git, sizes } from "./fixture.mjs"

const runs = 7
const diff = dir => git(dir, "diff", "--binary", "origin/main")
const head = dir => git(dir, "rev-parse", "HEAD")
const index = dir => git(dir, "write-tree")

async function measure(size, round) {
  const root = mkdtempSync(join(tmpdir(), "handoff-bench-"))
  try {
    const task = fixture(root, size)
    const { workspace, seed, file, context } = task
    const base = head(seed).toString().trim()
    const original = { head: head(workspace), index: index(workspace), changes: diff(workspace) }
    const test = task.include[0]
    const patch = join(root, "changes.patch")
    const received = join(root, "received.handoff")
    const dest = join(root, "restored")
    const applied = join(root, "applied")
    assert.equal(git(seed, "ls-files").toString().trim().split("\n").length, size.files)
    assert.ok(!original.head.equals(head(seed)))
    assert.ok(!original.index.equals(index(seed)))

    function check(dir, history) {
      assert.ok(!existsSync(join(dir, ".env")))
      const extra = join(dir, test)
      return {
        tracked: git(dir, "diff", "--binary", base).equals(original.changes),
        commit: head(dir).equals(original.head),
        index: index(dir).equals(original.index),
        untracked: existsSync(extra) && readFileSync(extra).equals(readFileSync(join(workspace, test))) &&
          git(dir, "ls-files", "--others").toString() === test + "\n",
        context: isDeepStrictEqual(history, context),
      }
    }

    function applyPatch() {
      writeFileSync(patch, original.changes)
      git(root, "clone", "-q", "--no-local", seed, applied)
      git(applied, "apply", patch)
      const result = check(applied)
      assert.ok(result.tracked, "The patch must restore the tracked working files")
      return result
    }

    const patchState = round % 2 ? applyPatch() : null
    const start = performance.now()
    const manifest = await capture(task)
    const captured = performance.now()
    const sender = await send(file, { host: "127.0.0.1" })
    try {
      await receive(sender.code, received)
    } finally {
      sender.close()
      await sender.closed
    }
    const delivered = performance.now()
    const restored = await restore(received, seed, dest)
    const ready = performance.now()
    const text = await prompt(received)
    const end = performance.now()

    assert.deepEqual(restored, manifest)
    assert.ok(sender.claimed)
    assert.ok(readFileSync(file).equals(readFileSync(received)))
    assert.ok(text.includes(context.next))
    for (const message of context.messages) assert.ok(text.includes(message.text))
    const state = check(dest, restored.context)
    assert.ok(Object.values(state).every(Boolean), JSON.stringify(state))
    assert.ok(head(workspace).equals(original.head) && index(workspace).equals(original.index))
    assert.ok(diff(workspace).equals(original.changes))
    return {
      files: size.files, binaryBytes: size.bytes, round, archiveBytes: statSync(file).size,
      captureMs: captured - start, transferMs: delivered - captured, restoreMs: ready - delivered,
      promptMs: end - ready, totalMs: end - start, handoff: state, patch: patchState ?? applyPatch(),
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const samples = []
const failures = []
for (let round = 0; round <= runs; round++) {
  for (const size of round % 2 ? sizes.toReversed() : sizes) {
    try {
      const row = await measure(size, round)
      if (round) samples.push(row)
    } catch (error) {
      failures.push({ files: size.files, round, error: error.message })
      console.error("Failed", size.files, round, error)
      process.exitCode = 1
    }
  }
}

const system = {
  os: platform() + " " + release(), cpu: cpus()[0].model, node: process.version,
  git: git(".", "--version").toString().trim(),
  openssl: execFileSync("openssl", ["version"], { encoding: "utf8" }).trim(),
}

if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ system, runs, failures, samples }, null, 2))
} else {
  console.log(system)
  console.log("One warm-up per size, " + runs + " measured rounds. Failures: " + failures.length)
  if (failures.length) throw new Error("Incomplete benchmark")
  console.table(["patch", "handoff"].map(method => ({
    method,
    ...Object.fromEntries(Object.keys(samples[0][method]).map(key =>
      [key, samples.filter(row => row[method][key]).length + "/" + samples.length])),
  })))
  console.log("Handoff over loopback TLS · median milliseconds and total range")
  console.table(sizes.map(({ files }) => {
    const rows = samples.filter(row => row.files === files)
    const values = key => rows.map(row => row[key]).sort((a, b) => a - b)
    const median = key => Math.round(values(key)[Math.floor(rows.length / 2)])
    const totals = values("totalMs")
    return {
      files, archiveBytes: median("archiveBytes"), capture: median("captureMs"),
      transfer: median("transferMs"), restore: median("restoreMs"), prompt: median("promptMs"),
      total: median("totalMs"), min: Math.round(totals[0]), max: Math.round(totals.at(-1)),
    }
  }))
}

import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fixture, git } from "../benchmark/fixture.mjs"
import { grade } from "../benchmark/grade.mjs"

test("the retry benchmark distinguishes partial work, a fix and a broken submission", t => {
  const root = mkdtempSync(join(tmpdir(), "handoff-grade-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { seed, workspace } = fixture(root)
  assert.equal(grade(seed).passed, 6)
  const partial = grade(workspace)
  assert.deepEqual(partial.failed, [16, 17, 18])

  const patch = join(root, "task.patch")
  writeFileSync(patch, git(workspace, "diff", "--binary", "origin/main"))
  git(seed, "apply", patch)
  assert.deepEqual(grade(seed), partial)

  const file = join(workspace, "retry.mjs")
  const fix = [
    "  const time = Date.parse(value)",
    "  if (Number.isFinite(time) && new Date(time).toUTCString() === value)",
    "    return Math.max(0, Math.min(30000, time - nowMs))",
    "  return 250",
  ].join("\n")
  writeFileSync(file, readFileSync(file, "utf8").replace("  return 250", fix))
  assert.equal(grade(workspace).passed, 20)
  writeFileSync(file, "throw new Error()")
  assert.equal(grade(workspace).passed, 0)
})

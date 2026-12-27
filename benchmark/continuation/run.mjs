import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { capture, prompt, restore } from "../../dist/index.js"
import { git } from "../fixture.mjs"
import { cases } from "./cases.mjs"
import { liveTurn, missing, preflight } from "./carbon.mjs"
import { fixture, head, tree } from "./fixture.mjs"
import { grade, replay } from "./grade.mjs"

const index = dir => git(dir, "write-tree").toString().trim()
const changes = (dir, ...args) => git(dir, ...args, "-z").toString().split("\0").filter(Boolean)

function state(dir, task) {
  return {
    head: head(dir), index: index(dir),
    target: createHash("sha256").update(readFileSync(join(dir, task.file))).digest("hex"),
    other: changes(dir, "diff", "--name-only", "HEAD").filter(path => path !== task.file),
    untracked: changes(dir, "ls-files", "--others"),
  }
}

function inScope(dir, task, before) {
  try {
    const file = join(dir, task.file)
    if (!lstatSync(file).isFile() || realpathSync(file) !== file || statSync(file).size > 256 * 1024) return false
    const after = state(dir, task)
    return after.head === before.head && after.index === before.index && after.other.length === 0 &&
      after.untracked.join("\0") === before.untracked.join("\0") &&
      after.target !== before.target &&
      (!before.untracked.includes("regression.test.js") ||
        (lstatSync(join(dir, "regression.test.js")).isFile() && readFileSync(join(dir, "regression.test.js")).equals(before.test)))
  } catch {
    return false
  }
}

export async function run(name, live = false) {
  const task = cases[name]
  if (live) preflight(task)
  const root = realpathSync(mkdtempSync(join(tmpdir(), "handoff-continuation-")))
  let active = false
  try {
    const setup = await fixture(root, task)
    const { workspace, seed, base, context, file, spec } = setup
    const regression = readFileSync(join(workspace, "regression.test.js"))
    function turn(role, dir, history = "") {
      const source = role === "source"
      const agent = source ? task.from : task.to
      const instructions = [
        "Change directory to " + dir + " first. Work exclusively there. No network, other directories, questions, delegation or commits.",
        "Edit only " + task.file + " in place. Do not stage anything. Keep the existing exports. Node 24, no dependencies.",
        spec,
        history,
        source
          ? "Planned interruption. Implement ONLY this first milestone and stop, leaving the other work for another engineer. " + task.phase
          : "Complete the entire specification. Verify with Node and report briefly.",
      ].join("\n")
      const before = state(dir, task)
      const score = grade(name, dir)
      let result
      if (live) {
        active = true
        result = liveTurn({ seed, base, agent, instructions, role })
        active = false
      } else {
        writeFileSync(join(dir, task.file), source ? setup.checkpoint : setup.reference)
        result = { outcome: "reference-edit", usageSource: "none", ...missing }
      }
      const scoped = inScope(dir, task, { ...before, test: regression })
      const after = scoped ? grade(name, dir) : { valid: false, passed: 0, total: score.total, failed: [] }
      const replayPassed = scoped && after.valid && replay(dir, regression)
      return { ...result, replayPassed, promptBytes: Buffer.byteLength(instructions), before: score.passed, scoped, ...after }
    }

    const pair = {
      version: 1, kind: live ? "live" : "fixture", name, tree, base, first: task.first,
      from: task.from, to: task.to, effort: live ? "high" : null, fast: live ? false : null,
      tracked: setup.tracked, messages: context.messages.length, contextBytes: Buffer.byteLength(JSON.stringify(context)),
      source: turn("source", workspace, JSON.stringify(context.messages.slice(0, -2))),
    }
    const { source } = pair
    if (!source.valid || source.passed <= source.before || source.passed === source.total ||
        (live && source.outcome !== "success"))
      return pair
    const snapshot = state(workspace, task)
    const start = performance.now()
    const manifest = await capture({ workspace, base, context, file, include: setup.include })
    const dest = join(root, "handoff")
    const restored = await restore(file, seed, dest)
    const history = await prompt(file)
    const setupMs = performance.now() - start
    assert.deepEqual(restored, manifest)
    assert.deepEqual(restored.context, context)
    assert.deepEqual(JSON.parse(history.slice(history.indexOf("\n"))), context)
    assert.deepEqual(state(dest, task), { ...snapshot, untracked: setup.include })
    assert.ok(readFileSync(join(dest, "regression.test.js")).equals(regression))
    assert.ok(!existsSync(join(dest, ".env")))
    const control = join(root, "scratch")
    git(root, "clone", "-q", "--no-local", seed, control)
    assert.equal(head(control), base)
    pair.transfer = {
      verified: true, setupMs, archiveBytes: statSync(file).size, head: snapshot.head, index: snapshot.index,
      targetSha256: snapshot.target,
    }
    for (const role of task.first === "scratch" ? ["scratch", "handoff"] : ["handoff", "scratch"]) {
      pair[role] = role === "handoff" ? turn(role, dest, history) : turn(role, control)
      if (live && pair[role].outcome !== "success") break
    }
    if (pair.handoff) assert.equal(pair.handoff.before, source.passed)
    return pair
  } finally {
    if (active) console.error("Retained unfinished trial in", root)
    else rmSync(root, { force: true, recursive: true })
  }
}

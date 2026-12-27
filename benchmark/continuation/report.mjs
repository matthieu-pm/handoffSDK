import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { cases } from "./cases.mjs"
import { metrics } from "./carbon.mjs"

export function comparison(pair) {
  const { kind, name, source, scratch, handoff } = pair
  assert.ok(source && pair.version === 1 && Object.hasOwn(cases, name) && ["fixture", "live"].includes(kind))
  const live = kind === "live"
  const task = cases[name]
  assert.deepEqual(pair.from, task.from)
  assert.deepEqual(pair.to, task.to)
  assert.equal(pair.first, task.first)
  assert.equal(pair.effort, live ? "high" : null)
  assert.equal(pair.fast, live ? false : null)
  for (const row of [source, scratch, handoff].filter(Boolean)) {
    assert.ok(live ? ["success", "interrupted", "error"].includes(row.outcome) : row.outcome === "reference-edit")
    assert.ok(live ? ["carbon-turn", "unavailable"].includes(row.usageSource) : row.usageSource === "none")
    for (const key of metrics) {
      const n = row[key]
      const allowed = live && (key === "agentMs" || row.usageSource === "carbon-turn")
      assert.ok(n === null || (allowed && (key === "costUsd" ? Number.isFinite(n) : Number.isSafeInteger(n)) && n >= 0))
    }
    assert.ok(Number.isInteger(row.total) && row.total > 0 && row.total === source.total)
    for (const score of [row.before, row.passed]) assert.ok(Number.isInteger(score) && score >= 0 && score <= row.total)
    if (row.valid) assert.equal(row.failed.length, row.total - row.passed)
  }
  if (handoff) assert.equal(handoff.before, source.passed)
  const success = row => row?.scoped === true && row.valid === true && row.outcome === (live ? "success" : "reference-edit")
  const full = row => success(row) && row.passed === row.total && row.replayPassed === true
  const completed = Boolean(pair.transfer?.verified && success(source) && source.passed > source.before &&
    source.passed < source.total && full(scratch) && full(handoff))
  const savings = {}
  for (const key of metrics) {
    const control = scratch?.[key]
    const resumed = handoff?.[key]
    const saved = live && completed && control != null && resumed != null ? control - resumed : null
    savings[key] = { saved, percent: saved !== null && control > 0 ? 100 * saved / control : null }
  }
  return { completed, savings }
}

export function print(pair) {
  const { completed, savings } = comparison(pair)
  const fixture = pair.kind === "fixture"
  console.log(fixture ? "OFFLINE FIXTURE · reference edits · no agents or charges" : "LIVE · Carbon · high effort · fast off")
  console.log(pair.name, pair.from.label, "→", pair.to.label, "·", pair.tracked, "files ·", pair.messages, "scripted messages")
  if (pair.transfer?.verified) console.log("Verified local capture, restore and prompt in", Math.round(pair.transfer.setupMs), "ms")
  const rows = {}
  for (const role of ["source", "scratch", "handoff"]) {
    const row = pair[role]
    if (!row) continue
    rows[role] = {
      outcome: row.outcome, replays: row.replayPassed ? "pass" : "fail",
      checks: row.scoped && row.valid ? row.before + " → " + row.passed + "/" + row.total : "invalid",
      ...(fixture ? {} : Object.fromEntries(metrics.map(key => [key, row[key] ?? "unknown"]))),
    }
  }
  console.table(rows)
  if (fixture) console.log("Agent time, tokens, cost and savings are not applicable.")
  else if (completed) {
    console.log("Savings per completed pair (scratch minus Handoff). Null means unavailable.")
    console.table(savings)
  }
  if (!completed) console.log("Incomplete or failed comparison. Savings excluded.")
  return completed
}

if (import.meta.main) {
  const paths = process.argv.slice(2)
  assert.ok(paths.length, "Supply one or more continuation JSONL files")
  for (const path of paths) {
    for (const line of readFileSync(path, "utf8").trim().split("\n")) {
      if (!print(JSON.parse(line))) process.exitCode = 1
    }
  }
}

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const paths = process.argv.slice(2)
if (!paths.length) paths.push(new URL("./high.jsonl", import.meta.url))
const rows = paths.flatMap(path => readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line)))

function seconds(values) {
  if (!values.length) return "—"
  const sorted = values.toSorted((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
  const format = ms => (Math.round(ms / 10) / 100).toFixed(2)
  return format(median) + " (" + format(sorted[0]) + " to " + format(sorted.at(-1)) + ")"
}

function passed(row) {
  return row.turn === "success" && row.valid && row.passed === 20 && row.failed.length === 0
}

function summarize(label, trials) {
  const scratch = trials.filter(row => row.condition === "scratch")
  const handoff = trials.filter(row => row.condition === "handoff")
  assert.equal(scratch.length, 5, label)
  assert.equal(handoff.length, 5, label)
  assert.equal(new Set(trials.map(row => row.model)).size, 1)
  const pairs = Object.values(Object.groupBy(trials, row => row.pair))
  assert.equal(pairs.length, 5, label)
  const baseMs = [], restoredMs = [], savedMs = []
  for (const pair of pairs) {
    const base = pair.find(row => row.condition === "scratch")
    const restored = pair.find(row => row.condition === "handoff")
    assert.ok(pair.length === 2 && base && restored, "Expected two different conditions per pair")
    if (!passed(base) || !passed(restored)) continue
    assert.ok(base.agentMs > 0 && restored.agentMs > 0, "Missing duration")
    baseMs.push(base.agentMs)
    restoredMs.push(restored.agentMs)
    savedMs.push(base.agentMs - restored.agentMs)
  }
  return {
    model: label,
    "scratch passes": scratch.filter(passed).length,
    "handoff passes": handoff.filter(passed).length,
    "scratch (s)": seconds(baseMs),
    "handoff (s)": seconds(restoredMs),
    "paired savings (s)": seconds(savedMs),
    "handoff sooner": savedMs.filter(ms => ms > 0).length + "/" + savedMs.length,
  }
}

assert.equal(rows.length, 40, "Expected 40 high-effort trials")
for (const row of rows) {
  assert.ok(row.effort === "high" && !row.fast && row.label && row.total === 20)
  assert.equal(row.before, row.condition === "handoff" ? 17 : 6)
}
const groups = Object.entries(Object.groupBy(rows, row => row.label))
assert.equal(groups.length, 4)
console.log("Medians (min to max) for pairs where both turns passed all 20 checks.")
console.table(groups.map(([label, trials]) => summarize(label, trials)))

import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { options } from "../benchmark/continuation/cli.mjs"
import { cases } from "../benchmark/continuation/cases.mjs"
import { liveTurn, metrics, usageForTurn, usageFromLog } from "../benchmark/continuation/carbon.mjs"
import { grade } from "../benchmark/continuation/grade.mjs"
import { comparison } from "../benchmark/continuation/report.mjs"

function temp(t) {
  const root = mkdtempSync(join(tmpdir(), "continuation-test-"))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  return root
}

test("only explicit single-case consent enables live sessions", () => {
  assert.deepEqual(options([]), { names: ["meter", "brief"], live: false, json: false })
  assert.deepEqual(options(["--live", "meter", "--accept-plan-usage", "--json"]),
    { names: ["meter"], live: true, json: true })
  for (const args of [["--run"], ["--live", "brief"], ["--live", "all", "--accept-plan-usage"],
    ["--live", "meter", "--accept-plan-usage", "extra"], ["--accept-plan-usage"]])
    assert.throws(() => options(args), /paid/)
})

test("offline pairs restore real partial states, grade reference edits and replay JSONL without a model", t => {
  const dir = temp(t)
  const command = (...args) => execFileSync(process.execPath, args, {
    encoding: "utf8", env: { ...process.env, CARBON_HOME: dir },
  })
  const raw = command("benchmark/continuation/cli.mjs", "--json")
  assert.doesNotMatch(raw, /SYNTHETIC_LOCAL_ONLY|handoff-continuation-|sessionId|Résumé|Bearer/)
  const pairs = raw.trim().split("\n").map(line => JSON.parse(line))
  assert.deepEqual(pairs.map(p => [p.name, p.tracked, p.messages, p.scratch.before, p.handoff.before, p.source.total]),
    [["meter", 2437, 42, 13, 19, 21], ["brief", 3637, 54, 5, 10, 15]])
  for (const pair of pairs) {
    assert.equal(pair.kind, "fixture")
    assert.equal(pair.completed, true)
    assert.equal(pair.transfer.verified, true)
    assert.ok(pair.transfer.setupMs > 0 && pair.transfer.archiveBytes > 0)
    assert.notEqual(pair.transfer.head, pair.base)
    assert.notEqual(pair.from.model, pair.to.model)
    assert.ok(pair.handoff.promptBytes > pair.scratch.promptBytes + 8000)
    assert.equal(pair.source.passed, pair.handoff.before)
    assert.ok(pair.source.failed.length > 0)
    assert.equal(pair.source.replayPassed, false)
    assert.ok(pair.scratch.replayPassed && pair.handoff.replayPassed)
    for (const key of metrics) {
      assert.deepEqual(pair.savings[key], { saved: null, percent: null })
      for (const row of [pair.source, pair.scratch, pair.handoff]) assert.equal(row[key], null)
    }
    assert.throws(() => comparison({ ...pair, kind: "live" }))
  }
  const file = join(dir, "offline.jsonl")
  writeFileSync(file, raw)
  const report = command("benchmark/continuation/report.mjs", file)
  assert.equal(report.match(/OFFLINE FIXTURE/g).length, 2)
  assert.doesNotMatch(report, /LIVE/)
})

test("invalid code and attempts to read outside the grader permissions receive no credit", t => {
  const dir = temp(t)
  mkdirSync(join(dir, "src"))
  writeFileSync(join(dir, "outside"), "fixture")
  for (const code of ["invalid syntax!", 'import { readFileSync } from "node:fs"; readFileSync("outside"); export class UsageMeter {}']) {
    writeFileSync(join(dir, "src/provider.js"), code)
    const result = grade("meter", dir)
    assert.equal(result.valid, false)
    assert.equal(result.passed, 0)
    assert.equal(result.failed.length, result.total)
  }
})

test("single-turn usage includes cache exactly once, keeps zero and rejects incomplete or malformed values", t => {
  const dir = temp(t)
  mkdirSync(join(dir, "sessions"))
  const row = { inputTokens: 10, cachedInputTokens: 5, outputTokens: 4 }
  const usage = { perModel: [row], inputTokens: 999 }
  const event = { harness: "codex", ts: "end", sessionId: "test",
    payload: { type: "turn_completed", usage, finalText: "private" } }
  const log = join(dir, "sessions/test.jsonl")
  const read = () => usageFromLog(dir, "test", "codex", "end")
  assert.equal(read(), undefined)
  writeFileSync(log, JSON.stringify(event))
  assert.deepEqual(read(), { inputTokens: 15, outputTokens: 4, costUsd: null })
  assert.equal(usageFromLog(dir, "test", "codex", "another-turn"), undefined)
  writeFileSync(log, JSON.stringify(event) + "\n" + JSON.stringify(event))
  assert.equal(read(), undefined)
  const claude = { ...row, cacheWriteTokens: 7 }
  assert.deepEqual(usageForTurn({ perModel: [claude, claude], costUsd: 0 }, "claude_code"),
    { inputTokens: 44, outputTokens: 8, costUsd: 0 })
  assert.deepEqual(usageForTurn({ ...row, outputTokens: -1, costUsd: "0" }, "claude_code"),
    { inputTokens: null, outputTokens: null, costUsd: null })
  assert.equal(usageForTurn({ ...row, outputTokens: 0 }, "codex").outputTokens, 0)
})

test("simulated metrics compare only full paired successes and never charge the source to the receiver", () => {
  const row = { replayPassed: true, passed: 3, total: 3, before: 1, scoped: true, valid: true, outcome: "success",
    usageSource: "carbon-turn", failed: [], agentMs: 2000, inputTokens: 100, outputTokens: 0, costUsd: null }
  const { from, to, first } = cases.meter
  const pair = { kind: "live", name: "meter", version: 1, from, to, first, effort: "high", fast: false,
    transfer: { verified: true }, source: { ...row, passed: 2, failed: ["chat"], costUsd: 5 },
    scratch: row, handoff: { ...row, before: 2, agentMs: 1500, inputTokens: 125, outputTokens: 10, costUsd: 1 } }
  assert.deepEqual(comparison(pair).savings, {
    agentMs: { saved: 500, percent: 25 }, inputTokens: { saved: -25, percent: -25 },
    outputTokens: { saved: -10, percent: null }, costUsd: { saved: null, percent: null },
  })
  for (const change of [{ scoped: false }, { replayPassed: false }, { outcome: "error" }, { passed: 2, failed: ["chat"] }]) {
    const result = comparison({ ...pair, handoff: { ...pair.handoff, ...change } })
    assert.equal(result.completed, false)
    assert.equal(result.savings.agentMs.saved, null)
  }
  assert.equal(comparison({ ...pair, handoff: undefined }).completed, false)
  assert.throws(() => comparison({ ...pair, to: from }))
  assert.throws(() => comparison({ ...pair, handoff: { ...pair.handoff, inputTokens: -1 } }))
})

test("simulated Carbon replies verify configuration, paged turn timing and missing telemetry", t => {
  const home = temp(t)
  const agent = cases.meter.from
  const configuration = { ...agent, effort: "high", fast: false }
  const input = { seed: "seed", base: "base", instructions: "fixture", role: "source", agent }
  const reply = (group, action, ...args) => {
    assert.equal(group, "session")
    if (action === "new") return { configuration, session: { sessionId: "simulated" } }
    if (action === "wait") return { lastTurn: "success" }
    assert.equal(action, "read")
    const first = args.at(-1) === "0"
    return {
      items: [first ? { kind: "user", ts: "2026-01-01T00:00:00Z" } : { kind: "turn_end", ts: "2026-01-01T00:00:07Z" }],
      hasMore: first, nextPosition: 10,
    }
  }
  assert.deepEqual(liveTurn(input, reply, home), {
    outcome: "success", usageSource: "unavailable", agentMs: 7000,
    inputTokens: null, outputTokens: null, costUsd: null,
  })
  const timeout = (group, action, ...args) => action === "wait" ? { timedOut: true } : reply(group, action, ...args)
  assert.throws(() => liveTurn(input, timeout, home), /Unfinished/)
  configuration.fast = true
  assert.throws(() => liveTurn(input, reply, home), /receipt/)
})

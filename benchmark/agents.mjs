import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { capture, restore, prompt } from "../dist/index.js"
import { fixture, git, brief } from "./fixture.mjs"
import { grade } from "./grade.mjs"

const codex = ["codex", "gpt-6.3-astra"]
const claude = ["claude_code", "claude-opus-5"]
const grok = ["grok", "grok-4.7"]
const medium = [codex, claude, grok, codex, claude]
const high = {
  claude_code: [["opus", "Opus 5.6"], ["sonnet", "Sonnet 5.6"]],
  codex: [["gpt-6.3-astra", "GPT-6.3-Astra"], ["gpt-6.2-sol", "GPT-6.2-Sol"]],
}
const carbon = (...args) => JSON.parse(execFileSync("carbon", ["session", ...args], { encoding: "utf8" }))

function highPairs(harness) {
  const { models } = JSON.parse(execFileSync("carbon", [
    "model", "ls", "--harness", harness, "--limit", "100", "--json",
  ]))
  for (const [arg, label] of high[harness]) {
    assert.ok(models.some(m => m.arg === arg && m.label === label && m.efforts.includes("high")),
      "Expected " + label + " at high effort. Check Carbon's model list.")
  }
  return Array.from({ length: 10 }, (_, i) => [harness, ...high[harness][i % 2]])
}

function elapsed(id) {
  const items = []
  let page
  do {
    page = carbon("read", id, "--activity", "--limit", "100", "--max-chars", "100",
      "--after", String(page?.nextPosition ?? 0))
    items.push(...page.items)
  } while (page.hasMore)
  const start = items.find(item => item.kind === "user")
  const end = items.find(item => item.kind === "turn_end")
  return start && end ? Date.parse(end.ts) - Date.parse(start.ts) : null
}

async function run(pair, condition) {
  const [harness, model, label] = pairs[pair - 1]
  const root = mkdtempSync(join(tmpdir(), "retry-task-"))
  const dir = join(root, "client")
  let active = false
  try {
    const task = fixture(root)
    let history = ""
    if (condition === "handoff") {
      await capture(task)
      await restore(task.file, task.seed, dir)
      history = await prompt(task.file)
    } else {
      git(root, "clone", "-q", "--no-local", task.seed, dir)
    }
    const before = grade(dir)
    assert.equal(before.passed, history ? 17 : 6)
    const instructions = [
      "Work exclusively in the isolated Git checkout " + dir + ". Change directory there before any work.",
      "Only read that checkout. Do not inspect other directories, use the network, delegate or commit.",
      "This is a self-contained implementation task. Edit only retry.mjs, run node --test there and report the result briefly. No questions.",
      brief,
      history,
    ].join("\n")
    active = true
    const receipt = carbon("new", "--json", "--request-id", randomUUID(), "--title",
      ["HTTP retry", label, effort, pair, condition].filter(Boolean).join(" · "),
      "--harness", harness, "--model", model, "--effort", effort, instructions)
    const id = receipt.session.sessionId
    assert.ok(id, JSON.stringify(receipt))
    console.error("Running", pair, condition, JSON.stringify(receipt.configuration))
    const result = carbon("wait", id, "--timeout", "600")
    if (result.timedOut || result.questions?.length || !result.lastTurn)
      throw new Error("Unfinished trial: " + JSON.stringify(result))
    active = false
    const after = grade(dir)
    const config = receipt.configuration
    const agentMs = elapsed(id)
    console.log(JSON.stringify({
      pair, condition, harness: config.harness, model: config.model, label, effort: config.effort,
      fast: config.fast, agentMs, turn: result.lastTurn,
      before: before.passed, ...after,
    }))
    if (config.harness !== harness || config.model !== model || config.effort !== effort)
      throw new Error("Carbon changed the requested model or effort. Check the trial configuration.")
    if (result.lastTurn !== "success" || !after.valid || !agentMs) process.exitCode = 1
  } finally {
    if (active) console.error("Retained unfinished trial in", root)
    else rmSync(root, { recursive: true, force: true })
  }
}

const [mode, target, resume] = process.argv.slice(2)
const isHigh = mode === "--run-high"
if (!(isHigh && Object.hasOwn(high, target)) && mode !== "--run") {
  console.error("Use --run (10 sessions) or --run-high claude_code|codex (20 sessions per harness). Plan usage or provider charges apply.")
  process.exit(1)
}
const effort = isHigh ? "high" : "medium"
const pairs = isHigh ? highPairs(target) : medium
const first = Number((isHigh ? resume : target) ?? 1)
const count = 2 * pairs.length
assert.ok(Number.isInteger(first) && first >= 1 && first <= count, "Expected starting trial 1.." + count)
let trial = 0
for (const [i] of pairs.entries()) {
  const handoffFirst = isHigh ? (i + Math.floor(i / 2) + Number(target === "codex")) % 2 : i % 2
  for (const condition of handoffFirst ? ["handoff", "scratch"] : ["scratch", "handoff"]) {
    if (++trial < first) continue
    await run(i + 1, condition)
  }
}

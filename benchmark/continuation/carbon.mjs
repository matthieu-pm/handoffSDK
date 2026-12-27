import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { lstatSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export const metrics = ["agentMs", "inputTokens", "outputTokens", "costUsd"]
export const missing = { agentMs: null, inputTokens: null, outputTokens: null, costUsd: null }

function sum(values, usd = false) {
  if (!values.every(n => (usd ? Number.isFinite(n) : Number.isSafeInteger(n)) && n >= 0)) return null
  const total = values.reduce((a, b) => a + b, 0)
  return (usd ? Number.isFinite(total) : Number.isSafeInteger(total)) ? total : null
}

// Each new session has exactly one turn. Carbon's per-model readings are cumulative.
export function usageForTurn(usage, harness) {
  const rows = usage?.perModel?.length ? usage.perModel : [usage ?? {}]
  return {
    inputTokens: sum(rows.flatMap(row => [
      row.inputTokens, row.cachedInputTokens, harness === "codex" ? 0 : row.cacheWriteTokens,
    ])),
    outputTokens: sum(rows.map(row => row.outputTokens)),
    costUsd: usage?.costUsd == null ? sum(rows.map(row => row.costUsd), true) : sum([usage.costUsd], true),
  }
}

export function usageFromLog(home, id, harness, end) {
  const path = join(home, "sessions", id + ".jsonl")
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size > 64 * 1024 * 1024) return
    const turns = readFileSync(path, "utf8").split("\n")
      .filter(line => line.includes('"turn_completed"')).map(line => JSON.parse(line))
      .filter(row => row.subagent == null && row.payload?.type === "turn_completed")
    const row = turns[0]
    if (turns.length === 1 && row.sessionId === id && row.harness === harness && row.ts === end && row.payload.usage)
      return usageForTurn(row.payload.usage, harness)
  } catch {
    // A remote, unavailable or unrecognized log cannot establish usage.
  }
}

function carbon(...args) {
  try {
    return JSON.parse(execFileSync("carbon", args, { encoding: "utf8", stdio: "pipe" }))
  } catch {
    throw Error("Carbon command failed. Inspect the benchmark session before retrying.")
  }
}

export function preflight(task) {
  for (const { harness, model, label } of [task.from, task.to]) {
    const { models } = carbon("model", "ls", "--harness", harness, "--limit", "100", "--json")
    if (!models.some(m => m.arg === model && m.label === label && m.efforts.includes("high")))
      throw Error("Expected " + label + " at high effort. Verify the model list before running.")
  }
}

export function liveTurn({ seed, base, agent, instructions, role }, command = carbon, home = process.env.CARBON_HOME || join(homedir(), ".carbon")) {
  const { harness, model } = agent
  const receipt = command("session", "new", "--json", "--project", seed, "--base", base,
    "--request-id", randomUUID(), "--title", "Handoff continuation · " + role,
    "--harness", harness, "--model", model, "--effort", "high", instructions)
  const id = receipt.session?.sessionId
  const config = receipt.configuration
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(id) || config?.harness !== harness ||
      config.model !== model || config.effort !== "high" || config.fast !== false)
    throw Error("Unexpected Carbon receipt. Inspect the active session before continuing.")
  const result = command("session", "wait", id, "--timeout", "600")
  if (result.timedOut || result.questions?.length || !["success", "error", "interrupted"].includes(result.lastTurn))
    throw Error("Unfinished turn. Check Carbon before starting any more trials.")
  const events = []
  let after = 0
  for (;;) {
    const page = command("session", "read", id, "--activity", "--limit", "100", "--max-chars", "100",
      "--after", String(after))
    for (const { kind, ts } of page.items) if (kind === "user" || kind === "turn_end") events.push({ kind, ts })
    if (!page.hasMore) break
    if (!(page.nextPosition > after)) throw Error("Invalid transcript cursor")
    after = page.nextPosition
  }
  if (events.length !== 2 || events[0].kind !== "user" || events[1].kind !== "turn_end")
    throw Error("Expected a single new turn")
  const elapsed = Date.parse(events[1].ts) - Date.parse(events[0].ts)
  const usage = usageFromLog(home, id, harness, events[1].ts)
  return {
    outcome: result.lastTurn, usageSource: usage ? "carbon-turn" : "unavailable",
    ...missing, ...usage, agentMs: elapsed > 0 ? elapsed : null,
  }
}

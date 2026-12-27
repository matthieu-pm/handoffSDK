import assert from "node:assert/strict"
import { execFileSync, execFile } from "node:child_process"
import { randomUUID, createHash } from "node:crypto"
import { cpSync, existsSync, readFileSync, writeFileSync, realpathSync } from "node:fs"
import { promisify } from "node:util"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { capture, inspect, prompt, restore } from "../../dist/index.js"

export const base = "114d21335310b7e3e51001fe94afd6914dcfc669"
const models = {
  Astra: ["codex", "gpt-6.3-astra", "GPT-6.3-Astra"],
  Opus: ["claude_code", "opus", "Opus 5.6"],
  Sol: ["codex", "gpt-6.2-sol", "GPT-6.2-Sol"],
  Sonnet: ["claude_code", "sonnet", "Sonnet 5.6"],
}
export const pairs = [
  ["Astra", "Opus"],
  ["Opus", "Sol"],
  ["Astra", "Sonnet"],
  ["Sol", "Sonnet"],
  ["Opus", "Sonnet"],
  ["Astra", "Sol"],
  ["Astra", "Astra"],
  ["Opus", "Opus"],
  ["Sonnet", "Sonnet"],
  ["Sol", "Sol"],
]
export const goal =
  "Reuse the Handoff SDK's engine worker across sequential calls without changing public APIs."
const brief = [
  goal,
  "Starting a new worker for every command makes repeated inspections slow.",
  "Keep at most one warm idle worker. Concurrent commands must be isolated, errors must not poison subsequent calls, and Node must exit naturally. Preserve per-call WASM and Git state isolation.",
  "Only edit src/core.ts, src/engine.ts, optional src/pool.ts, test/reuse.test.mjs and test/concurrent.test.mjs.",
  "Start by writing test/reuse.test.mjs with a real worker-count regression for repeated engine calls. Then implement the fix in core.ts and engine.ts. Add concurrent success/error coverage in test/concurrent.test.mjs and run both tests.",
].join(" ")
const next = [
  "Continue the worker reuse fix. Review the first regression and implement the worker lifecycle in src/core.ts and src/engine.ts before adding concurrency tests.",
  "Verify the current implementation on Linux. Compile TypeScript, then add a separate concurrent success/error regression in test/concurrent.test.mjs and run the focused tests.",
  "Finish the fix back on macOS. Review all changes, complete anything missing, compile TypeScript and run both new tests. Fix failures and report the results.",
]
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd()
const command = (...args) =>
  execFileSync("carbon", ["session", ...args], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 })
const carbon = (...args) => JSON.parse(command(...args))
const digest = (data) => createHash("sha256").update(data).digest("hex")
const save = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2), { mode: 0o600 })
const load = (path) => JSON.parse(readFileSync(path))
const key = (n, k) => "pair-" + n + "-" + k
const selected = (file) => ["src/pool.ts", "test/reuse.test.mjs", "test/concurrent.test.mjs"].includes(file)
function state(dir) {
  const files = git(dir, "ls-files", "-z", "--cached").split("\0").filter(Boolean)
  files.push(...git(dir, "ls-files", "-z", "--others", "--exclude-standard").split("\0").filter(selected))
  files.sort()
  return {
    head: git(dir, "rev-parse", "HEAD"),
    index: git(dir, "write-tree"),
    files: digest(JSON.stringify(files.map((file) => [file, digest(readFileSync(join(dir, file)))]))),
  }
}
export async function receiveInto(root, n, k, file) {
  const dir = join(root, key(n, k))
  const manifest = await restore(file, join(root, "base"), dir)
  const history = await prompt(file)
  assert.deepEqual(JSON.parse(history.slice(history.indexOf("\n"))), manifest.context)
  const snapshot = state(dir)
  save(dir + ".received", {
    snapshot,
    archive: digest(readFileSync(file)),
    messages: manifest.context.messages.length,
  })
  return load(dir + ".received")
}
export async function leg(folder, n, k) {
  const root = realpathSync(folder)
  const dir = join(root, key(n, k))
  const seed = join(root, "base")
  const incoming = dir + ".in"
  const [a, b] = pairs[n - 1]
  const model = [a, b, b, a][k - 1]
  const [harness, arg, label] = models[model]
  if (existsSync(dir + ".finished")) return load(dir + ".finished")
  if (k === 1 && !existsSync(dir)) git(root, "clone", "--quiet", "--no-local", seed, dir)
  assert.equal(git(dir, "rev-parse", "HEAD"), base)
  const context =
    k === 1
      ? { goal, messages: [{ role: "user", text: brief }], next: "", services: [] }
      : (await inspect(incoming)).context
  const instructions = [
    "Work exclusively in this isolated checkout: " +
      dir +
      ". Change directory there before doing any work. Never use a previous path.",
    "This is an offline benchmark. No network, commits, delegation, other repos, session history or questions. Only use this checkout. Send a short progress sentence before editing, then work through completion.",
    "Dependencies and compiled Blood WASM are already provisioned. Use node node_modules/typescript/bin/tsc and node --test on the focused files. The benchmark host handles Blood checks. Do not change Blood files.",
    ...(k === 3
      ? [
          "For this Linux step, add a new regression in test/concurrent.test.mjs. If the file exists already, extend it with a distinct regression for process exit after a failed command followed by a successful call, then verify.",
        ]
      : []),
    k === 1
      ? brief
      : "Resume the task described below. Follow the latest next step in the SDK prompt.\n" +
        (await prompt(incoming)),
  ].join("\n")
  if (!existsSync(dir + ".receipt")) {
    cpSync(join(seed, "node_modules"), join(dir, "node_modules"), { recursive: true, verbatimSymlinks: true })
    cpSync(join(seed, "dist"), join(dir, "dist"), { recursive: true })
    const request = existsSync(dir + ".request") ? load(dir + ".request") : randomUUID()
    save(dir + ".request", request)
    const receipt = carbon(
      "new",
      "--json",
      "--project",
      seed,
      "--base",
      base,
      "--request-id",
      request,
      ...(k === 3 ? ["--permission-mode", "auto"] : []),
      "--title",
      "Handoff " + n + " · " + a + " → " + b + " · " + k + "/4",
      "--harness",
      harness,
      "--model",
      arg,
      "--effort",
      "high",
      instructions,
    )
    save(dir + ".receipt", receipt)
  }
  const receipt = load(dir + ".receipt")
  const id = receipt.session.sessionId
  assert.ok(id)
  const config = receipt.configuration
  console.error("Running", n, k, label, config.effort, id)
  assert.deepEqual([config.harness, config.model, config.effort, config.fast], [harness, arg, "high", false])
  const concurrent = join(dir, "test/concurrent.test.mjs")
  const ready = () =>
    k === 1
      ? existsSync(join(dir, "test/reuse.test.mjs"))
      : k === 2
        ? ["core", "engine"].every((s) => git(dir, "diff", "--name-only", base, "--", "src/" + s + ".ts"))
        : existsSync(concurrent) && state(dir).files !== load(dir + ".received").snapshot.files
  const deadline = Date.now() + 360000
  if (k !== 4 && !existsSync(dir + ".turn")) {
    for (let i = 0; Date.now() < deadline; i++) {
      if (ready()) {
        const live = carbon("read", id, "--activity", "--limit", "1")
        if (live.status === "in_progress") command("stop", id)
        break
      }
      if (i % 12 === 0 && carbon("read", id, "--activity", "--limit", "1").status === "completed") break
      await sleep(220)
    }
  }
  const done = JSON.parse(
    (await promisify(execFile)("carbon", ["session", "wait", id, "--timeout", k === 4 ? "480" : "12"]))
      .stdout,
  )
  if (done.timedOut || done.questions?.length) throw Error("Pending turn " + id)
  const items = []
  let page
  do {
    page = carbon(
      "read",
      id,
      "--activity",
      "--max-chars",
      "50000",
      "--limit",
      "100",
      "--after",
      String(page?.nextPosition ?? 0),
    )
    items.push(...page.items)
  } while (page.hasMore)
  const start = items.find((r) => r.kind === "user")
  const end = items.find((r) => r.kind === "turn_end")
  const messages = items.filter((r) => r.kind === "assistant" && r.text.trim())
  const result = {
    pair: n,
    leg: k,
    label,
    harness,
    model: arg,
    effort: config.effort,
    fast: config.fast,
    outcome: done.lastTurn,
    elapsedMs: Date.parse(end?.ts) - Date.parse(start?.ts),
    messages: messages.length,
    tools: items.filter((i) => i.kind === "tool_call").length,
    files: git(dir, "status", "--short").split("\n"),
  }
  save(dir + ".turn", result)
  assert.equal(done.lastTurn, k === 4 ? "success" : "interrupted", JSON.stringify(result))
  assert.ok(result.elapsedMs > 0 && result.tools > 0)
  if (k !== 4) {
    if (!ready()) {
      assert.ok(
        k === 3 && items.some((i) => i.kind === "tool_call" && i.text.includes("node --test")),
        "Missing interruption evidence",
      )
      result.checkpoint = "during test execution, before a lasting edit"
    }
    assert.ok(messages.every((m) => !m.truncated))
    context.messages.push(...messages.map((m) => ({ role: "assistant", text: m.text })))
    context.next = next[k - 1]
    const include = git(dir, "ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean)
    const extra = include.filter((f) => !selected(f))
    assert.ok(
      extra.every((f) => /^\.handoff-[\w-]+\/[^/]+\.jsonl$/.test(f)),
      JSON.stringify(extra),
    )
    if (extra.length) result.excludedTestFiles = extra.length
    const file = dir + ".out"
    const snapshot = state(dir)
    const begin = performance.now()
    const manifest = existsSync(file)
      ? await inspect(file)
      : await capture({ workspace: dir, file, base, context, include: include.filter(selected) })
    result.captureMs = Math.round(performance.now() - begin)
    result.sent = {
      snapshot,
      archive: digest(readFileSync(file)),
      messages: manifest.context.messages.length,
    }
    assert.deepEqual(manifest.context, context)
  }
  save(dir + ".finished", result)
  return result
}

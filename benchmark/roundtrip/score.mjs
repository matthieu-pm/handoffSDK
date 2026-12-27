import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import assert from "node:assert/strict"
import { isDeepStrictEqual } from "node:util"
import { base, pairs } from "./leg.mjs"

const root = resolve(process.argv[2])
const grade = fileURLToPath(new URL("./grade.mjs", import.meta.url))
const load = (path) => JSON.parse(readFileSync(path))
const files = [
  "src/core.ts",
  "src/engine.ts",
  "src/pool.ts",
  "test/reuse.test.mjs",
  "test/concurrent.test.mjs",
]
function score(n) {
  const dir = join(root, "pair-" + n + "-4")
  const run = (cmd, args, timeout = 30000) =>
    spawnSync(cmd, args, {
      cwd: dir,
      timeout,
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
    })
  const git = (...args) => {
    const result = run("git", args)
    assert.equal(result.status, 0)
    return result.stdout.trim()
  }
  assert.equal(git("rev-parse", "HEAD"), base)
  const changed = [git("diff", "--name-only", base), git("ls-files", "--others", "--exclude-standard")]
    .filter(Boolean)
    .join("\n")
    .split("\n")
  assert.ok(
    changed.every((f) => files.includes(f)),
    JSON.stringify(changed),
  )
  const hash = createHash("sha256")
  for (const name of changed.sort()) hash.update(name).update(readFileSync(join(dir, name)))
  const result = { changed, sha256: hash.digest("hex") }
  const compile = run(process.execPath, ["node_modules/typescript/bin/tsc"])
  result.compile = compile.status === 0
  if (result.compile) {
    const independent = run(process.execPath, [grade, "dist"])
    writeFileSync(dir + ".grade.log", independent.stdout + independent.stderr)
    result.independent = independent.stdout.trim().startsWith("{") ? JSON.parse(independent.stdout) : null
    result.passed = independent.status === 0
    const tests = run(
      process.execPath,
      [
        "--test",
        "--test-concurrency=2",
        ...readdirSync(join(dir, "test"))
          .filter((f) => f.endsWith(".test.mjs"))
          .map((f) => "test/" + f),
      ],
      300000,
    )
    writeFileSync(dir + ".tests.log", tests.stdout + tests.stderr)
    result.suite = Object.fromEntries(
      [...tests.stdout.matchAll(/(?:ℹ|#) (pass|fail|skipped|cancelled) (\d+)/g)].map(([, name, count]) => [
        name,
        Number(count),
      ]),
    )
    result.suitePassed = tests.status === 0
  } else writeFileSync(dir + ".compile.log", compile.stdout + compile.stderr)
  writeFileSync(dir + ".score", JSON.stringify(result))
  return result
}
function summary(n) {
  const prefix = join(root, "pair-" + n + "-")
  const legs = [1, 2, 3, 4].map((k) => load(prefix + k + ".finished"))
  const [a, b] = pairs[n - 1]
  const order = [a, b, b, a]
  const turns = legs.map(
    (
      {
        leg,
        label,
        model,
        effort,
        harness,
        fast,
        outcome,
        elapsedMs,
        messages,
        tools,
        files,
        observed,
        checkpoint,
        excludedTestFiles,
      },
      i,
    ) => {
      assert.ok(leg === i + 1 && label.toLowerCase().includes(order[i].toLowerCase()))
      assert.equal(effort, "high")
      assert.equal(fast, false)
      assert.equal(outcome, i === 3 ? "success" : "interrupted")
      assert.ok(tools > 0 && elapsedMs > 0)
      const machine = leg === 3 ? "Linux" : "macOS"
      const evidence = join(root, leg === 3 ? "remote.json" : "local.json")
      const record = existsSync(evidence) ? load(evidence)["pair-" + n + "-" + leg] : undefined
      if (record) {
        assert.equal(record.status, outcome)
        assert.equal(Date.parse(record.end) - Date.parse(record.start), elapsedMs)
        assert.equal(record.resolvedModel, harness === "codex" ? model : "claude-" + model + "-5-6")
      }
      return {
        leg,
        machine,
        label,
        model,
        resolvedModel: record?.resolvedModel ?? observed?.[0],
        harness,
        effort,
        fast,
        outcome,
        start: record?.start,
        end: record?.end,
        elapsedMs,
        messages,
        tools,
        files: files.filter((f) => !f.includes(".handoff-")),
        checkpoint,
        excludedTestFiles,
      }
    },
  )
  const transfers = legs.slice(0, 3).map(({ sent, captureMs }, i) => {
    const received = load(prefix + (i + 2) + ".received")
    assert.equal(sent.snapshot.head, base)
    return { captureMs, source: sent, destination: received, verified: isDeepStrictEqual(sent, received) }
  })
  return { pair: n, first: a, second: b, turns, transfers, ...load(prefix + "4.score") }
}
for (const number of process.argv.slice(3)) {
  const n = Number(number)
  assert.ok(Number.isInteger(n) && n >= 1 && n <= pairs.length)
  assert.ok(existsSync(join(root, "pair-" + n + "-4.finished")))
  console.error(n, score(n))
}
if (process.argv.length === 3) for (let n = 1; n <= pairs.length; n++) console.log(JSON.stringify(summary(n)))

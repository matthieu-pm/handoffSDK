import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { inspect, prompt, receive, sessionContext } from "../dist/index.js"

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url))
const run = (...args) =>
  execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", stdio: "pipe" })
const user = (text) => ({ payload: { type: "user_message", text } })
const assistant = (text) => ({ payload: { type: "assistant_text", text } })
const brief = { brief: true }

function fixture(t, rows) {
  const dir = mkdtempSync(join(tmpdir(), "handoff brief-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const log = join(dir, "events.jsonl")
  writeFileSync(log, rows.map((row) => JSON.stringify(row)).join("\r\n"))
  return { dir, log }
}

test("brief attributes each quote, separates failures from tests and deduplicates recent dialogue", async (t) => {
  const { log } = fixture(t, [
    user("Fix retries. Keep the public API."),
    assistant("I tried a timer. It failed on 429. We chose Retry-After."),
    assistant("pnpm test failed on redirects. After the patch 24 tests passed."),
    user("Keep  the public API! Next: run the smoke test."),
    assistant("The demo is ready."),
  ])
  const context = await sessionContext("carbon", log, brief)
  assert.deepEqual(context, await sessionContext("carbon", log, brief))
  assert.equal(context.goal, "Fix retries. Keep the public API.")
  assert.equal(context.next, "Next: run the smoke test.")
  assert.deepEqual(
    context.messages.map((m) => m.text),
    [
      "Decisions:\n- [assistant #2] We chose Retry-After.",
      "Constraints:\n- [user #4] Keep  the public API!",
      "Failed attempts:\n- [assistant #2] I tried a timer. It failed on 429.",
      "Test results:\n- [assistant #3] pnpm test failed on redirects.\n- [assistant #3] After the patch 24 tests passed.",
      "Outstanding work:\n- [user #4] Next: run the smoke test.",
      "Recent dialogue:\n- [assistant #5] The demo is ready.",
    ],
  )
  const options = { goal: "Review", next: "", services: ["github"] }
  assert.deepEqual(await sessionContext("carbon", log, { ...brief, ...options }), {
    ...context,
    ...options,
  })
  const compact = await sessionContext("carbon", log, { compact: true })
  assert.match(
    compact.messages.map((m) => m.text).join("\n"),
    /Attempts:\n- assistant: I tried a timer/,
  )
  assert.equal((await sessionContext("carbon", log, { brief: false })).messages.length, 5)
})

test("brief recognizes Markdown headings, inline labels and unchecked items", async (t) => {
  const { log } = fixture(t, [
    user("Migrate to Next.js."),
    assistant(
      "## Decisions\r\n- Next.js router\n**Constraints:**\n- Node 24\n## Failed attempts\n1. Polling\n## Test results\n- 7/7\n### Outstanding work\n- Review deployment",
    ),
    assistant("Test results: 12/12. I will run the remaining tests.\n- [ ] Verify on Windows"),
  ])
  const context = await sessionContext("carbon", log, brief)
  const [decisions, constraints, failures, results, work] = context.messages
  assert.match(decisions.text, /Decisions:\n- \[assistant #2\] Next\.js router/)
  assert.match(constraints.text, /Constraints:.*Node 24/s)
  assert.match(failures.text, /Failed attempts:.*Polling/s)
  assert.match(results.text, /Test results:.*7\/7.*12\/12/s)
  assert.doesNotMatch(results.text, /will run/)
  assert.match(work.text, /Outstanding work:.*Review deployment.*Verify on Windows/s)
  assert.equal(context.next, "[ ] Verify on Windows")
})

test("requirements and plans are not test results, and overrides preserve quoted history", async (t) => {
  const { log } = fixture(t, [
    user("Tests must pass on Windows. Do not retry failed requests."),
    assistant("Next: rerun failed tests. I tried a timer and it worked."),
  ])
  const context = await sessionContext("carbon", log, { ...brief, next: "Verify on Linux" })
  assert.equal(context.next, "Verify on Linux")
  const text = context.messages.map((m) => m.text).join("\n")
  assert.match(text, /Constraints:.*Tests must pass.*Do not retry/s)
  assert.match(text, /Outstanding work:.*Next: rerun failed tests/s)
  assert.doesNotMatch(text, /Test results:|Failed attempts:/)
})

const hidden = "Next: private"
const secret = "ghp_" + "Z".repeat(36)
const visible = "Tests passed with " + secret
const codex = (role, content, extra) => ({
  type: "response_item",
  payload: { type: "message", role, content, ...extra },
})
const claude = (role, content) => ({ type: role, message: { role, content } })
for (const [format, rows] of Object.entries({
  carbon: [
    { ...assistant(hidden), subagent: {} },
    { payload: { type: "tool_call_completed", text: hidden } },
    user("Ship " + secret),
    assistant(visible),
  ],
  codex: [
    codex("developer", hidden),
    codex("user", "<environment_context>" + hidden),
    codex("assistant", hidden, { channel: "analysis" }),
    codex("assistant", hidden, { recipient: "tools" }),
    { type: "response_item", payload: { type: "function_call_output", output: hidden } },
    codex("user", "Ship " + secret),
    codex("assistant", [
      { type: "reasoning", text: hidden },
      { type: "output_text", text: visible },
    ]),
  ],
  claude: [
    { ...claude("assistant", hidden), isSidechain: true },
    { ...claude("user", hidden), isMeta: true },
    claude("user", [{ type: "tool_result", text: hidden }]),
    claude("user", "Ship " + secret),
    claude("assistant", [
      { type: "thinking", text: hidden },
      { type: "text", text: visible },
    ]),
  ],
})) {
  test(format + " briefs use only redacted visible blocks and no log metadata", async (t) => {
    const { log } = fixture(
      t,
      rows.map((row) => ({ ...row, sessionId: "private" })),
    )
    const context = await sessionContext(format, log, brief)
    assert.equal(context.goal, "Ship [REDACTED]")
    assert.equal(context.next, "")
    assert.equal(
      context.messages[0].text,
      "Test results:\n- [assistant #2] Tests passed with [REDACTED]",
    )
    assert.doesNotMatch(JSON.stringify(context), /private|ZZZZ|events\.jsonl/)
    const edited = await sessionContext(format, log, { ...brief, goal: secret, next: secret })
    assert.equal(edited.goal, "[REDACTED]")
    assert.equal(edited.next, "[REDACTED]")
  })
}

test("long histories keep the first and newest evidence, with bounded Unicode excerpts", async (t) => {
  const { log } = fixture(t, [
    user("Fix retries."),
    ...Array.from({ length: 600 }, (_, i) => assistant("Decision " + i + " " + "🐛".repeat(500))),
    ...Array.from({ length: 6 }, (_, i) => user("Update " + i)),
  ])
  const context = await sessionContext("carbon", log, brief)
  assert.ok(Buffer.byteLength(JSON.stringify(context)) < 16384)
  assert.deepEqual(
    context.messages[0].text.match(/Decision \d+/g),
    [0, 596, 597, 598, 599].map((n) => "Decision " + n),
  )
  assert.deepEqual(
    context.messages[1].text.match(/Update \d+/g),
    [2, 3, 4, 5].map((n) => "Update " + n),
  )
  assert.ok(context.messages.every((m) => m.text.isWellFormed()))
  await assert.rejects(sessionContext("carbon", log, { ...brief, next: "x".repeat(524288) }), /512 KiB/)
})

test("brief fails closed for ambiguous logs and incompatible modes", async (t) => {
  const { dir, log } = fixture(t, [{ payload: { type: "tool_call_completed", text: hidden } }])
  await assert.rejects(sessionContext("carbon", log, brief), /No dialogue/)
  writeFileSync(log, JSON.stringify({ payload: { type: "turn_replayed" } }))
  await assert.rejects(sessionContext("carbon", log, brief), /Edited conversation/)
  await assert.rejects(
    sessionContext("carbon", log, { ...brief, compact: true }),
    /--compact or --brief/,
  )
  assert.throws(() => run("transcript", log, "--brief", "--compact"), /--compact or --brief/)
  assert.throws(
    () => run("capture", "--workspace", dir, "--context", log, "--brief"),
    /--context on its own/,
  )
  assert.throws(() => run("send", "task.handoff", "--brief"), /Unexpected --brief/)
})

test(
  "transcript, capture and loopback send preserve the same editable brief",
  { timeout: 30000 },
  async (t) => {
    const { dir, log } = fixture(t, [user("Do not publish."), assistant(visible + ". Next: polish.")])
    const git = (...args) => execFileSync("git", args, { cwd: dir })
    git("init", "--template=", "-q")
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=empty-hooks",
      "commit",
      "-qm",
      "base",
      "--allow-empty",
    )
    const flags = [
      "--brief",
      "--format",
      "carbon",
      "--goal",
      "Review",
      "--next",
      "",
      "--service",
      "github",
    ]
    const expected = JSON.parse(run("transcript", log, ...flags))
    assert.deepEqual(
      expected,
      await sessionContext("carbon", log, {
        ...brief,
        goal: "Review",
        next: "",
        services: ["github"],
      }),
    )
    const capture = ["--workspace", dir, "--session", log, ...flags]
    const file = join(dir, "task.handoff")
    run("capture", file, ...capture)
    assert.deepEqual((await inspect(file)).context, expected)
    assert.match(await prompt(file), /Test results/)
    const out = join(dir, "received.handoff")
    const sender = spawn(process.execPath, [cli, "send", "--host", "127.0.0.1", ...capture])
    t.after(() => {
      if (sender.exitCode === null) sender.kill()
    })
    const closed = once(sender, "close")
    let errors = ""
    sender.stderr.on("data", (chunk) => {
      errors += chunk
    })
    const lines = createInterface({ input: sender.stdout })
    const { value } = await lines[Symbol.asyncIterator]().next()
    assert.ok(value, errors)
    await receive(value, out)
    assert.equal((await closed)[0], 0, errors)
    assert.deepEqual((await inspect(out)).context, expected)
  },
)

test("numbered instructions keep all five slots for their text", async (t) => {
  const lines = [
    "Preserve staging.",
    "Keep local edits.",
    "Stay offline.",
    "Run checks.",
    "Stop on conflict.",
  ]
  const { log } = fixture(t, [
    user("Fix retries."),
    user("## Constraints\n" + lines.map((line, i) => "  " + (i + 1) + ". " + line).join("\n")),
  ])
  const { messages } = await sessionContext("carbon", log, brief)
  assert.equal(
    messages[0].text,
    "Constraints:\n" + lines.map((line) => "- [user #2] " + line).join("\n"),
  )
})

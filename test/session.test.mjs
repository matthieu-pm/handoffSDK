import assert from "node:assert/strict"
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { transcript } from "../dist/core.js"
import { discoverSessions, sessionContext } from "../dist/session.js"

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "handoff-sessions-"))
  const workspace = join(home, "repo")
  mkdirSync(workspace)
  t.after(() => rmSync(home, { recursive: true, force: true }))
  function log(name, rows, time = 1) {
    const path = join(home, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n"))
    utimesSync(path, time, time)
    return path
  }
  return { home, workspace, log }
}

function isolate(t, home, overrides) {
  const original = { ...process.env }
  const keys = Object.keys(original).filter((key) => /^(CODEX|CLAUDE|CARBON)_/.test(key))
  for (const key of keys) delete process.env[key]
  Object.assign(process.env, { HOME: home, ...overrides })
  t.after(() => {
    for (const key of Object.keys(overrides)) delete process.env[key]
    Object.assign(process.env, original)
  })
  assert.equal(homedir(), home)
}

const meta = (cwd, id) => ({ type: "session_meta", payload: { cwd, id } })
const codex = (role, content) => ({ type: "response_item", payload: { type: "message", role, content } })
const claude = (role, content) => ({ type: role, message: { role, content } })
const carbon = (type, text) => ({ payload: { type, text } })

test("discovers exact workspace matches across formats, active then newest", async (t) => {
  const { home, workspace, log } = fixture(t)
  const codexLog = log(".codex/sessions/2026/01/01/rollout-one.jsonl", [meta(workspace, "one")], 1)
  const claudeLog = log(
    ".claude/projects/-repo/two.jsonl",
    [
      { type: "file-history-snapshot" },
      { ...claude("user", "hello"), cwd: workspace, sessionId: "two" },
    ],
    2,
  )
  const carbonLog = log(
    ".carbon/sessions/three/events.jsonl",
    [{ payload: { type: "session_started", worktreePath: workspace, sessionId: "three" } }],
    3,
  )
  const recent = log(".codex/sessions/recent.jsonl", [meta(workspace, "recent")], 10)
  const older = log(".claude/projects/-repo/older.jsonl", [{ cwd: workspace }], 8)
  const wrong = log(".codex/sessions/wrong.jsonl", [meta(workspace + "-fork", "wrong")], 20)
  log(".claude/projects/-repo/nested.jsonl", [{ cwd: join(workspace, "src") }])
  log(".claude/projects/-repo/no-cwd.jsonl", [claude("user", workspace)])
  log(".claude/projects/-repo/subagents/agent.jsonl", [{ cwd: workspace }])
  log(".claude/projects/-repo/side.jsonl", [{ cwd: workspace, isSidechain: true }])
  const agent = meta(workspace, "agent")
  agent.payload.source = { subagent: {} }
  log(".codex/sessions/agent.jsonl", [agent])
  log(".carbon/sessions/bad.jsonl", [{ cwd: home, projectPath: workspace }])
  log(".carbon/sessions/tool.jsonl", [{ payload: { type: "tool_call", cwd: workspace } }])
  symlinkSync(recent, join(home, ".codex/sessions/link.jsonl"))
  isolate(t, home, {
    CODEX_THREAD_ID: "one",
    CODEX_SESSION_PATH: wrong,
    CLAUDE_CODE_SESSION_ID: "two",
    CARBON_SESSION_ID: "three",
  })
  assert.deepEqual(await discoverSessions(workspace + "/."), [
    { format: "carbon", path: carbonLog, active: true },
    { format: "claude", path: claudeLog, active: true },
    { format: "codex", path: codexLog, active: true },
    { format: "codex", path: recent, active: false },
    { format: "claude", path: older, active: false },
  ])
})

test("respects configured roots and explicit paths without duplicates or bypassing metadata", async (t) => {
  const { home, workspace, log } = fixture(t)
  const one = log("custom/sessions/rollout-id.jsonl", [meta(workspace)], 1)
  const two = log("config/projects/test/two.jsonl", [{ cwd: workspace }], 2)
  const three = log(
    "elsewhere/events.jsonl",
    [{ cwd: workspace, ...carbon("user_message", "hello") }],
    3,
  )
  log("data/sessions/missing.jsonl", [carbon("user_message", "hello")])
  log(".codex/sessions/default.jsonl", [meta(workspace)])
  isolate(t, home, {
    CODEX_HOME: join(home, "custom"),
    CLAUDE_CONFIG_DIR: join(home, "config"),
    CARBON_HOME: join(home, "data"),
    CODEX_SESSION_ID: "id",
    CLAUDE_TRANSCRIPT_PATH: two,
    CARBON_SESSION_PATH: three,
  })
  assert.deepEqual(await discoverSessions(workspace), [
    { format: "carbon", path: three, active: true },
    { format: "claude", path: two, active: true },
    { format: "codex", path: one, active: true },
  ])
  assert.deepEqual(await discoverSessions(home), [])
})

const rows = {
  codex: [
    codex("developer", "private"),
    codex("user", [
      { type: "input_text", text: "Fix retries." },
      { type: "image", text: "private" },
    ]),
    { type: "event_msg", payload: { type: "user_message", message: "duplicate" } },
    { type: "response_item", payload: { type: "function_call_output", output: "private" } },
    codex("assistant", [
      { type: "reasoning", text: "private" },
      { type: "output_text", text: "Done." },
    ]),
  ],
  claude: [
    { ...claude("user", "private"), isMeta: true },
    { ...claude("assistant", "private"), isSidechain: true },
    claude("user", "Fix retries."),
    claude("user", [{ type: "tool_result", text: "private" }]),
    claude("assistant", [
      { type: "thinking", text: "private" },
      { type: "text", text: "Done." },
    ]),
  ],
  carbon: [
    { ...carbon("user_message", "Fix retries."), subagent: null },
    { ...carbon("assistant_text", "private"), subagent: { id: "other" } },
    carbon("tool_call_completed", "private"),
    carbon("assistant_text", "Done."),
  ],
}

for (const [format, events] of Object.entries(rows)) {
  test(format + " keeps only the same visible messages as the Blood importer", async (t) => {
    const path = fixture(t).log("events.jsonl", events)
    const context = await sessionContext(format, path, { compact: false })
    assert.deepEqual(context, {
      goal: "Fix retries.",
      messages: [
        { role: "user", text: "Fix retries." },
        { role: "assistant", text: "Done." },
      ],
      next: "",
      services: [],
    })
    assert.deepEqual(context.messages, await transcript(format, path))
  })
}

test("creates deterministic editable sections, excluding injected setup and honoring overrides", async (t) => {
  const path = fixture(t).log("events.jsonl", [
    codex("user", "# AGENTS.md instructions for /private"),
    {
      type: "response_item",
      payload: { ...codex("assistant", "Next: private").payload, channel: "analysis" },
    },
    codex("user", "<environment_context>private</environment_context>"),
    codex("user", "Fix retries. Keep the public API unchanged."),
    codex("assistant", "I tried a timer. It failed on 429. We decided to use Retry-After."),
    codex("assistant", "Next: run the retry tests."),
  ])
  const context = await sessionContext("codex", path, { compact: true })
  assert.deepEqual(context, await sessionContext("codex", path, { compact: true }))
  assert.equal(context.goal, "Fix retries. Keep the public API unchanged.")
  assert.match(context.next, /run the retry tests/)
  const text = context.messages.map((m) => m.text).join("\n")
  assert.doesNotMatch(text, /private/)
  assert.match(text, /Decisions:[^]*decided to use Retry-After/)
  assert.match(text, /Constraints:[^]*Keep the public API unchanged/)
  assert.match(text, /Attempts:[^]*tried a timer[^]*failed on 429/)
  assert.match(text, /Next steps:[^]*run the retry tests/)
  const options = { goal: "Verify retries", next: "Review the diff", services: ["github"] }
  const edited = await sessionContext("codex", path, { compact: true, ...options })
  assert.deepEqual(edited, { ...context, ...options })
  edited.messages[0].text = "Revised."
  assert.notDeepEqual(edited.messages, context.messages)
})

test("streams past 32 MiB of tools and compacts oversized visible history automatically", async (t) => {
  const path = fixture(t).log("long.jsonl", [
    carbon("user_message", "Fix retries."),
    carbon("assistant_text", "We chose exponential backoff."),
  ])
  const tool = "\n" + JSON.stringify(carbon("tool_call_completed", "private".repeat(150000)))
  for (let i = 0; i < 33; i++) appendFileSync(path, tool)
  for (let i = 0; i < 600; i++)
    appendFileSync(
      path,
      "\n" + JSON.stringify(carbon("assistant_text", "I tried " + i + " " + "x".repeat(1000))),
    )
  appendFileSync(path, "\n" + JSON.stringify(carbon("assistant_text", "Next: test the final case.")))
  const context = await sessionContext("carbon", path, {})
  const json = JSON.stringify(context)
  assert.ok(Buffer.byteLength(json) < 16384)
  assert.equal(context.goal, "Fix retries.")
  assert.match(json, /exponential backoff/)
  assert.match(json, /I tried 599/)
  assert.doesNotMatch(json, /private/)
  assert.match(context.next, /test the final case/)
})

test("rejects empty dialogue, invalid logs and ambiguous Carbon replays", async (t) => {
  const { log } = fixture(t)
  const path = log("events.jsonl", [carbon("tool_call_completed", "private")])
  await assert.rejects(sessionContext("carbon", path, {}), /No dialogue/)
  writeFileSync(path, "invalid private data")
  await assert.rejects(sessionContext("carbon", path, {}), /^Error: Invalid JSON in session log$/)
  log("events.jsonl", [...rows.carbon, carbon("turn_replayed")])
  await assert.rejects(sessionContext("carbon", path, { compact: true }), /Edited conversation/)
})

test("extracts multiline Markdown sections and preserves recent unclassified dialogue", async (t) => {
  const path = fixture(t).log("notes.jsonl", [
    claude("user", "Review routing."),
    claude(
      "assistant",
      "## Decisions\n- Next.js router\n**Constraints:**\n- Node 24\nAttempts:\n- Manual smoke test\nNext steps:\n- Check redirects",
    ),
    claude("user", "Focus on the home page."),
    claude("assistant", "The page is blank."),
  ])
  const context = await sessionContext("claude", path, { compact: true })
  assert.equal(context.goal, "Review routing.")
  assert.match(context.next, /Check redirects/)
  assert.match(context.messages[0].text, /Decisions:[^]*Next.js router/)
  assert.match(context.messages[1].text, /Constraints:[^]*Node 24/)
  assert.match(context.messages[2].text, /Attempts:[^]*Manual smoke test/)
  assert.deepEqual(context.messages.slice(-2), [
    { role: "user", text: "Focus on the home page." },
    { role: "assistant", text: "The page is blank." },
  ])
})

test("counts UTF-8 bytes and the full context envelope against the capture limit", async (t) => {
  const path = fixture(t).log("big.jsonl", [
    codex("user", "Explain the bug."),
    codex("assistant", "🐛".repeat(131050)),
  ])
  const context = await sessionContext("codex", path, { goal: "Summary".repeat(80) })
  assert.ok(Buffer.byteLength(JSON.stringify(context)) < 512 * 1024)
  assert.ok(context.messages.every((message) => message.text.isWellFormed()))
  await assert.rejects(sessionContext("codex", path, { next: "x".repeat(524288) }), /512 KiB/)
})

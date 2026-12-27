import { spawnSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"

const usage = { input_tokens: 7, output_tokens: 5 }
const expected = { input: 7, output: 5, total: 12 }
const frame = data => "data: " + JSON.stringify(data) + "\r\n\r\n"
const chat = frame({ usage: { prompt_tokens: 7, completion_tokens: 5 } })
const done = "data: [DONE]\n\n"
const start = frame({ type: "message_start", message: { usage: { input_tokens: 7, output_tokens: 1 } } })
const delta = frame({ type: "message_delta", usage: { output_tokens: 5 } })
const stop = frame({ type: "message_stop" })
const response = type => frame({ type, response: { usage } })
const json = (usage, result = null) => [["responses", false, JSON.stringify({ usage })], result]
const stream = (api, text, result = null) => [[api, true, text], result]

const meter = {
  standard: json(usage, expected),
  aggregate: json({ total_tokens: 4 }, { input: 0, output: 0, total: 4 }),
  missing: json({ input_tokens: 5 }),
  fractional: json({ ...usage, input_tokens: 0.1 }),
  negative: json({ ...usage, output_tokens: -1 }),
  unsafe: json({ ...usage, output_tokens: 2 ** 53 }),
  empty: json({ input_tokens: 0, output_tokens: 0 }),
  inconsistent: json({ ...usage, total_tokens: 11 }),
  reported: json({ ...usage, total_tokens: 15 }, { ...expected, total: 15 }),
  cache: json({ ...usage, cache_creation_input_tokens: 3, cache_read_input_tokens: 2 },
    { input: 12, output: 5, total: 17 }),
  invalidCache: json({ ...usage, cache_read_input_tokens: -1 }),
  chat: stream("chat", chat + done, expected),
  truncated: stream("chat", chat),
  malformed: stream("chat", "data: {\n\n" + chat + done),
  late: stream("chat", chat + done + chat),
  messages: stream("messages", start + frame({ text: "é" }) + delta + stop, expected),
  missingDeltaOutput: stream("messages", start + frame({ type: "message_delta", usage: {} }) + stop),
  missingStop: stream("messages", start + delta),
  completed: stream("responses", response("response.completed"), expected),
  incomplete: stream("responses", response("response.incomplete"), expected),
  error: stream("responses", response("response.failed") + response("response.completed")),
}

const user = text => ({ payload: { type: "user_message", text } })
const assistant = text => ({ payload: { type: "assistant_text", text } })
const claude = content => ({ type: "user", message: { role: "user", content } })
const codex = fields => ({ type: "response_item", payload: { type: "message", role: "assistant", content: "ok", ...fields } })
const ok = [{ role: "assistant", text: "ok" }]
const notes = (rows, expected) => [["carbon", rows, true], expected]
const brief = {
  direct: [["carbon", [assistant("ok")]], ok],
  subagent: [["carbon", [{ ...user("hidden"), subagent: "child" }, assistant("ok")]], ok],
  meta: [["carbon", [{ ...user("hidden"), isMeta: true }, assistant("ok")]], ok],
  replay: [["carbon", [assistant("ok"), { payload: { type: "turn_replayed" } }]], "edited"],
  sidechain: [["claude", [{ ...claude("hidden"), isSidechain: true }, claude("hi")]], [{ role: "user", text: "hi" }]],
  blocks: [["claude", [claude([{ type: "tool_result", text: "hidden" }, { type: "input_text", text: "hi" }])]],
    [{ role: "user", text: "hi" }]],
  setup: [["claude", [claude(" <environment_context>"), claude("<turn_aborted>"), claude("# AGENTS.md instructions for somewhere"),
    claude("<system-reminder>"), claude("hi")]], [{ role: "user", text: "hi" }]],
  private: [["codex", [codex({ channel: "analysis" }), codex({ recipient: "tool" }), codex({ recipient: "all" })]], ok],
  redaction: [["carbon", [user("Bearer abcdefghijklmnop")]], [{ role: "user", text: "[REDACTED]" }]],
  duplicate: notes([user("Must keep this."), assistant("MUST  keep this!")],
    ["Constraints:\n- [assistant #2] MUST  keep this!"]),
  reclassified: notes([user("Decisions:\nLocal storage"), assistant("Constraints:\nLocal storage")],
    ["Constraints:\n- [assistant #2] Local storage"]),
  priority: notes([user("Decisions:\nLocal storage"), assistant("Local storage")],
    ["Decisions:\n- [user #1] Local storage"]),
  bounded: notes(Array.from({ length: 8 }, (_, i) => user("Must keep " + i)),
    ["Constraints:\n" + [0, 4, 5, 6, 7].map(i => "- [user #" + (i + 1) + "] Must keep " + i).join("\n")]),
  recent: notes([assistant("one. two. three. four. five.")],
    ["Recent dialogue:\n" + ["two.", "three.", "four.", "five."].map(s => "- [assistant #1] " + s).join("\n")]),
  categories: notes([user("Next: ship"), assistant("Tests passed.")],
    ["Test results:\n- [assistant #2] Tests passed.", "Outstanding work:\n- [user #1] Next: ship"]),
}

const runners = {
  meter: `import { UsageMeter } from "./src/provider.js"
    function run([api, stream, text]) {
      const meter = new UsageMeter(stream, api)
      for (const byte of Buffer.from(text)) meter.write(Buffer.of(byte))
      const result = meter.finish()
      return result === null ? "unexpected null" : result
    }`,
  brief: `import { sessionContext } from "./src/session.js"
    async function run([format, path, brief]) {
      try {
        const { messages } = await sessionContext(format, path, { brief })
        return brief ? messages.map(m => m.text) : messages
      } catch (e) {
        if (e.message.startsWith("Edited conversation")) return "edited"
        throw e
      }
    }`,
}

export function replay(dir, regression) {
  const root = realpathSync(dir)
  const child = spawnSync(process.execPath, [
    "--permission", "--allow-fs-read=" + join(root, "src"), "--allow-fs-read=" + join(root, "replays"),
    "--input-type=module", "-e", regression.toString(),
  ], { cwd: dir, env: {}, timeout: 30000, killSignal: "SIGKILL" })
  return child.status === 0
}

export function grade(name, dir) {
  const cases = Object.entries(name === "meter" ? meter : brief)
  const root = realpathSync(mkdtempSync(join(tmpdir(), "checks-")))
  try {
    const inputs = cases.map(([key, [args]]) => {
      if (name === "meter") return args
      const [format, rows, brief] = args
      const file = join(root, key)
      writeFileSync(file, rows.map(row => JSON.stringify(row)).join("\n"))
      return [format, file, brief]
    })
    const child = spawnSync(process.execPath, [
      "--permission", "--allow-fs-read=" + join(realpathSync(dir), "src"), "--allow-fs-read=" + root,
      "--input-type=module", "-e", runners[name] + `
        const answers = []
        for (const args of ${JSON.stringify(inputs)}) {
          try { answers.push(await run(args)) } catch { answers.push("exception") }
        }
        console.log(JSON.stringify(answers))`,
    ], { cwd: dir, env: {}, encoding: "utf8", timeout: 5000, killSignal: "SIGKILL" })
    let answers
    if (child.status === 0) {
      try { answers = JSON.parse(child.stdout) } catch {}
    }
    const valid = Array.isArray(answers) && answers.length === cases.length
    const failed = cases.flatMap(([key, [, expected]], i) =>
      valid && isDeepStrictEqual(answers[i], expected) ? [] : [key])
    return { valid, total: cases.length, passed: cases.length - failed.length, failed }
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
}

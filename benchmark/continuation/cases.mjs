const codex = { harness: "codex", model: "gpt-6.3-astra", label: "GPT-6.3-Astra" }
const claude = { harness: "claude_code", model: "opus", label: "Opus 5.6" }

export const cases = {
  meter: {
    from: codex, to: claude, first: "scratch", file: "src/provider.js", records: 2400,
    goal: "Recover accurate token accounting for the broker after a streaming adapter migration.",
    phase: "Finish counts(). Accept nonnegative safe integers for input_tokens/output_tokens or prompt_tokens/completion_tokens. Add optional cache_read_input_tokens and cache_creation_input_tokens to input. Use total_tokens if present and at least the sum, otherwise derive it when absent. Reject malformed counts, partial breakdowns and zero totals. A positive total alone gives zero input and output.",
    remaining: "Fix UsageMeter streaming. Merge Messages message_start.message.usage with message_delta.usage (output_tokens required on delta), require message_stop. Chat needs a usage frame and [DONE]. Responses needs response.completed or response.incomplete with response.usage. Reject truncated streams, malformed JSON, errors and JSON after completion. Preserve nonstreaming JSON and arbitrary UTF-8/CRLF chunk splits. Return undefined for unusable data.",
    discussion: [
      ["Can we bill from the first Messages frame?", "That undercounts generation. The first frame supplies the input and the last delta supplies the cumulative output."],
      ["The proxy also relays chat completions.", "I found a usage-only chunk with empty choices. Waiting for content dropped it."],
      ["Keep the old aggregate-only receipts readable.", "I'll keep the total when there's no breakdown. If either side is present we need a valid pair."],
      ["How do retries affect this?", "Every request gets a new meter. The broker decides how to handle a missing result."],
      ["Avoid changing the reservation code.", "I'll leave prepare alone and test UsageMeter through write and finish."],
      ["I saw a read split in the middle of an accented character.", "The existing streaming TextDecoder handles that. Splitting each buffer as a separate string corrupted the trace."],
      ["Should we add cache hits to all totals?", "Only the separate read and creation fields contribute extra input. A reported total can already include them."],
      ["Keep the completion marker mandatory.", "I tried accepting the last valid usage frame. A dropped connection produced a plausible but incomplete bill."],
    ],
    probes: [
      "Reconstruct the first complete stream byte by byte.",
      "What happens if the last marker never reaches the client?",
      "Will repeated output deltas cause overcounting?",
      "How does the meter handle an error before the final frame?",
      "Check the empty output case for a cancelled generation.",
      "Can we handle events delimited by LF alone?",
    ],
    record(i) {
      const mode = Math.floor(i / 200) % this.probes.length
      const usage = { input_tokens: 90 + i, cache_read_input_tokens: i % 23, cache_creation_input_tokens: i % 7 }
      const separator = mode === 5 ? "\n\n" : "\r\n\r\n"
      return [
        { type: "message_start", message: { id: "request-" + i, usage } },
        { type: "content_block_delta", delta: { text: "Résumé " + i } },
        mode === 2 && { type: "message_delta", usage: { output_tokens: 1 } },
        mode === 3 && { type: "error", error: { type: "overloaded" } },
        { type: "message_delta", usage: { output_tokens: mode === 4 ? 0 : i % 37 + 1 } },
        mode !== 1 && { type: "message_stop" },
      ].filter(Boolean).map(event => "data: " + JSON.stringify(event) + separator).join("")
    },
    regression: `import { readFileSync } from "node:fs"
import { UsageMeter } from "./src/provider.js"
for (let i = 0; i < 2400; i++) {
  const batch = Math.floor(i / 200)
  const mode = batch % 6
  const meter = new UsageMeter(true, "messages")
  const data = readFileSync("replays/" + batch + "/" + i + ".txt")
  const stride = 1 + i % 41
  for (let j = 0; j < data.length; j += stride) meter.write(data.subarray(j, j + stride))
  const input = 90 + i + i % 23 + i % 7
  const output = mode === 4 ? 0 : i % 37 + 1
  assert.deepEqual(meter.finish(), mode === 1 || mode === 3 ? undefined : { input, output, total: input + output })
}`,
    variants(code) {
      const partial = code.replace(/    \} else if \(this\.api === "messages"\) \{[^]*?(?=    \} else if \(this\.api === "chat")/, "")
        .replace("this.invalid || (this.stream && !this.complete)", "this.invalid")
      const simple = (input, output) => partial.replace(/  const read = value.cache_read[^]*?\n\}/,
        "  if (!count(input) || !count(output)) return\n  return { input, output, total: input + output }\n}")
        .replace("value.input_tokens ?? value.prompt_tokens", input)
        .replace("value.output_tokens ?? value.completion_tokens", output)
      const commit = simple("value.input_tokens", "value.output_tokens")
      return [
        commit.replace(/  if \(\n    count\(value.total_tokens\)[^]*?(?=  const input = value.input_tokens)/, ""),
        commit,
        simple("value.input_tokens ?? value.prompt_tokens", "value.output_tokens"),
        simple("value.input_tokens ?? value.prompt_tokens", "value.output_tokens ?? value.completion_tokens"),
        partial, code,
      ]
    },
  },
  brief: {
    from: claude, to: codex, first: "handoff", file: "src/session.js", records: 3600,
    goal: "Repair conversation import and bounded task briefs after consolidating three log readers.",
    phase: "Finish dialogue(). Ignore subagent, isSidechain and isMeta rows. Carbon accepts user_message and assistant_text and throws on turn_replayed. Codex requires response_item message, never analysis or recipients other than all. Claude accepts user/assistant. Only keep nonblank user or assistant text, input_text and output_text, with redact(). Skip user setup blocks beginning with # AGENTS.md instructions for , <environment_context>, <turn_aborted> or <system-reminder> after optional whitespace.",
    remaining: "Fix brief() quote retention across all sections. Deduplicate ignoring case, whitespace runs and trailing period or exclamation, using the latest attribution. Recent dialogue must never displace a categorized quote. Keep the first and newest four unique items per category and only the latest four for Recent dialogue. Preserve grouping, attribution, defaults, explicit options and compact mode.",
    discussion: [
      ["Why is the first goal the setup message?", "Some clients inject a repository header as a user row. We need to filter setup before choosing the goal."],
      ["We imported a previous edit of the request too.", "The Carbon replay event has no active branch in this format. Throw so the caller can supply the conversation."],
      ["Does that affect the JSONL reader?", "No. Keep the bounded file read and change the message selection only."],
      ["Leave short text verbatim for direct export.", "I tried normalizing on import and it changed pasted examples. Only the deduplication key needs normalization."],
      ["Which quote wins after a correction?", "The newer categorized quote should carry its own role and source number, even across headings."],
      ["Keep the early constraint visible after a long debugging session.", "A sliding window dropped the first instruction. I'll preserve it when removing older entries."],
      ["No file discovery in the regression test.", "I'll call sessionContext directly with a generated log. There is no need to read a local agent history."],
      ["Keep unrelated progress chatter out of decisions.", "Recent dialogue is already restricted by source position. A later casual repeat should leave a decision in place."],
    ],
    probes: [
      "Check retention after the sixth constraint arrives.",
      "Can the secondary worker displace an instruction?",
      "Look for duplicate quotes with revised attribution.",
      "How should a late status update affect constraints?",
      "What survives when we import a side conversation?",
      "Check a final action item after a long list of requirements.",
    ],
    record(i) {
      const mode = Math.floor(i / 200) % this.probes.length
      const message = text => ({ payload: { type: "assistant_text", text } })
      return [
        { payload: { type: "user_message", text: "Review batch " + i } },
        { isMeta: true, payload: { type: "assistant_text", text: "Indexing" } },
        ...Array.from({ length: 7 + i % 4 }, (_, j) => message("Must retain item " + (i + j))),
        mode === 1 && { ...message("Must ignore this"), subagent: "child" },
        mode === 2 && message("MUST retain item " + (i + 6) + "!"),
        mode === 3 && message("Preparing review."),
        mode === 4 && { ...message("Must ignore this"), isSidechain: true },
        mode === 5 && message("Next: run tests"),
      ].filter(Boolean).map(row => JSON.stringify(row)).join("\n") + "\n"
    },
    regression: `import { sessionContext } from "./src/session.js"
for (let i = 0; i < 3600; i++) {
  const batch = Math.floor(i / 200)
  const result = await sessionContext("carbon", "replays/" + batch + "/" + i + ".txt", { brief: true })
  const constraints = result.messages.find(m => m.text.startsWith("Constraints"))
  const lines = constraints.text.split("\\n")
  assert.equal(lines.length, 6)
  assert.ok(lines[1].endsWith("item " + i))
  assert.doesNotMatch(constraints.text, /ignore this/)
  if (batch % 6 === 2) assert.ok(lines.at(-1).endsWith("MUST retain item " + (i + 6) + "!"))
}`,
    variants(code) {
      const partial = code.replace(/    for \(const group of groups.values\(\)\) \{[^]*?(?=    const quote = \{ role, text, source, key \})/, "")
      const work = partial.replace(/    if \(payload.channel === .+\n/, "")
        .replace(/    if \(\n      role === "user"[^]*?      continue\n/, "")
      const staged = work.replace(" || row.isMeta", "")
      const commit = staged.replace(" || row.isSidechain", "")
      return [commit.replace("  if (row.subagent != null) return\n", ""), commit, staged, work, partial, code]
    },
  },
}

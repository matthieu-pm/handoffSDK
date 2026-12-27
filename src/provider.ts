import type { Route } from "./broker.js"

type Json = Record<string, unknown>
const object = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0

type Provider = "responses" | "chat" | "messages" | undefined

export function provider(route: Route): Provider {
  if (route.method !== "POST") return
  switch (route.path.split("?")[0]) {
    case "/v1/responses":
      return "responses"
    case "/v1/chat/completions":
      return "chat"
    case "/v1/messages":
      return "messages"
  }
}

const localParts = new Set([
  "message",
  "text",
  "input_text",
  "output_text",
  "function_call",
  "function_call_output",
  "tool_use",
  "tool_result",
  "thinking",
  "redacted_thinking",
])

function localTool(tool: unknown) {
  if (!object(tool)) return false
  return (
    tool.type === "function" ||
    tool.type === "custom" ||
    (tool.type === undefined && object(tool.input_schema))
  )
}

function localInput(body: Json) {
  if ((body.n !== undefined && body.n !== 1) || body.best_of !== undefined) return false
  if (body.background || body.modalities || body.audio || body.web_search_options) return false
  if (
    body.conversation ||
    body.previous_response_id ||
    body.prompt ||
    body.container ||
    body.mcp_servers
  )
    return false
  if (body.tools !== undefined && (!Array.isArray(body.tools) || !body.tools.every(localTool)))
    return false

  const pending = [body.input, body.messages, body.system, body.instructions]
  while (pending.length) {
    const item = pending.pop()
    if (Array.isArray(item)) {
      for (const part of item) pending.push(part)
    } else if (object(item)) {
      if (item.type !== undefined && (typeof item.type !== "string" || !localParts.has(item.type)))
        return false
      if (item.audio || item.image_url || item.file_id) return false
      pending.push(item.content, item.output)
    }
  }
  return true
}

export function prepare(
  body: Buffer,
  models: string[] | undefined,
  api: Provider,
  available: number | null,
): { body: Buffer; reserved: number } | 400 | 403 | 429 {
  const metered = api && available !== null
  if (!models && !metered) return { body, reserved: 0 }

  let data: unknown
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body))
  } catch {
    return 400
  }
  if (!object(data)) return 400
  if (models && (typeof data.model !== "string" || !models.includes(data.model))) return 403

  let reserved = 0
  if (metered) {
    if (!localInput(data)) return 400
    const cap =
      api === "responses"
        ? "max_output_tokens"
        : api === "chat" && !("max_tokens" in data)
          ? "max_completion_tokens"
          : "max_tokens"
    for (const key of ["max_tokens", "max_output_tokens", "max_completion_tokens"]) {
      if (key !== cap && key in data) return 400
    }
    // Reserve one token per input byte plus framing before any upstream I/O.
    const input = body.length + 16
    const output = cap in data ? data[cap] : available - input
    if (!count(output) || output === 0) return cap in data ? 400 : 429
    if (output > available - input) return 429
    data[cap] = output
    if (api === "chat" && data.stream) {
      data.stream_options = {
        ...(object(data.stream_options) ? data.stream_options : {}),
        include_usage: true,
      }
    }
    reserved = input + output
  }
  // Forward exactly what was checked, even if the original JSON repeated keys.
  return { body: Buffer.from(JSON.stringify(data)), reserved }
}

export type Counts = { input: number; output: number; total: number }

function counts(value: unknown): Counts | undefined {
  if (!object(value)) return
  if (
    count(value.total_tokens) &&
    value.total_tokens > 0 &&
    !(
      "input_tokens" in value ||
      "prompt_tokens" in value ||
      "output_tokens" in value ||
      "completion_tokens" in value
    )
  )
    return { input: 0, output: 0, total: value.total_tokens }
  const input = value.input_tokens ?? value.prompt_tokens
  const output = value.output_tokens ?? value.completion_tokens
  const read = value.cache_read_input_tokens ?? 0
  const created = value.cache_creation_input_tokens ?? 0
  if (!count(input) || !count(output) || !count(read) || !count(created)) return
  const sum = input + read + created + output
  const total = value.total_tokens ?? sum
  if (!count(total) || total < sum || total === 0) return
  return { input: input + read + created, output, total }
}

const limit = 8 * 1024 * 1024

export class UsageMeter {
  private decoder = new TextDecoder()
  private buffer = ""
  private invalid = false
  private start?: Json
  private result?: Counts

  private complete = false

  constructor(
    private stream: boolean,
    private api: NonNullable<Provider>,
  ) {}

  write(chunk: Buffer) {
    if (this.invalid) return
    const previous = this.buffer.length
    this.buffer += this.decoder.decode(chunk, { stream: true })
    if (this.stream) {
      const boundary = /\r?\n\r?\n/g
      boundary.lastIndex = Math.max(0, previous - 3)
      let start = 0
      for (const match of this.buffer.matchAll(boundary)) {
        this.event(this.buffer.slice(start, match.index))
        start = match.index + match[0].length
      }
      this.buffer = this.buffer.slice(start)
    }
    if (this.buffer.length > limit) {
      this.invalid = true
      this.buffer = ""
    }
  }

  finish() {
    if (this.invalid) return
    this.buffer += this.decoder.decode()
    if (this.stream) this.event(this.buffer)
    else this.parse(this.buffer)
    return this.invalid || (this.stream && !this.complete) ? undefined : this.result
  }

  private event(event: string) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n")
    if (data === "[DONE]") {
      if (this.api === "chat") this.complete = true
    } else if (data) this.parse(data)
  }

  private parse(text: string) {
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch {
      this.invalid = true
      return
    }
    if (!object(data) || data.error || data.type === "error" || data.type === "response.failed") {
      this.invalid = true
      return
    }
    if (!this.stream) {
      this.result = counts(data.usage)
    } else if (this.complete) {
      this.invalid = true
    } else if (this.api === "messages") {
      if (data.type === "message_start" && object(data.message) && object(data.message.usage))
        this.start = data.message.usage
      if (data.type === "message_delta" && this.start && object(data.usage))
        this.result = counts({ ...this.start, ...data.usage, output_tokens: data.usage.output_tokens })
      if (data.type === "message_stop") this.complete = true
    } else if (this.api === "chat") {
      if (data.usage) this.result = counts(data.usage)
    } else if (
      (data.type === "response.completed" || data.type === "response.incomplete") &&
      object(data.response)
    ) {
      this.result = counts(data.response.usage)
      this.complete = true
    }
  }
}

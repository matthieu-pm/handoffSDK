import { createReadStream } from "node:fs"
import { lstat, readdir, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { redact } from "./secrets.js"
import type { Context } from "./core.js"

type Format = "codex" | "claude" | "carbon"
type Session = { path: string; format: Format; active: boolean }
type Message = Context["messages"][number]
type Row = Record<string, unknown>

const maxContextBytes = 512 * 1024

function object(value: unknown): Row {
  return value && typeof value === "object" ? (value as Row) : {}
}

async function* records(path: string, size: number, headerOnly = false) {
  if (!size) return
  const stream = createReadStream(path, { end: size - 1 })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    let scanned = 0
    for await (const line of lines) {
      if (headerOnly) {
        if (scanned >= 1024 * 1024) return
        scanned += Buffer.byteLength(line) + 1
      }
      if (!line.trim()) continue
      try {
        yield object(JSON.parse(line))
      } catch {
        throw new Error("Invalid JSON in session log")
      }
    }
  } finally {
    lines.close()
    stream.destroy()
  }
}

async function* logs(directory: string): AsyncGenerator<string> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory() && entry.name !== "subagents") yield* logs(path)
    if (entry.isFile() && entry.name.endsWith(".jsonl")) yield path
  }
}

async function metadata(format: Format, path: string, size: number) {
  // A directory name can encode multiple workspace paths. Require explicit session metadata.
  for await (const row of records(path, size, true)) {
    const payload = object(row.payload)
    if (format === "codex") {
      if (row.type !== "session_meta") continue
      if (payload.source === "subagent" || object(payload.source).subagent) return
      return { cwd: payload.cwd, id: payload.id }
    }
    if (format === "claude") {
      if (row.isSidechain) return
      if (row.cwd) return { cwd: row.cwd, id: row.sessionId }
    } else if (row.subagent == null) {
      const session =
        payload.type === "session_started" || payload.type === "session_meta" ? payload : {}
      const cwd =
        row.cwd ??
        session.cwd ??
        row.worktreePath ??
        session.worktreePath ??
        row.workspace ??
        session.workspace ??
        row.projectPath ??
        session.projectPath
      const id = row.sessionId ?? row.session_id ?? session.sessionId ?? session.session_id ?? session.id
      if (cwd) return { cwd, id }
    }
  }
}

function activeSessions(format: Format) {
  const prefixes = format === "claude" ? ["CLAUDE", "CLAUDE_CODE"] : [format.toUpperCase()]
  const values = (...keys: string[]) =>
    prefixes
      .flatMap((prefix) => keys.map((key) => process.env[prefix + "_" + key]))
      .filter((s): s is string => !!s)
  const ids = values("SESSION_ID", "THREAD_ID")
  const files = values(
    "SESSION_PATH",
    "SESSION_FILE",
    "SESSION_LOG",
    "SESSION_LOG_PATH",
    "TRANSCRIPT_PATH",
    "TRANSCRIPT_FILE",
    "ROLLOUT_PATH",
  )
  const paths = new Set(files.map((file) => resolve(file)))
  function matches(path: string, sessionId: unknown) {
    if (paths.has(path)) return true
    if (typeof sessionId === "string") return ids.includes(sessionId)
    const name = basename(path, ".jsonl")
    if (format === "carbon" && name === "events") return ids.includes(basename(dirname(path)))
    return ids.includes(name) || (format === "codex" && ids.some((id) => name.endsWith("-" + id)))
  }
  return { paths, matches, configured: ids.length > 0 || paths.size > 0 }
}

export function hasActiveSessionHint() {
  return (["codex", "claude", "carbon"] as const).some((format) => activeSessions(format).configured)
}

export async function discoverSessions(workspace: string): Promise<Session[]> {
  const env = process.env
  const home = env.HOME || homedir()
  const roots = {
    codex: [join(env.CODEX_HOME || join(home, ".codex"), "sessions")],
    claude: [join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects")],
    carbon: env.CARBON_HOME
      ? [join(env.CARBON_HOME, "sessions")]
      : [join(home, ".carbon/sessions"), join(home, "Library/Application Support/Carbon/sessions")],
  }
  const target = await realpath(workspace)
  const found: (Session & { modified: number })[] = []
  for (const format of Object.keys(roots) as Format[]) {
    const active = activeSessions(format)
    const candidates = new Set(active.paths)
    for (const root of roots[format]) {
      for await (const path of logs(resolve(root))) candidates.add(path)
    }
    for (const path of candidates) {
      const stat = await lstat(path).catch(() => undefined)
      if (!stat?.isFile()) continue
      const meta = await metadata(format, path, stat.size).catch(() => undefined)
      if (typeof meta?.cwd !== "string" || !isAbsolute(meta.cwd)) continue
      if (resolve(meta.cwd) !== target && (await realpath(meta.cwd).catch(() => null)) !== target)
        continue
      found.push({ path, format, active: active.matches(path, meta.id), modified: stat.mtimeMs })
    }
  }
  return found
    .sort(
      (a, b) =>
        Number(b.active) - Number(a.active) || b.modified - a.modified || a.path.localeCompare(b.path),
    )
    .map(({ path, format, active }) => ({ path, format, active }))
}

function* dialogue(format: Format, row: Row): Generator<Message> {
  if (row.subagent != null || row.isSidechain || row.isMeta) return
  const payload = object(row.payload)
  if (format === "carbon") {
    if (payload.type === "turn_replayed")
      throw new Error("Edited conversation. Supply the active messages manually.")
    if (payload.type !== "user_message" && payload.type !== "assistant_text") return
    if (typeof payload.text === "string" && payload.text.trim())
      yield { role: payload.type === "user_message" ? "user" : "assistant", text: redact(payload.text) }
    return
  }
  if (format === "codex") {
    if (row.type !== "response_item" || payload.type !== "message") return
    if (payload.channel === "analysis" || (payload.recipient && payload.recipient !== "all")) return
  } else if (row.type !== "assistant" && row.type !== "user") return

  const { role, content } = format === "codex" ? payload : object(row.message)
  if (role !== "user" && role !== "assistant") return
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content
  if (!Array.isArray(blocks)) return
  for (const block of blocks) {
    const { type, text } = object(block)
    if (type !== "text" && type !== "input_text" && type !== "output_text") continue
    if (typeof text !== "string" || !text.trim()) continue
    if (
      role === "user" &&
      /^\s*(?:# AGENTS\.md instructions for |<environment_context>|<turn_aborted>|<system-reminder>)/.test(
        text,
      )
    )
      continue
    yield { role, text: redact(text) }
  }
}

function excerpt(text: string) {
  const value = text.trim()
  const short = value.length <= 480 ? value : value.slice(0, 360) + " … " + value.slice(-110)
  // Copy short slices so a single quote cannot retain a multi-megabyte log record.
  return Buffer.from(short).toString()
}

const categories = {
  Decisions: /\b(decisions?|decided|chose|chosen|agreed|selected|settled on|will use|opted for)\b/i,
  Constraints:
    /\b(constraints?|must|never|avoid|only|keep|without|cannot|can't|do not|don't|required|limited to)\b/i,
  Attempts:
    /\b(attempts?|attempted|tried|tested|ran|failed|failure|worked|passed|implemented|fixed|blocked|didn't work)\b/i,
  "Next steps": /\b(next(?!\.js)|todo|remaining|follow[- ]up|still need|left to do|pending)\b/i,
}

function summary() {
  const sections = Object.entries(categories).map(([name, pattern]) => ({
    name,
    pattern,
    items: [] as string[],
  }))
  const recent = new Map<Message["role"], string>()
  let goal = ""
  let next = ""

  function add({ role, text }: Message) {
    const short = excerpt(text)
    if (role === "user" && !goal) goal = short
    recent.delete(role)
    recent.set(role, short)
    let heading: (typeof sections)[number] | undefined
    for (const [part] of text.matchAll(/[^\n]+?(?:[.!?](?=\s)|(?=\n|$))/g)) {
      const line = part.trim()
      if (!line) continue
      const title = line.length < 40 ? line.replace(/^[#* ]+|[:* ]+$/g, "").toLowerCase() : ""
      const section = sections.find(({ name }) => name.toLowerCase() === title)
      if (section) {
        heading = section
        continue
      }
      for (const group of sections) {
        if (heading ? group !== heading : !group.pattern.test(line)) continue
        const item = excerpt(line)
        if (group.name === "Next steps") next = item
        const quote = role + ": " + item
        if (group.items.includes(quote)) continue
        // Preserve the original instruction and the most recent updates.
        if (group.items.length === 5) group.items.splice(1, 1)
        group.items.push(quote)
      }
    }
  }

  function messages(): Message[] {
    const result: Message[] = []
    for (const { name, items } of sections) {
      if (items.length) result.push({ role: "assistant", text: name + ":\n- " + items.join("\n- ") })
    }
    for (const [role, text] of recent) {
      if (!sections.some(({ items }) => items.includes(role + ": " + text))) result.push({ role, text })
    }
    return result
  }
  return { add, messages, defaults: () => ({ goal, next }) }
}

export async function sessionContext(
  format: Format,
  path: string,
  options: { goal?: string; next?: string; services?: string[]; compact?: boolean } = {},
): Promise<Context> {
  if (!["codex", "claude", "carbon"].includes(format)) throw new Error("Unknown transcript format")
  const stat = await lstat(path)
  if (!stat.isFile()) throw new Error("Expected a regular session log")
  const notes = summary()
  const messages: Message[] = []
  let bytes = 0
  let compact = options.compact ?? false
  for await (const row of records(path, stat.size)) {
    for (const message of dialogue(format, row)) {
      notes.add(message)
      if (compact) continue
      if (message.text.length > maxContextBytes) compact = true
      else {
        bytes += Buffer.byteLength(JSON.stringify(message)) + 1
        compact = bytes > maxContextBytes
      }
      if (compact) messages.length = 0
      else messages.push(message)
    }
  }
  const defaults = notes.defaults()
  const context = {
    goal: options.goal?.trim() || defaults.goal || "Continue the recorded task.",
    messages,
    next: options.next ?? defaults.next,
    services: options.services ?? [],
  }
  if (compact || Buffer.byteLength(JSON.stringify(context)) > maxContextBytes) {
    context.messages = notes.messages()
    if (Buffer.byteLength(JSON.stringify(context)) > maxContextBytes)
      throw new Error("Context exceeds 512 KiB")
  }
  if (!context.messages.length) throw new Error("No dialogue found in the selected transcript")
  return context
}

import { isDelta } from "./delta-codec.js"
import { runGit, type GitCall } from "./git.js"
import type { Context } from "./core.js"

const patterns = [
  /\b[\w-]{0,64}pass[_-]?phrase["']?\s*[:=]\s*(?:"(?:\\[^\r\n]|[^"\\\r\n])*"|'(?:\\[^\r\n]|[^'\\\r\n])*'|[^\r\n]+)/gi,
  /\bHANDOFF_ACCESS["']?\s*[:=]\s*["']?[a-f0-9]{64}["']?/gi,
  /\b(?:proxy-)?authorization["']?\s*[:=]\s*["']?Basic[ \t]+[A-Za-z0-9+/]+=*/gi,
  /\bhandoff(?:-relay)?[12]\/[^\s/]+\/[^\s/]+\/[\w-]{43}\/[\w-]{43}/g,
  /"tokens"\s*:\s*\{[^{}]*"[a-f0-9]{64}"[^{}]*\}/gi,
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g,
  /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{12,}|AIza[\w-]{35}|sk_(?:live|test)_[a-zA-Z0-9]{16,})/g,
  /\bBearer\s+[A-Za-z0-9._~+\/-]{12,}=*/gi,
  /\b[a-z][a-z\d+.-]{0,30}:\/\/[^\s/:@]+:[^\s/@]+@/gi,
  /\b[\w-]{0,64}(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|passwd|private[_-]?key|token)["']?\s*[:=]\s*(?:"[^"\r\n]{8,}"|'[^'\r\n]{8,}'|[\w+/=!-]{8,}(?=\s|[,;}]|$))/gi,
]

export function redact(text: string) {
  for (const pattern of patterns) {
    text = text.replace(pattern, (match) =>
      /^secret"\s*:\s*"[A-Z][A-Z_0-9]*_(?:KEY|TOKEN)"$/.test(match) ? match : "[REDACTED]",
    )
  }
  return text
}

export function scanReview(review: Record<string, string>) {
  for (const value of Object.values(review)) {
    if (value.split("\0").some((field) => redact(field) !== field))
      throw new Error(
        "Possible credential in review metadata. Check commit subjects and changed paths, including deletions.",
      )
  }
}

export function redactContext(context: Context): Context {
  if (
    !context ||
    typeof context.goal !== "string" ||
    typeof context.next !== "string" ||
    !Array.isArray(context.messages) ||
    context.messages.some((m) => typeof m?.text !== "string") ||
    !Array.isArray(context.services) ||
    context.services.some((s) => typeof s !== "string" || redact(s) !== s)
  )
    throw new Error(
      "Invalid task context. Check goal, next, messages and services against examples/task.json.",
    )
  return {
    goal: redact(context.goal),
    next: redact(context.next),
    services: context.services,
    messages: context.messages.map(({ role, text }) => ({ role, text: redact(text) })),
  }
}

export async function git(call: GitCall): Promise<Buffer> {
  const { code, out } = await runGit(call).catch(() => ({ code: 1, out: undefined }))
  if (code !== 0 || !out)
    throw new Error(`Cannot run git ${call.args[0]}. Check the checkout and use a smaller change set.`)
  return out
}

// Ignore type annotations and routine nonliteral assignments only when scanning source blobs.
function withoutPassphraseDeclarations(text: string) {
  return text
    .replace(/\bpassphrase\s*:\s*(?:string|Buffer)(?:\s*\|\s*(?:string|Buffer))*\s*(?=[,;}]|$)/gm, "")
    .replace(/\bpassphrase\s*[:=]\s*(?:process\.env\.\w+|(?:await\s+)?[\w$.]+\(\s*\))[ \t]*(?=[,;}]|$)/gm, "")
}

/** Rejects a snapshot when any object it exports, including intermediate commits, looks like a credential. */
export async function scanSnapshot(dir: string, ids: string[], objects?: string) {
  if (!ids.length) return
  const args = ["cat-file", "--batch"]
  const contents = await git({ dir, objects, args, input: ids.join("\n") + "\n" })
  let offset = 0
  for (const id of ids) {
    const end = contents.indexOf(10, offset)
    const [oid, kind, size] = contents.toString("ascii", offset, end).split(" ")
    const start = end + 1
    offset = start + Number(size) + 1
    if (
      end < 0 ||
      oid !== id ||
      !Number.isSafeInteger(offset) ||
      offset > contents.length ||
      contents[offset - 1] !== 10
    )
      throw new Error("Incomplete Git object scan. Retry capture in a settled checkout.")
    if (kind === "blob" && isDelta(contents.subarray(start, offset - 1)))
      throw new Error("Handoff delta in Git. Remove it from exported changes and history before capture.")
    let text = contents.toString("utf8", start, offset - 1)
    if (kind === "blob") text = withoutPassphraseDeclarations(text)
    if (redact(text) !== text)
      throw new Error(
        `Possible credential in Git ${kind} ${id.slice(0, 12)}. Locate it with git rev-list --objects --all or git ls-files -s. Remove it from the exported changes and history before capture.`,
      )
  }
}

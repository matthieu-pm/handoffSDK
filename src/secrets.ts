import { execFile } from "node:child_process"
import type { Context, Manifest } from "./core.js"

const patterns = [
  /\bHANDOFF_ACCESS["']?\s*[:=]\s*["']?[a-f0-9]{64}["']?/gi,
  /\b(?:proxy-)?authorization["']?\s*[:=]\s*["']?Basic[ \t]+[A-Za-z0-9+/]+=*/gi,
  /\bhandoff(?:-relay)?1\/[^\s/]+\/[^\s/]+\/[\w-]{43}\/[\w-]{43}/g,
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

export function git(workspace: string, args: string[], input?: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
      {
        cwd: workspace,
        encoding: "buffer",
        timeout: 120000,
        maxBuffer: 128 * 1024 * 1024,
        env: {
          PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_ALLOW_PROTOCOL: "file",
          GIT_TERMINAL_PROMPT: "0",
        },
      },
      (error, stdout) => {
        if (error)
          reject(
            new Error(`Cannot run git ${args[0]}. Check the checkout and use a smaller change set.`),
          )
        else resolve(stdout)
      },
    )
    child.stdin?.on("error", () => {}).end(input)
  })
}

export async function scanSnapshot(workspace: string, { base, head, index, work }: Manifest["repo"]) {
  const ids = await git(workspace, [
    "rev-list",
    "--objects",
    "--no-object-names",
    head,
    index,
    work,
    "^" + base,
    "^" + base + "^{tree}",
    "--",
  ])
  if (!ids.length) return
  const objects = await git(workspace, ["cat-file", "--batch"], ids.toString())
  let offset = 0
  for (const id of ids.toString().trimEnd().split("\n")) {
    const end = objects.indexOf(10, offset)
    const [oid, kind, size] = objects.toString("ascii", offset, end).split(" ")
    const start = end + 1
    offset = start + Number(size) + 1
    if (
      end < 0 ||
      oid !== id ||
      !Number.isSafeInteger(offset) ||
      offset > objects.length ||
      objects[offset - 1] !== 10
    )
      throw new Error("Incomplete Git object scan. Retry capture in a settled checkout.")
    const contents = objects.toString("utf8", start, offset - 1)
    if (redact(contents) !== contents)
      throw new Error(
        `Possible credential in Git ${kind} ${id.slice(0, 12)}. Locate it with git rev-list --objects --all or git ls-files -s. Remove it from the exported changes and history before capture.`,
      )
  }
}

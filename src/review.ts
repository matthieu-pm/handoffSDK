import { stat } from "node:fs/promises"
import { core, inspect, type Manifest } from "./core.js"
import type { BackgroundTask } from "./tasks.js"
import { redact } from "./secrets.js"

function visible(text: string) {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu, (char) => {
    const hex = char.codePointAt(0)!.toString(16)
    return hex.length > 4 ? `\\u{${hex}}` : `\\u${hex.padStart(4, "0")}`
  })
}

export function printable(text: string) {
  return visible(JSON.stringify(redact(text)).slice(1, -1))
}

export function backgroundReview(tasks: BackgroundTask[]) {
  const lines = [
    "",
    "Background tasks (opt in separately, agents use local login and may incur charges)",
  ]
  for (const job of tasks) lines.push("  " + visible(JSON.stringify(job)))
  return lines.join("\n")
}

export async function describe(file: string, manifest?: Manifest) {
  const task = manifest ?? (await inspect(file))
  const { repo, context } = task
  const lines = [
    printable(context.goal),
    `Archive     ${(await stat(file)).size.toLocaleString("en-US")} bytes · v${task.version}`,
    `Git         ${repo.base.slice(0, 12)} → ${repo.head.slice(0, 12)}`,
    `Dialogue    ${context.messages.length} message${context.messages.length === 1 ? "" : "s"}`,
    `Requested   ${context.services.join(", ") || "no services"}`,
    `Next        ${printable(context.next) || "unspecified"}`,
  ]
  if (task.background?.length) lines.push(backgroundReview(task.background))
  if (task.version === 1) lines.push("Legacy archive. Review file changes after restoring.")
  else {
    const review: Record<string, string> = JSON.parse(await core(["review", file]))
    const commits = review.commits ? review.commits.split("\n") : []
    lines.push("", `Local commits (${commits.length})`, ...commits.map((c) => "  " + printable(c)))
    for (const [field, label] of [
      ["committed", "Committed"],
      ["staged", "Staged"],
      ["working", "Working files"],
    ]) {
      const changes = review[field].split("\0")
      lines.push("", `${label} (${Math.floor(changes.length / 2)})`)
      for (let i = 0; i + 1 < changes.length; i += 2)
        lines.push(`  ${printable(changes[i])}  ${printable(changes[i + 1])}`)
    }
  }
  return lines.join("\n")
}

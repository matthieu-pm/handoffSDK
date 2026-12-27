import { leg, receiveInto } from "./leg.mjs"
import { send, receive } from "../../dist/index.js"
import { readFileSync, existsSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
const [action, number, value] = process.argv.slice(2)
const n = Number(number)
const root = process.cwd()
const dir = root + "/pair-" + n + "-3"
const read = (ext) => JSON.parse(readFileSync(dir + ext))
if (action === "receive") {
  if (!existsSync(dir + ".in")) await receive(value, dir + ".in")
  console.log(
    JSON.stringify(
      existsSync(dir + ".received") ? read(".received") : await receiveInto(root, n, 3, dir + ".in"),
    ),
  )
}
if (action === "run") {
  const result = await leg(root, n, 3)
  if (result.harness === "claude_code") {
    const id = read(".receipt").session.sessionId
    const projects = join(homedir(), ".claude/projects")
    const observed = new Set()
    for (const entry of readdirSync(projects).filter((s) => s.includes(id))) {
      for (const path of readdirSync(join(projects, entry)).filter((s) => s.endsWith(".jsonl"))) {
        for (const row of readFileSync(join(projects, entry, path), "utf8")
          .trim()
          .split("\n")) {
          const model = JSON.parse(row).message?.model
          if (model?.startsWith("claude-")) observed.add(model)
        }
      }
    }
    result.observed = [...observed]
  }
  console.log(JSON.stringify(result))
}
if (action === "send") {
  const tx = await send(dir + ".out", { relay: value, seconds: 60 })
  console.log(tx.code)
  await tx.closed
}

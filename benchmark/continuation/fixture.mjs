import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { sessionContext } from "../../dist/index.js"
import { git } from "../fixture.mjs"

// The src tree at 272300d. Never copy working files, newer commits or user logs.
export const tree = "cbf194c125cc57eabaab3a2537e4dffd7b1b8e74"
const repo = fileURLToPath(new URL("../../", import.meta.url))
const compile = source => ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext },
}).outputText

async function dialogue(root, task) {
  const discussion = [...task.discussion]
  for (let i = 0; i < task.records; i += 200) {
    const path = "replays/" + i / 200 + "/" + i + ".txt"
    discussion.push([
      task.probes[i / 200 % task.probes.length] + " Check " + path + ".",
      "Here is the input from batch " + (i / 200 + 1) + ".\n" + task.record(i).trim(),
    ])
  }
  discussion.push(["Where should the next engineer start?", "Run node --test regression.test.js against the replay corpus. " + task.remaining])
  const messages = discussion.flat().map((text, i) => ({ role: i % 2 ? "assistant" : "user", text }))
  const log = join(root, "scripted.jsonl")
  writeFileSync(log, messages.map(({ role, text }) =>
    JSON.stringify({ payload: { type: role === "user" ? "user_message" : "assistant_text", text } })).join("\n"))
  const context = await sessionContext("carbon", log, { goal: task.goal, next: task.remaining })
  assert.deepEqual(context.messages, messages)
  return context
}

export function head(dir) {
  return git(dir, "rev-parse", "HEAD").toString().trim()
}

export async function fixture(root, task) {
  const seed = join(root, "seed")
  const workspace = join(root, "source")
  mkdirSync(join(seed, "src"), { recursive: true })
  git(seed, "init", "-q", "--template=", "-b", "main", "--object-format=sha1")
  let variants
  const files = git(repo, "--no-replace-objects", "ls-tree", "--name-only", tree).toString().trim().split("\n")
  for (const name of files) {
    const source = git(repo, "--no-replace-objects", "show", tree + ":" + name).toString()
    const file = "src/" + name.replace(/\.ts$/, ".js")
    if (file === task.file) {
      variants = task.variants(source).map(compile)
      assert.equal(new Set(variants).size, 6)
    }
    writeFileSync(join(seed, file), file === task.file ? variants[0] : compile(source))
  }
  writeFileSync(join(seed, "package.json"), '{"type":"module","private":true}\n')
  for (let i = 0; i < task.records; i++) {
    const batch = join(seed, "replays", String(Math.floor(i / 200)))
    if (i % 200 === 0) mkdirSync(batch, { recursive: true })
    writeFileSync(join(batch, i + ".txt"), task.record(i))
  }
  const spec = [task.goal, task.phase, task.remaining].join("\n")
  writeFileSync(join(seed, "README.md"), spec + "\n")
  git(seed, "add", ".")
  git(seed, "commit", "-qm", "Import SDK and replay corpus")
  git(root, "clone", "-q", "--no-local", seed, workspace)
  const target = join(workspace, task.file)
  const [, committed, staged, working, checkpoint, reference] = variants
  writeFileSync(target, committed)
  git(workspace, "commit", "-qam", task.file === "src/provider.js" ? "Restore aggregate receipts" : "Exclude subagents")
  writeFileSync(target, staged)
  git(workspace, "add", task.file)
  writeFileSync(target, working)
  writeFileSync(join(workspace, "regression.test.js"),
    'import assert from "node:assert/strict"\n' + task.regression + "\n")
  writeFileSync(join(workspace, ".env"), "SYNTHETIC_LOCAL_ONLY=1\n")
  return {
    seed, workspace, base: head(seed), spec, checkpoint, reference,
    tracked: files.length + task.records + 2, context: await dialogue(root, task),
    file: join(root, "task.handoff"), include: ["regression.test.js"],
  }
}

import { createHook } from "node:async_hooks"
import { spawnSync } from "node:child_process"
import { writeFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { fixture } from "../fixture.mjs"

const dist = resolve(process.argv[2] ?? "dist")
const sdk = pathToFileURL(join(dist, "index.js")).href
const { capture, inspect, restore, prompt } = await import(sdk)
const root = mkdtempSync(join(tmpdir(), "worker-grade-"))
const checks = {}
try {
  const task = fixture(root)
  const manifest = await capture(task)
  const file = task.file
  let workers = 0
  const hook = createHook({
    init(_, type) {
      if (type === "WORKER") workers++
    },
  })
  hook.enable()
  const sequential = []
  for (let i = 0; i < 6; i++) sequential.push(await inspect(file))
  hook.disable()
  checks.sequential = sequential.every((m) => isDeepStrictEqual(m, manifest))
  checks.reuse = workers <= 1

  const invalid = join(root, "bad.handoff")
  writeFileSync(invalid, "{}")
  const jobs = Array.from({ length: 12 }, (_, i) =>
    i % 3 === 0 ? inspect(invalid) : i % 3 === 1 ? inspect(file) : prompt(file),
  )
  const results = await Promise.allSettled(jobs)
  checks.errors = results.filter((_, i) => i % 3 === 0).every((r) => r.status === "rejected")
  checks.isolation = results.every(
    (r, i) =>
      i % 3 === 0 ||
      (r.status === "fulfilled" &&
        (i % 3 === 1 ? isDeepStrictEqual(r.value, manifest) : r.value.includes(task.context.next))),
  )
  checks.recovery = isDeepStrictEqual(await inspect(file), manifest)
  const other = {
    ...task,
    file: join(root, "second.handoff"),
    context: { ...task.context, next: "Verify second capture" },
  }
  await capture(other)
  checks.context =
    (await prompt(other.file)).includes(other.context.next) &&
    !(await prompt(file)).includes(other.context.next)
  const dest = join(root, "restored")
  checks.restore = isDeepStrictEqual(await restore(file, task.seed, dest), manifest)
  const code =
    "import { inspect } from " +
    JSON.stringify(sdk) +
    "; await inspect(" +
    JSON.stringify(file) +
    '); console.log("done")'
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    timeout: 8000,
    encoding: "utf8",
  })
  checks.exit = child.status === 0 && child.stdout.trim() === "done" && child.stderr === ""
  console.log(JSON.stringify({ workers, checks }))
  if (!Object.values(checks).every(Boolean)) process.exitCode = 1
} finally {
  rmSync(root, { force: true, recursive: true })
}

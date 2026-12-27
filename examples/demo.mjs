import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { capture, inspect, restore, prompt } from "../dist/index.js"

const root = mkdtempSync(join(tmpdir(), "handoff-demo-"))
const workspace = join(root, "laptop")
const destination = join(root, "server")
const file = join(root, "retry.handoff")
const context = JSON.parse(readFileSync(new URL("./task.json", import.meta.url)))
const git = (cwd, ...args) =>
  execFileSync(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=Handoff",
      "-c",
      "user.email=demo@example.invalid",
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    },
  )
try {
  mkdirSync(workspace)
  git(workspace, "init", "--template=", "-q")
  const source = join(workspace, "retry.js")
  writeFileSync(source, "export const retries = 0\n")
  git(workspace, "add", "retry.js")
  git(workspace, "commit", "-qm", "Start")
  writeFileSync(source, "export const retries = 3\n")
  git(workspace, "add", "retry.js")
  writeFileSync(source, "export const retries = 4\n")
  await capture({ workspace, file, context })
  console.log("Captured", (await inspect(file)).context.goal)
  await restore(file, workspace, destination)
  console.log("Staged  ", git(destination, "show", ":retry.js").trim())
  console.log("On disk ", readFileSync(join(destination, "retry.js"), "utf8").trim())
  console.log("\n" + (await prompt(file)))
} finally {
  rmSync(root, { recursive: true, force: true })
}

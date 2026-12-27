import { lstat, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { capture, inspect, restore, type Manifest } from "./core.js"
import { runGit } from "./git.js"
import { privateAcl, windows, windowsInclude } from "./platform.js"
import { git } from "./secrets.js"
import { archiveBytes } from "./transfer.js"

async function selectedFiles(dir: string, { index, work }: Manifest["repo"]) {
  // The review is sender-authored. Only regular files added between these trees were selected.
  const args = ["diff-tree", "-r", "--raw", "-z", "--no-renames", "--diff-filter=A", index, work, "--"]
  const diff = await git({ dir, args })
  const fields = new TextDecoder("utf-8", { fatal: true }).decode(diff).split("\0")
  const paths: string[] = []
  for (let i = 0; i < fields.length - 1; i += 2) {
    if (!/^:000000 100(644|755) /.test(fields[i]))
      throw new Error("Expected regular files among original untracked additions")
    paths.push(fields[i + 1])
  }
  return paths
}

async function present(workspace: string, path: string) {
  const parts = path.split("/")
  if (
    path.includes("\0") ||
    parts.some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")
  )
    throw new Error("Expected an explicit checkout-relative file path")
  let current = workspace
  for (const [i, part] of parts.entries()) {
    current = join(current, part)
    const stat = await lstat(current).catch((error) => {
      if (error.code !== "ENOENT") throw error
    })
    if (!stat) return false
    if (stat.isSymbolicLink()) throw new Error("Cannot include a file through a symlink")
    if (i < parts.length - 1) {
      if (!stat.isDirectory()) return false
    } else if (!stat.isFile()) throw new Error("Only regular files can be included")
  }
  return true
}

/**
 * Capture a return based on the retained handoff's HEAD. Previously selected untracked
 * files travel again if still present. Use include for new files and next for a fresh summary.
 */
export async function returnTask(options: {
  original: string
  workspace: string
  file: string
  include?: string[]
  next?: string
}): Promise<Manifest> {
  const { original, workspace, file, include = [], next = "" } = options
  if (!Array.isArray(include)) throw new Error("Expected a list of files to include")
  const requested = new Set(windows ? include.map(windowsInclude) : include)
  const dir = await mkdtemp(join(tmpdir(), "handoff-return-"))
  try {
    privateAcl(dir, "protect")
    const archive = join(dir, "original.handoff")
    const bytes = await archiveBytes(original)
    await writeFile(archive, bytes, { flag: "wx", mode: 0o400 })
    const { repo } = await inspect(archive)
    const { sha256 } = JSON.parse(bytes.toString("utf8"))
    const args = ["merge-base", "--is-ancestor", repo.head, "HEAD"]
    if ((await runGit({ dir: workspace, args })).code !== 0)
      throw new Error("The checkout must descend from the original handoff HEAD")

    const scratch = join(dir, "checkout")
    await restore(archive, workspace, scratch)
    const selected = await selectedFiles(scratch, repo)
    const paths = new Set([...requested, ...(windows ? selected.map(windowsInclude) : selected)])
    const files: string[] = []
    for (const path of paths) {
      if (await present(workspace, path)) files.push(path)
      else if (requested.has(path)) throw new Error("Only existing regular files can be included")
    }
    return await capture({
      workspace,
      file,
      base: repo.head,
      include: files,
      context: { goal: "Return of handoff " + sha256, messages: [], next, services: [] },
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

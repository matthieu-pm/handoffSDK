import { lstat, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { capture, inspect, restore, type Manifest } from "./core.js"
import { runGit } from "./git.js"
import { privateAcl, windows, windowsInclude } from "./platform.js"
import { git } from "./secrets.js"
import { printable } from "./review.js"
import { archiveBytes } from "./transfer.js"

async function checkWorkspace(dir: string, repo: Manifest["repo"]) {
  const root = await runGit({ dir, args: ["rev-parse", "--is-inside-work-tree", "--show-prefix"] })
  if (root.code !== 0 || root.out.toString().trimEnd() !== "true")
    throw new Error("Use the restored checkout root as the return workspace")
  const args = ["merge-base", "--is-ancestor", repo.head, "HEAD"]
  if ((await runGit({ dir, args })).code !== 0)
    throw new Error("The checkout must descend from the original handoff HEAD")

  const objects = await git({
    dir,
    args: ["cat-file", "--batch-check"],
    input: `${repo.index}\n${repo.work}\n`,
  })
  const lines = objects.toString().split("\n")
  for (const [i, name] of (["index", "work"] as const).entries()) {
    if (!lines[i]?.startsWith(`${repo[name]} tree `))
      throw new Error(`Missing original ${name} tree. Use the checkout restored from this handoff.`)
  }
}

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
    if (basename(await realpath(current)).normalize() !== part.normalize())
      throw new Error("The file or directory name changed case. Review its spelling before returning.")
    if (i < parts.length - 1) {
      if (!stat.isDirectory()) return false
    } else if (!stat.isFile()) throw new Error("Only regular files can be included")
  }
  return true
}

/**
 * Capture from the restored checkout root while it retains the original index and work trees.
 * The return uses the original HEAD as its base. Previously selected untracked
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
    await checkWorkspace(workspace, repo)

    const scratch = join(dir, "checkout")
    await restore(archive, workspace, scratch)
    const selected = await selectedFiles(scratch, repo)
    const paths = new Set([...requested, ...(windows ? selected.map(windowsInclude) : selected)])
    // A staged addition can become untracked again without being deleted from disk.
    const removed = await git({
      dir: workspace,
      args: ["diff", "--cached", "--no-renames", "--name-only", "--diff-filter=D", "-z", repo.work, "--"],
    })
    for (const path of new TextDecoder("utf-8", { fatal: true }).decode(removed).split("\0")) {
      if (path && !paths.has(path) && (await present(workspace, path)))
        throw new Error(
          `Original file ${printable(path)} is now untracked. Use --include PATH or stage it before returning.`,
        )
    }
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

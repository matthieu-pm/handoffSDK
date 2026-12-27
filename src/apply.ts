import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { restore } from "./core.js"
import { captureSettings, runGit } from "./git.js"
import { privateAcl, windows } from "./platform.js"
import { printable } from "./review.js"
import { git } from "./secrets.js"
import { archiveBytes } from "./transfer.js"

type FileState = { bytes: Buffer; mode: number }
type Change = { path: string; before?: FileState; after?: FileState }
export type ApplyPlan = {
  changes: { path: string; action: "add" | "delete" | "modify" }[]
  conflicts: string[]
}

class Conflict extends Error {}

async function statIfPresent(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

async function read(root: string, path: string): Promise<FileState | undefined> {
  const parts = path.split("/")
  let current = root
  for (const [i, part] of parts.entries()) {
    current = join(current, part)
    const stat = await statIfPresent(current)
    if (!stat) return
    if (stat.isSymbolicLink() || basename(await realpath(current)).normalize() !== part.normalize())
      throw new Conflict()
    if (i < parts.length - 1) {
      if (!stat.isDirectory()) throw new Conflict()
      if (await statIfPresent(join(current, ".git"))) throw new Conflict()
    } else {
      if (!stat.isFile() || stat.size > 128 * 1024 * 1024) throw new Conflict()
      return { bytes: await readFile(current), mode: stat.mode & 0o777 }
    }
  }
}

function same(a?: FileState, b?: FileState) {
  return a === b || !!(a && b && a.bytes.equals(b.bytes) && !((a.mode ^ b.mode) & 0o100))
}

async function checkoutForMerge(dir: string, path: string, flags: string[]) {
  // Restore verifies normalized Git contents. Merge in the source checkout's line endings.
  if ((await runGit({ dir, args: ["checkout-index", "--force", "--", path] }, flags)).code)
    throw new Error("Cannot prepare the working files with local line endings.")
}

async function merge(temp: string, path: string, before?: FileState): Promise<FileState | undefined> {
  const base = await read(join(temp, "base"), path)
  const incoming = await read(join(temp, "incoming"), path)
  if (same(before, incoming)) return before
  if (!base || !before || !incoming) {
    if (!same(before, base)) throw new Conflict()
    return incoming
  }
  const mode =
    (base.mode ^ incoming.mode) & 0o100 ? (before.mode & ~0o111) | (incoming.mode & 0o111) : before.mode
  if (before.bytes.equals(base.bytes)) return { bytes: incoming.bytes, mode }
  if (incoming.bytes.equals(base.bytes) || before.bytes.equals(incoming.bytes))
    return { bytes: before.bytes, mode }
  await writeFile(join(temp, "local"), before.bytes, { mode: 0o600 })
  const result = await runGit({
    dir: join(temp, "base"),
    args: ["merge-file", "-p", "../local", "./" + path, "../incoming/" + path],
  })
  if (result.code !== 0) throw new Conflict()
  return { bytes: result.out, mode }
}

async function unchanged(root: string, change: Change) {
  const now = await read(root, change.path)
  if (!same(now, change.before) || now?.mode !== change.before?.mode)
    throw new Error("Checkout changed during review. Retry apply.")
}

async function publish(root: string, changes: Change[]) {
  for (const change of changes) await unchanged(root, change)
  const staging = await mkdtemp(join(root, ".handoff-apply-"))
  const undo: (() => Promise<void>)[] = []
  let keep = false
  try {
    privateAcl(staging, "protect")
    for (const [i, { after }] of changes.entries()) {
      if (!after) continue
      const draft = join(staging, "new-" + i)
      await writeFile(draft, after.bytes, { flag: "wx", mode: 0o600 })
      await chmod(draft, after.mode)
    }
    for (const [i, change] of changes.entries()) {
      await unchanged(root, change)
      const target = join(root, change.path)
      let published = false
      if (change.before) {
        const backup = join(staging, "originals", change.path)
        await mkdir(dirname(backup), { recursive: true })
        await rename(target, backup)
        undo.push(async () => {
          // A failed undo can mean someone deleted the published file. Keep their deletion.
          if (published) return
          await unchanged(root, { path: change.path })
          await link(backup, target)
        })
        await unchanged(join(staging, "originals"), change)
      }
      if (change.after) {
        const first = await mkdir(dirname(target), { recursive: true })
        if (first) {
          const created: string[] = []
          for (let dir = dirname(target); dir !== root; dir = dirname(dir)) {
            created.push(dir)
            if (dir === first) break
          }
          undo.push(async () => {
            for (const dir of created) await rmdir(dir)
          })
        }
        await link(join(staging, "new-" + i), target)
        published = true
        undo.push(async () => {
          await unchanged(root, { path: change.path, before: change.after })
          await unlink(target)
          published = false
        })
      }
    }
  } catch (error) {
    for (const rollback of undo.reverse()) {
      try {
        await rollback()
      } catch {
        keep = true
      }
    }
    if (keep) throw new Error("Rollback incomplete. Recover original files in " + printable(staging))
    throw error
  } finally {
    if (!keep) await rm(staging, { recursive: true, force: true })
  }
}

async function currentHead(root: string) {
  if ((await git({ dir: root, args: ["ls-files", "-u", "-z"] })).length)
    throw new Error("Resolve Git conflicts before applying a return.")
  return (await git({ dir: root, args: ["rev-parse", "--verify", "HEAD"] })).toString().trim()
}

export async function applyTask(options: {
  workspace: string
  original: string
  file: string
  check?: boolean
  approve?: (plan: ApplyPlan) => boolean | Promise<boolean>
}): Promise<ApplyPlan> {
  const root = await realpath(options.workspace)
  const prefix = await git({ dir: root, args: ["rev-parse", "--is-inside-work-tree", "--show-prefix"] })
  if (prefix.toString() !== "true\n\n") throw new Error("Choose the checkout root with --workspace.")
  const head = await currentHead(root)
  const temp = await mkdtemp(join(tmpdir(), "handoff-apply-"))
  try {
    privateAcl(temp, "protect")
    const original = join(temp, "original.handoff")
    const file = join(temp, "return.handoff")
    const bytes = await archiveBytes(options.original)
    await writeFile(original, bytes, { mode: 0o600 })
    await writeFile(file, await archiveBytes(options.file), { mode: 0o600 })
    const base = join(temp, "base")
    const incoming = join(temp, "incoming")
    const source = await restore(original, root, base)
    if (
      (await runGit({ dir: root, args: ["merge-base", "--is-ancestor", source.repo.head, head] })).code
    )
      throw new Error("The current checkout must descend from the original HEAD.")
    const returned = await restore(file, base, incoming)
    if (
      returned.repo.base !== source.repo.head ||
      returned.context.goal !== "Return of handoff " + JSON.parse(bytes.toString()).sha256
    )
      throw new Error("Return does not match the original handoff.")
    const settings = await captureSettings(root)
    const convert = settings.conversions || settings.flags.some((flag) => flag.startsWith("core.eol="))
    if (convert) {
      await git({ dir: base, args: ["read-tree", source.repo.work] })
      await git({ dir: incoming, args: ["read-tree", returned.repo.work] })
    }
    const diff = await git({
      dir: incoming,
      alternate: join(base, ".git", "objects"),
      args: [
        "diff-tree",
        "-r",
        "--raw",
        "--no-renames",
        "-z",
        source.repo.work,
        returned.repo.work,
        "--",
      ],
    })
    const entries = new TextDecoder("utf-8", { fatal: true }).decode(diff).split("\0")
    const plan: ApplyPlan = { changes: [], conflicts: [] }
    const changes: Change[] = []
    const names = new Set<string>()
    let size = 0
    for (let i = 0; i < entries.length - 1; i += 2) {
      const path = entries[i + 1]
      if (
        !path ||
        path.split("/").some((part) => !part || [".", "..", ".git"].includes(part.toLowerCase())) ||
        (windows && /[\\:]|[. ](\/|$)/.test(path))
      )
        throw new Error("Unsupported Git path in return.")
      const key = path.normalize("NFC").toLowerCase()
      try {
        const modes = /^:(000000|100644|100755) (000000|100644|100755) /.exec(entries[i])
        if (!modes || names.has(key)) throw new Conflict()
        names.add(key)
        const before = await read(root, path)
        if (convert && (!before?.bytes.includes("\n") || before.bytes.includes("\r\n"))) {
          if (modes[1] !== "000000") await checkoutForMerge(base, path, settings.flags)
          if (modes[2] !== "000000") await checkoutForMerge(incoming, path, settings.flags)
        }
        const after = await merge(temp, path, before)
        if (same(before, after)) continue
        size += (before?.bytes.length ?? 0) + (after?.bytes.length ?? 0)
        if (size > 256 * 1024 * 1024) throw new Error("Return exceeds 256 MiB of working changes.")
        changes.push({ path, before, after })
        plan.changes.push({ path, action: !before ? "add" : !after ? "delete" : "modify" })
      } catch (error) {
        if (!(error instanceof Conflict)) throw error
        plan.conflicts.push(path)
      }
    }
    if (options.check || plan.conflicts.length || !changes.length) return plan
    if (options.approve && !(await options.approve(structuredClone(plan))))
      throw new Error("Apply cancelled. No changes written.")
    if ((await currentHead(root)) !== head) throw new Error("HEAD changed during review. Retry apply.")
    await publish(root, changes)
    return plan
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

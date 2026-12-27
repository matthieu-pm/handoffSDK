import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { windows } from "./platform.js"

type Entry = { name: string; offset: number }

/** Lists entries, or nothing if the index has flags or features that make its file stats unsafe to trust. */
function entries(bytes: Buffer): Entry[] | undefined {
  if (bytes.length < 32 || bytes.toString("latin1", 0, 4) !== "DIRC") return
  const version = bytes.readUInt32BE(4)
  if (version < 2 || version > 4) return
  const end = bytes.length - 20
  const found: Entry[] = []
  let previous: Buffer = Buffer.alloc(0)
  let offset = 12
  for (let left = bytes.readUInt32BE(8); left > 0; left--) {
    if (offset + 62 > end) return
    // Assume-unchanged, skip-worktree and intent-to-add would hide edits or add unselected files.
    // The remaining bits mark unmerged entries.
    if (bytes.readUInt16BE(offset + 60) & 0xf000) return
    let start = offset + 62
    let shared = 0
    if (version === 4) {
      // Version 4 stores how many bytes to drop from the previous path, then the new suffix.
      let byte = bytes[start++]
      let dropped = byte & 127
      while (byte & 128) {
        byte = bytes[start++]
        dropped = (dropped + 1) * 128 + (byte & 127)
      }
      shared = previous.length - dropped
    }
    const nul = bytes.indexOf(0, start)
    if (shared < 0 || nul < 0 || nul >= end) return
    const suffix = bytes.subarray(start, nul)
    previous = shared ? Buffer.concat([previous.subarray(0, shared), suffix]) : suffix
    found.push({ name: previous.toString(), offset })
    offset = version === 4 ? nul + 1 : offset + ((nul - offset + 8) & ~7)
  }
  while (offset < end) {
    if (offset + 8 > end) return
    // Uppercase extensions are optional. Lowercase ones, like split indexes, change how entries are read.
    if (bytes[offset] >= 97 || bytes.toString("latin1", offset, offset + 4) === "FSMN") return
    offset += 8 + bytes.readUInt32BE(offset + 4)
  }
  return offset === end ? found : undefined
}

function converts(file: string) {
  try {
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return false
    return /text|crlf|eol|ident|filter|encoding/.test(readFileSync(file, "utf8"))
  } catch {
    return true
  }
}

function exact(bytes: Buffer, { name, offset }: Entry, workspace: string) {
  // Git for Windows stores creation time in place of change time, which cannot reveal every edit.
  if (windows) return false
  let stat
  try {
    stat = lstatSync(join(workspace, name), { bigint: true })
  } catch {
    return false
  }
  const field = (at: number) => BigInt(bytes.readUInt32BE(offset + at))
  const time = (at: number, ns: bigint) =>
    field(at) === BigInt.asUintN(32, ns / 1_000_000_000n) && field(at + 4) === ns % 1_000_000_000n
  // Zero nanoseconds usually mean the filesystem or Git build only records whole seconds.
  return (
    field(4) !== 0n &&
    time(0, stat.ctimeNs) &&
    time(8, stat.mtimeNs) &&
    field(20) === BigInt.asUintN(32, stat.ino) &&
    field(36) === BigInt.asUintN(32, stat.size)
  )
}

/**
 * Clears the cached stats of every file that does not match them to the nanosecond, so Git rehashes it.
 * Git itself compares whole seconds by default and can be configured to ignore change times.
 * Returns the new index if anything was cleared, or nothing if the index cannot be read safely.
 */
export function clearStaleStats(bytes: Buffer, workspace: string): { bytes: Buffer; stale: boolean } | undefined {
  const found = entries(bytes)
  if (!found) return
  const stale = found.filter((entry) => !exact(bytes, entry, workspace))
  if (!stale.length) return { bytes, stale: false }
  const updated = Buffer.from(bytes)
  for (const { offset } of stale) updated.fill(0, offset, offset + 16).fill(0, offset + 36, offset + 40)
  const checksum = updated.subarray(-20)
  // Git leaves the checksum empty when index.skipHash is set.
  if (checksum.some(Boolean)) createHash("sha1").update(updated.subarray(0, -20)).digest().copy(checksum)
  return { bytes: updated, stale: true }
}

/**
 * Whether Git's cached file stats can stand in for rehashing every tracked file.
 * A file can look clean by stats yet hash differently once attributes convert its contents.
 */
export function reusableIndex(index: string, workspace: string, attributes: string[]): boolean {
  const found = !windows && existsSync(index) ? entries(readFileSync(index)) : undefined
  if (!found || attributes.some(converts)) return false
  const directories = new Set([""])
  for (const { name } of found) {
    // Git falls back to the staged copy of a deleted attributes file.
    if (/(^|\/)\.gitattributes$/i.test(name) && !existsSync(join(workspace, name))) return false
    let slash = name.lastIndexOf("/")
    while (slash > 0 && !directories.has(name.slice(0, slash))) {
      directories.add(name.slice(0, slash))
      slash = name.lastIndexOf("/", slash - 1)
    }
  }
  for (const directory of directories) if (converts(join(workspace, directory, ".gitattributes"))) return false
  return true
}

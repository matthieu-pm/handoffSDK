import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

/** Lists entry paths, or nothing if the index has flags or features that make its file stats unsafe to trust. */
function entries(bytes: Buffer): string[] | undefined {
  if (bytes.length < 32 || bytes.toString("latin1", 0, 4) !== "DIRC") return
  const version = bytes.readUInt32BE(4)
  if (version < 2 || version > 4) return
  const end = bytes.length - 20
  const names: string[] = []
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
    names.push(previous.toString())
    offset = version === 4 ? nul + 1 : offset + ((nul - offset + 8) & ~7)
  }
  while (offset < end) {
    if (offset + 8 > end) return
    // Uppercase extensions are optional. Lowercase ones, like split indexes, change how entries are read.
    if (bytes[offset] >= 97 || bytes.toString("latin1", offset, offset + 4) === "FSMN") return
    offset += 8 + bytes.readUInt32BE(offset + 4)
  }
  return offset === end ? names : undefined
}

function converts(file: string) {
  return existsSync(file) && /text|crlf|eol|ident|filter|encoding/.test(readFileSync(file, "utf8"))
}

/**
 * Whether Git's cached file stats can stand in for rehashing every tracked file.
 * A file can look clean by stats yet hash differently once attributes convert its contents.
 */
export function reusableIndex(index: string, workspace: string, common: string): boolean {
  const names = existsSync(index) ? entries(readFileSync(index)) : undefined
  if (!names || converts(join(common, "info/attributes"))) return false
  const directories = new Set([""])
  for (const name of names) {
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

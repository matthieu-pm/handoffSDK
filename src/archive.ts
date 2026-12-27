import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { link, lstat, mkdtemp, open, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { verified } from "./core.js"
import { privateAcl, windows } from "./platform.js"
import { scanReview } from "./secrets.js"
import { decodeTasks } from "./tasks.js"

export const archiveLimit = 24 * 1024 * 1024

export async function archiveBytes(file: string, limit = archiveLimit) {
  const before = windows ? await lstat(file, { bigint: true }) : undefined
  if (before && !before.isFile()) throw new Error("Expected a regular handoff up to 24 MiB")
  const input = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await input.stat({ bigint: true })
    if (before && (stat.dev !== before.dev || stat.ino !== before.ino)) throw new Error("Archive changed during open")
    if (!stat.isFile() || stat.size > limit) throw new Error("Expected a regular handoff up to 24 MiB")
    const size = Number(stat.size)
    const bytes = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await input.read(bytes, offset, size - offset)
      if (!bytesRead) throw new Error("Archive changed during read")
      offset += bytesRead
    }
    const after = await input.stat({ bigint: true })
    if (stat.size !== after.size || stat.mtimeNs !== after.mtimeNs)
      throw new Error("Archive changed during read")
    if (!size) throw new Error("No archive received")
    return bytes
  } finally {
    await input.close()
  }
}

async function validateArchive(file: string, bytes: Buffer) {
  if (bytes.length > archiveLimit) throw new Error("Handoff exceeds 24 MiB")
  const { manifest, review } = await verified(file)
  const text = bytes.toString("utf8")
  const { sha256, data } = JSON.parse(text)
  const pack = Buffer.from(data.pack, "base64")
  if (
    pack.length > 16 * 1024 * 1024 ||
    pack.length < 32 ||
    pack.toString("latin1", 0, 4) !== "PACK" ||
    ![2, 3].includes(pack.readUInt32BE(4)) ||
    pack.toString("base64") !== data.pack ||
    !createHash("sha1").update(pack.subarray(0, -20)).digest().equals(pack.subarray(-20))
  )
    throw new Error("Invalid or oversized Git pack")

  // The engine ignores unknown fields. Only transfer the exact typed archive it verified.
  const suffix = data.manifest.version >= 2 ? `,"review":${review}` : ""
  const expected = `{"sha256":"${sha256}","data":{"manifest":${manifest},"pack":"${data.pack}"${suffix}}}`
  if (text !== expected) throw new Error("Expected a canonical handoff without extra fields")
  if (data.manifest.version >= 2) scanReview(data.review)
  if (data.manifest.version === 3) decodeTasks(data.manifest.background)
}

export async function publishBytes(
  bytes: Buffer,
  destination: string | undefined,
  validate: (file: string, bytes: Buffer) => Promise<void> | void,
) {
  const root = destination === undefined ? tmpdir() : dirname(destination)
  const dir = await mkdtemp(join(root, ".handoff-"))
  try {
    privateAcl(dir, "protect")
    const file = join(dir, "archive")
    await writeFile(file, bytes, { flag: "wx", mode: 0o600 })
    await validate(file, bytes)
    if (destination !== undefined) await link(file, destination)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export function checkedArchive(bytes: Buffer, destination?: string) {
  return publishBytes(bytes, destination, validateArchive)
}

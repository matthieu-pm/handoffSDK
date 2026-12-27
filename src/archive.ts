import { isUtf8 } from "node:buffer"
import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { runEngine } from "./pool.js"
import { readInput } from "./protect-files.js"
import { redactContext, scanReview } from "./secrets.js"
import { decodeTasks } from "./tasks.js"

export const archiveLimit = 24 * 1024 * 1024

export function archiveBytes(file: string, limit = archiveLimit) {
  return readInput(file, limit)
}

export async function validateArchive(bytes: Buffer) {
  if (bytes.length > archiveLimit) throw new Error("Handoff exceeds 24 MiB")
  if (!isUtf8(bytes)) throw new Error("Expected a UTF-8 handoff")
  const text = bytes.toString("utf8")
  const [manifest, review] = (await runEngine(["verify-input"], text)).split("\n")
  const { sha256: checksum, data } = JSON.parse(text)
  const prefix = Buffer.from(`{"sha256":"${checksum}","data":{"manifest":${manifest},"pack":"`)
  const suffix = Buffer.from(data.manifest.version === 1 ? '"}}' : `","review":${review}}}`)
  const pack = Buffer.from(data.pack, "base64")
  if (
    pack.length < 32 || pack.length > 16 * 1024 * 1024 ||
    pack.toString("latin1", 0, 4) !== "PACK" || ![2, 3].includes(pack.readUInt32BE(4)) ||
    !createHash("sha1").update(pack.subarray(0, -20)).digest().equals(pack.subarray(-20))
  ) throw new Error("Invalid or oversized Git pack")
  if (
    !bytes.subarray(0, prefix.length).equals(prefix) ||
    !bytes.subarray(-suffix.length).equals(suffix) ||
    bytes.toString("latin1", prefix.length, bytes.length - suffix.length) !== pack.toString("base64")
  ) throw new Error("Expected a canonical handoff without extra fields")
  if (data.manifest.version >= 2) scanReview(data.review)
  if (data.manifest.version === 3) decodeTasks(data.manifest.background)
  if (!isDeepStrictEqual(data.manifest.context, redactContext(data.manifest.context)))
    throw new Error("Possible credential in handoff context")
  return { prefix, pack, suffix }
}

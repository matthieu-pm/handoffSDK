import { createHash } from "node:crypto"
import { link, mkdtemp, rm, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { verified } from "./core.js"
import { encode, reconstruct, sha256 } from "./delta-codec.js"
import { privateAcl } from "./platform.js"
import { redactContext, scanReview } from "./secrets.js"
import { decodeTasks } from "./tasks.js"
import { archiveBytes } from "./transfer.js"

export { isDelta, validateDelta } from "./delta-codec.js"

export type DeltaOptions = { previous: string; output: string }

// Verify a private snapshot so the engine and codec see the same bytes.
async function snapshot(path: string, bytes: Buffer) {
  await writeFile(path, bytes, { flag: "wx", mode: 0o600 })
  const { manifest, review } = await verified(path)
  const { sha256: checksum, data } = JSON.parse(bytes.toString("utf8"))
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

  // Compare binary pack bytes so a shifted object doesn't change every subsequent Base64 group.
  return {
    digest: sha256(bytes),
    bytes: Buffer.concat([prefix, pack, suffix]),
    packStart: prefix.length,
    packLength: pack.length,
  }
}

async function convert(file: string, { previous, output }: DeltaOptions, expanding: boolean) {
  const dir = await mkdtemp(join(resolve(dirname(output)), ".handoff-"))
  try {
    privateAcl(dir, "protect")
    const basis = await snapshot(join(dir, "previous"), await archiveBytes(previous))
    const input = await archiveBytes(file)
    const draft = join(dir, "result")
    if (expanding) {
      const { archive, packStart, packLength } = reconstruct(input, basis)
      const result = await snapshot(draft, archive)
      if (result.packStart !== packStart || result.packLength !== packLength)
        throw new Error("Delta pack boundaries do not match the archive")
    } else {
      const current = await snapshot(join(dir, "current"), input)
      await writeFile(draft, encode(basis, current), { flag: "wx", mode: 0o600 })
    }
    privateAcl(draft, "verify")
    await link(draft, output).catch((error) => {
      if (error.code === "EEXIST") throw new Error("Output already exists. Choose a new filename.")
      throw error
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Write a delta from the exact previous archive to the current archive. */
export function delta(file: string, options: DeltaOptions): Promise<void> {
  return convert(file, options, false)
}

/** Rebuild and verify a canonical archive before publishing it at a new path. */
export function expand(file: string, options: DeltaOptions): Promise<void> {
  return convert(file, options, true)
}

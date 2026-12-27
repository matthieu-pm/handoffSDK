import { archiveBytes, validateArchive } from "./archive.js"
import { encode, reconstruct, sha256 } from "./delta-codec.js"
import { publish } from "./protect-files.js"

export { isDelta, validateDelta } from "./delta-codec.js"
export type DeltaOptions = { previous: string; output: string }

async function snapshot(bytes: Buffer) {
  const { prefix, pack, suffix } = await validateArchive(bytes)
  // Compare binary pack bytes so a shifted object doesn't change every subsequent Base64 group.
  return {
    digest: sha256(bytes),
    bytes: Buffer.concat([prefix, pack, suffix]),
    packStart: prefix.length,
    packLength: pack.length,
  }
}


/** Write a delta from the exact previous archive to the current archive. */
export async function delta(file: string, { previous, output }: DeltaOptions): Promise<void> {
  const basis = await snapshot(await archiveBytes(previous))
  const current = await snapshot(await archiveBytes(file))
  await publish(output, encode(basis, current))
}

/** Rebuild and verify a canonical archive before publishing it at a new path. */
export async function expand(file: string, { previous, output }: DeltaOptions): Promise<void> {
  const basis = await snapshot(await archiveBytes(previous))
  const { archive, packStart, packLength } = reconstruct(await archiveBytes(file), basis)
  const { prefix, pack } = await validateArchive(archive)
  if (prefix.length !== packStart || pack.length !== packLength)
    throw new Error("Delta pack boundaries do not match the archive")
  await publish(output, archive)
}

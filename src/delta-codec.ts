import { createHash } from "node:crypto"
import { deflateRawSync, inflateRawSync } from "node:zlib"

const magic = Buffer.from("HDELTA\0")
const version = 1
const headerSize = 88
const limit = 24 * 1024 * 1024
const block = 32
const bucketBits = 21

export type Basis = { bytes: Buffer; digest: Buffer }
type Target = Basis & { packStart: number; packLength: number }

export function sha256(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest()
}

/** Recognize the magic prefix only. Use validateDelta before accepting a file. */
export function isDelta(bytes: Buffer): boolean {
  return bytes.subarray(0, magic.length).equals(magic)
}

// One candidate per bucket bounds work even for repetitive or colliding input.
// A hash hit is only a hint. Every copied byte has to match.
function bucket(bytes: Buffer, offset: number) {
  const key = bytes.readUInt32LE(offset) ^ bytes.readUInt32LE(offset + block - 4)
  return Math.imul(key, 0x9e3779b1) >>> (32 - bucketBits)
}

function diff(previous: Buffer, current: Buffer) {
  const index = new Uint32Array(1 << bucketBits)
  for (let i = previous.length - previous.length % block - block; i >= 0; i -= block)
    index[bucket(previous, i)] = i + 1

  // Each copy saves at least 32 bytes and costs 8 plus at most one extra literal header.
  const patch = Buffer.alloc(current.length + 4)
  let written = 0
  let pending = 0
  function literal(end: number) {
    if (pending === end) return
    written = patch.writeInt32BE(end - pending, written)
    written += current.copy(patch, written, pending, end)
  }

  let pos = 0
  while (pos + block <= current.length) {
    const from = index[bucket(current, pos)] - 1
    if (from < 0 || current.readUInt32LE(pos) !== previous.readUInt32LE(from)) {
      pos++
      continue
    }
    let length = 4
    const remaining = Math.min(current.length - pos, previous.length - from)
    while (length < remaining && current[pos + length] === previous[from + length])
      length++
    if (length < block) {
      pos++
      continue
    }
    let back = 0
    while (pos - back > pending && from > back && current[pos - back - 1] === previous[from - back - 1])
      back++
    literal(pos - back)
    written = patch.writeInt32BE(-(length + back), written)
    written = patch.writeUInt32BE(from - back, written)
    pos += length
    pending = pos
  }
  literal(current.length)
  return patch.subarray(0, written)
}

export function encode(previous: Basis, current: Target) {
  const header = Buffer.alloc(headerSize)
  magic.copy(header)
  header[7] = version
  header.writeUInt32BE(previous.bytes.length, 8)
  header.writeUInt32BE(current.bytes.length, 12)
  header.writeUInt32BE(current.packStart, 16)
  header.writeUInt32BE(current.packLength, 20)
  previous.digest.copy(header, 24)
  current.digest.copy(header, 56)
  const patch = deflateRawSync(diff(previous.bytes, current.bytes))
  const body = Buffer.concat([header, patch])
  if (body.length + 32 > limit) throw new Error("Delta exceeds 24 MiB")
  return Buffer.concat([body, sha256(body)])
}

function inflate(compressed: Buffer, maxOutputLength: number) {
  try {
    // Older Node 24 releases ignore rejectGarbageAfterEnd. Check exact consumption.
    const { buffer, engine } = inflateRawSync(compressed, { info: true, maxOutputLength }) as unknown as {
      buffer: Buffer
      engine: { bytesWritten: number }
    }
    if (engine.bytesWritten === compressed.length) return buffer
  } catch {}
  throw new Error("Invalid or oversized compressed delta")
}

function decode(bytes: Buffer, previous?: Basis) {
  if (!isDelta(bytes) || bytes.length <= headerSize + 32 || bytes.length > limit)
    throw new Error("Expected a handoff delta up to 24 MiB")
  if (bytes[7] !== version) throw new Error("Unsupported handoff delta version")
  if (!sha256(bytes.subarray(0, -32)).equals(bytes.subarray(-32)))
    throw new Error("Delta checksum mismatch")

  const basisSize = bytes.readUInt32BE(8)
  const size = bytes.readUInt32BE(12)
  const packStart = bytes.readUInt32BE(16)
  const packLength = bytes.readUInt32BE(20)
  if (
    basisSize < 256 || basisSize > limit ||
    packStart < 256 || packStart > 1024 * 1024 ||
    packLength < 32 || packLength > 16 * 1024 * 1024 ||
    packStart + packLength + 3 > size ||
    size - packLength + 4 * Math.ceil(packLength / 3) > limit
  ) throw new Error("Invalid delta sizes")
  if (previous && (previous.bytes.length !== basisSize || !previous.digest.equals(bytes.subarray(24, 56))))
    throw new Error("Delta requires the exact previous archive")

  const patch = inflate(bytes.subarray(headerSize, -32), size + 4)
  const output = previous && Buffer.alloc(size)
  let pos = 0
  let lastWasLiteral = false
  for (let i = 0; i < patch.length;) {
    if (i + 4 > patch.length) throw new Error("Truncated delta instruction")
    const instruction = patch.readInt32BE(i)
    const length = Math.abs(instruction)
    i += 4
    if (!length || pos + length > size) throw new Error("Invalid delta length")
    if (instruction > 0) {
      if (lastWasLiteral || i + length > patch.length) throw new Error("Invalid delta literal")
      if (output) patch.copy(output, pos, i, i + length)
      i += length
    } else {
      if (length < block || i + 4 > patch.length) throw new Error("Invalid delta copy")
      const from = patch.readUInt32BE(i)
      i += 4
      if (from + length > basisSize) throw new Error("Delta copy outside previous archive")
      if (output) previous.bytes.copy(output, pos, from, from + length)
    }
    lastWasLiteral = instruction > 0
    pos += length
  }
  if (pos !== size) throw new Error("Incomplete delta")
  return { output, packStart, packLength }
}

/** Check framing, checksum, sizes and every instruction without reading the basis. */
export function validateDelta(bytes: Buffer): void {
  decode(bytes)
}

export function reconstruct(bytes: Buffer, previous: Basis) {
  const { output, packStart, packLength } = decode(bytes, previous)
  if (!output) throw new Error("Missing previous archive")
  const end = packStart + packLength
  const pack = output.toString("base64", packStart, end)
  const archive = Buffer.concat([output.subarray(0, packStart), Buffer.from(pack), output.subarray(end)])
  if (!sha256(archive).equals(bytes.subarray(56, 88))) throw new Error("Delta output checksum mismatch")
  return { archive, packStart, packLength }
}

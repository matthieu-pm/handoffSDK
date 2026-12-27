import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import type { TLSSocket } from "node:tls"

const attempts = 5
const lifetime = 60000
const chunkSize = 64 * 1024
const accepted = Buffer.from([1])
const rejected = Buffer.from([0])

export type TransferProgress = {
  direction: "send" | "receive"
  phase: "transferring" | "retrying" | "resuming" | "verifying" | "published" | "confirmed"
  bytes: number
  total?: number
}

export type OnProgress = (event: TransferProgress) => void

export function progress(direction: TransferProgress["direction"], callback?: OnProgress) {
  return (phase: TransferProgress["phase"], bytes: number, total?: number) => {
    try {
      if (callback) {
        const result = callback({ direction, phase, bytes, total })
        Promise.resolve(result).catch(() => {})
      }
    } catch {
      // A display failure must not change the outcome after publication.
    }
  }
}

type Report = ReturnType<typeof progress>

export class Interrupted extends Error {}

function digest(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest()
}

function authenticate(secret: Buffer, request: Buffer) {
  return createHmac("sha256", secret).update("handoff2 request\0").update(request).digest()
}

function receipt(secret: Buffer, id: Buffer, bytes: Buffer) {
  return createHmac("sha256", secret).update("handoff2 published\0").update(id).update(bytes).digest()
}

function uint(value: number) {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32BE(value)
  return buffer
}

function read(socket: TLSSocket, size: number, partial = false) {
  return new Promise<Buffer>((resolve, reject) => {
    function cleanup() {
      socket.off("readable", ready).off("close", lost).off("end", lost)
    }
    function lost() {
      cleanup()
      reject(new Interrupted())
    }
    function ready() {
      const bytes = socket.read(partial ? Math.min(socket.readableLength || 1, size) : size)
      if (!bytes) {
        if (socket.destroyed || socket.readableEnded) lost()
        return
      }
      cleanup()
      if (!partial && bytes.length !== size) reject(new Interrupted())
      else resolve(bytes)
    }
    socket.on("readable", ready).once("close", lost).once("end", lost)
    ready()
  })
}

function write(socket: TLSSocket, bytes: Buffer) {
  return new Promise<void>((resolve, reject) => {
    socket.write(bytes, (error) => error ? reject(new Interrupted()) : resolve())
  })
}

export function reliableSender(
  bytes: Buffer,
  secret: Buffer,
  report: Report,
  available: () => boolean,
  close: () => void,
  stop: AbortSignal,
) {
  const checksum = digest(bytes)
  let recipient: Buffer | undefined
  let active: TLSSocket | undefined
  let count = 0
  let confirmed = false
  let sent = 0

  async function serve(socket: TLSSocket) {
    // All fields, including the receiver's independent resume secret, travel inside pinned TLS.
    const request = await read(socket, 100)
    const mac = request.subarray(0, 32)
    const id = request.subarray(32, 64)
    const offset = request.readUInt32BE(64)
    const prefix = request.subarray(68)
    if (
      !available() ||
      confirmed ||
      count >= attempts ||
      !timingSafeEqual(mac, authenticate(secret, request.subarray(32))) ||
      (recipient ? !timingSafeEqual(recipient, id) : offset !== 0) ||
      offset > bytes.length ||
      !timingSafeEqual(prefix, digest(bytes.subarray(0, offset)))
    ) {
      socket.end(rejected)
      return
    }

    if (!recipient) {
      const timer = setTimeout(close, lifetime)
      stop.addEventListener("abort", () => clearTimeout(timer), { once: true })
      recipient = id
    }
    active?.destroy()
    active = socket
    count++
    socket.setTimeout(30000)
    socket.once("close", () => {
      if (active === socket && (confirmed || count >= attempts)) close()
    })
    report(count === 1 ? "transferring" : "resuming", offset, bytes.length)
    await write(socket, Buffer.concat([accepted, uint(bytes.length), uint(offset), checksum]))
    for (let start = offset; start < bytes.length; start += chunkSize) {
      const chunk = bytes.subarray(start, start + chunkSize)
      await write(socket, chunk)
      if (start + chunk.length > sent) {
        sent = start + chunk.length
        report("transferring", sent, bytes.length)
      }
    }

    const status = await read(socket, 1)
    if (active !== socket || !available()) return
    if (!status.equals(accepted)) return close()
    const proof = await read(socket, 32)
    if (active !== socket || !available()) return
    if (!timingSafeEqual(proof, receipt(secret, id, bytes))) return close()
    confirmed = true
    report("confirmed", bytes.length, bytes.length)
    // Keep the relay bridge alive until the peer has read the response.
    socket.setTimeout(5000)
    socket.write(accepted)
    socket.resume()
  }

  return {
    serve,
    get claimed() {
      return !!recipient
    },
    get confirmed() {
      return confirmed
    },
  }
}

export async function reliableReceive(
  dial: (signal: AbortSignal) => Promise<TLSSocket>,
  secret: Buffer,
  limit: number,
  publish: (bytes: Buffer) => Promise<void>,
  report: Report,
) {
  const deadline = AbortSignal.timeout(lifetime)
  const id = randomBytes(32)
  let bytes: Buffer | undefined
  let checksum: Buffer | undefined
  let offset = 0
  let published = false
  for (let attempt = 0; attempt < attempts; attempt++) {
    let socket: TLSSocket | undefined
    try {
      if (attempt) {
        report("retrying", offset, bytes?.length)
        await delay(150 * 2 ** (attempt - 1), undefined, { signal: deadline })
      }
      socket = await dial(deadline)
      const prefix = digest(bytes?.subarray(0, offset) ?? Buffer.alloc(0))
      const request = Buffer.concat([id, uint(offset), prefix])
      await write(socket, Buffer.concat([authenticate(secret, request), request]))
      if (!(await read(socket, 1)).equals(accepted)) throw new Error("Handoff request rejected")
      const header = await read(socket, 40)
      const total = header.readUInt32BE()
      if (!total || total > limit || header.readUInt32BE(4) !== offset)
        throw new Error("Invalid handoff size or resume offset")
      const hash = header.subarray(8)
      if (checksum && (bytes?.length !== total || !checksum.equals(hash)))
        throw new Error("Handoff changed during resume")
      checksum = hash
      bytes ??= Buffer.alloc(total)
      report(attempt ? "resuming" : "transferring", offset, total)
      while (offset < total) {
        const chunk = await read(socket, Math.min(chunkSize, total - offset), true)
        offset += chunk.copy(bytes, offset)
        report("transferring", offset, total)
      }
      if (socket.readableLength) throw new Error("Unexpected data after handoff")
      if (!published) {
        report("verifying", total, total)
        try {
          if (!digest(bytes).equals(hash)) throw new Error("Handoff digest mismatch")
          await publish(bytes)
        } catch (error) {
          await write(socket, rejected).catch(() => {})
          throw error
        }
        published = true
        report("published", total, total)
      }
      await write(socket, Buffer.concat([accepted, receipt(secret, id, bytes)]))
      if (!(await read(socket, 1)).equals(accepted)) throw new Error("Invalid handoff confirmation")
      return
    } catch (error) {
      if (deadline.aborted) break
      if (!(error instanceof Interrupted)) {
        if (published) break
        throw error
      }
    } finally {
      socket?.destroy()
    }
  }
  if (published) throw new Error("Handoff saved, but delivery confirmation was interrupted")
  throw new Error(deadline.aborted ? "Transfer timed out" : "Transfer interrupted. Start a new transfer.")
}

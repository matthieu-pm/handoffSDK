import { execFile } from "node:child_process"
import { createHash, randomBytes, timingSafeEqual, X509Certificate } from "node:crypto"
import { once } from "node:events"
import { lstat } from "node:fs/promises"
import { isIP, SocketAddress, type Socket } from "node:net"
import { addAbortSignal, type Readable } from "node:stream"
import { connect, createServer, type TLSSocket } from "node:tls"
import { promisify } from "node:util"
import { bridge, endpoint as relayEndpoint, joinRelay } from "./relay.js"
import { executable } from "./platform.js"
import { archiveBytes, validateArchive } from "./archive.js"
import { isDelta, validateDelta } from "./delta-codec.js"
import { isSealed, validateSealed, MAX_SEALED_BYTES as transferByteLimit } from "./protect.js"
import { publish as publishFile } from "./protect-files.js"
import { Interrupted, progress, reliableReceive, reliableSender, type OnProgress } from "./reliable.js"

const minVersion = "TLSv1.3"

function validAddress(host: string) {
  if (isIP(host) === 4) return host !== "0.0.0.0"
  if (isIP(host) !== 6 || host.includes("%")) return false
  const ip = new SocketAddress({ address: host, family: "ipv6" }).address
  return ip !== "::" && ip !== "::ffff:0.0.0.0"
}

function pin(cert: X509Certificate) {
  return createHash("sha256").update(cert.raw).digest("base64url")
}

function parse(code: string) {
  const invalid = new Error("Invalid handoff pairing code")
  if (typeof code !== "string" || code.length > 420) throw invalid
  const [version, host, target, fingerprint, token, extra] = code.split("/")
  if (
    extra !== undefined ||
    !/^[\w-]{43}$/.test(fingerprint) ||
    !/^[\w-]{43}$/.test(token) ||
    Buffer.from(token, "base64url").toString("base64url") !== token
  )
    throw invalid

  const reliable = version === "handoff2" || version === "handoff-relay2"
  const auth = { fingerprint, secret: Buffer.from(token, "base64url"), reliable }
  if (version === "handoff-relay1" || version === "handoff-relay2") {
    if (!/^[a-f0-9]{32}$/.test(target)) throw invalid
    relayEndpoint(host)
    return { ...auth, route: { relay: host, room: target } }
  }
  if (
    (version !== "handoff1" && version !== "handoff2") ||
    !validAddress(host) ||
    !/^[1-9]\d{0,4}$/.test(target) ||
    Number(target) > 65535
  )
    throw invalid
  return { ...auth, route: { host, port: Number(target) } }
}

async function bounded(input: Readable, framed = false, report?: ReturnType<typeof progress>) {
  const bytes = Buffer.alloc(framed ? transferByteLimit + 4 : transferByteLimit)
  let size = 0
  for await (const chunk of input) {
    if (size + chunk.length > bytes.length) throw new Error("Handoff exceeds 24 MiB")
    size += chunk.copy(bytes, size)
    if (framed && size >= 4) {
      const length = bytes.readUInt32BE()
      if (!length || length > transferByteLimit || size > length + 4) throw new Error("Invalid relay archive size")
      report?.("transferring", size - 4, length)
      if (size === length + 4) return bytes.subarray(4, size)
    } else if (!framed) report?.("transferring", size)
  }
  if (!size) throw new Error("No archive received")
  if (framed) throw new Error("Incomplete relay archive")
  return bytes.subarray(0, size)
}

async function validate(bytes: Buffer) {
  if (isSealed(bytes)) {
    validateSealed(bytes)
    return "sealed"
  }
  if (isDelta(bytes)) {
    validateDelta(bytes)
    return "delta"
  }
  await validateArchive(bytes)
  return "archive"
}

export async function send(
  file: string,
  { host = "127.0.0.1", seconds = 300, relay, reliable, onProgress }: {
    host?: string
    seconds?: number
    relay?: string
    reliable?: boolean
    onProgress?: OnProgress
  },
) {
  if (relay !== undefined) {
    relayEndpoint(relay)
    host = "127.0.0.1"
  }
  if (!validAddress(host)) throw new Error("Choose a concrete LAN or VPN IP address")
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 3600)
    throw new Error("Choose a lifetime of 1 to 3600 seconds")
  const bytes = await archiveBytes(file, transferByteLimit)
  const certificate = promisify(execFile)(executable("openssl"), [
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-subj",
    "/CN=handoff",
    "-days",
    "1",
    "-keyout",
    process.platform === "darwin" ? "/dev/stdout" : "-",
  ]).catch(() => {
    throw new Error("Cannot generate a handoff certificate. Check that OpenSSL 3+ is on PATH.")
  })
  const [{ stdout: pem }] = await Promise.all([certificate, validate(bytes)])
  const fingerprint = pin(new X509Certificate(pem))
  const secret = randomBytes(32)
  const peers = new Set<Socket>()
  const report = progress("send", onProgress)
  const stop = new AbortController()
  const session = reliable ? reliableSender(bytes, secret, report, available, close, stop.signal) : undefined
  let claimed = false
  const server = createServer({ cert: pem, key: pem, minVersion, handshakeTimeout: 5000 }, (socket) => {
    socket.on("error", () => socket.destroy())
    socket.setTimeout(5000, () => socket.destroy())
    if (session) {
      session.serve(socket).catch(() => socket.destroy())
      return
    }
    socket.on("readable", authenticate)

    function authenticate() {
      const token = socket.read(secret.length)
      if (!token) return
      socket.off("readable", authenticate)
      if (claimed || !available()) return socket.destroy()
      if (token.length !== secret.length || !timingSafeEqual(secret, token)) return socket.destroy()
      claimed = true
      socket.once("close", close)
      socket.setTimeout(30000)
      report("transferring", 0, bytes.length)
      const sent = () => report("transferring", bytes.length, bytes.length)
      if (!relay) return socket.end(bytes, sent)

      // Closing the local TLS socket can tear down the bridge with bytes still queued.
      // Let the receiver close it after reading the complete encrypted frame.
      const header = Buffer.alloc(4)
      header.writeUInt32BE(bytes.length)
      socket.write(header)
      socket.write(bytes, (error) => {
        if (!error) sent()
      })
      socket.resume()
    }
  })
  server.maxConnections = 16
  server.on("connection", (peer) => {
    peers.add(peer)
    peer.once("close", () => peers.delete(peer))
  })
  server.listen(0, host)
  await once(server, "listening")
  const endpoint = server.address()
  if (!endpoint || typeof endpoint === "string") throw new Error("Expected a TCP socket")
  const { port } = endpoint
  const room = randomBytes(16).toString("hex")
  const version = reliable ? 2 : 1
  const target = relay ? ["handoff-relay" + version, relay, room] : ["handoff" + version, host, port]
  const code = [...target, fingerprint, secret.toString("base64url")].join("/")
  const closed: Promise<void> = once(server, "close").then(() => undefined)
  const expires = Date.now() + seconds * 1000
  const timer = setTimeout(close, seconds * 1000)

  let reconnect: NodeJS.Timeout | undefined
  let registrations = 0

  function available() {
    return server.listening && Date.now() < expires
  }

  async function register(address: string) {
    registrations++
    const tunnel = await joinRelay(address, room, 1, stop.signal)
    if (!available()) throw new Error("Transfer expired during relay registration.")
    tunnel.once("close", () => retry(50))
    bridge(tunnel, port).catch(() => tunnel.destroy())

    function retry(wait: number) {
      if (!session || session.confirmed || !available() || registrations >= 8) return close()
      reconnect = setTimeout(() => register(address).catch(() => retry(wait * 2)), wait)
    }
  }

  if (relay) {
    try {
      await register(relay)
    } catch (error) {
      close()
      throw error
    }
  }

  function close() {
    clearTimeout(reconnect)
    stop.abort()
    clearTimeout(timer)
    if (server.listening) server.close()
    for (const peer of peers) peer.destroy()
  }

  return {
    code,
    closed,
    close,
    get claimed() {
      return session?.claimed ?? claimed
    },
    get confirmed() {
      return session?.confirmed ?? false
    },
  }
}

export async function receive(
  code: string,
  file: string,
  { onProgress }: { onProgress?: OnProgress } = {},
): Promise<void> {
  await receivePayload(code, file, { onProgress })
}

export async function receivePayload(
  code: string,
  file: string,
  { onProgress }: { onProgress?: OnProgress } = {},
): ReturnType<typeof validate> {
  const { route, fingerprint, secret, reliable } = parse(code)
  const report = progress("receive", onProgress)
  const existing = await lstat(file).catch((error) => {
    if (error.code !== "ENOENT") throw error
  })
  if (existing) throw new Error("Output already exists")

  async function dial(signal: AbortSignal) {
    let socket: TLSSocket | undefined
    try {
      const target = route.relay === undefined
        ? route
        : { socket: await joinRelay(route.relay, route.room, 2, signal) }
      socket = connect({ ...target, minVersion, rejectUnauthorized: false })
      socket.on("error", () => socket?.destroy())
      addAbortSignal(signal, socket)
      if (reliable) socket.setTimeout(10000, () => socket?.destroy(new Interrupted()))
      await once(socket, "secureConnect")
    } catch (error) {
      socket?.destroy()
      if (signal.aborted) throw new Error("Transfer timed out")
      throw reliable ? new Interrupted() : error
    }
    // Never send application data until the out-of-band pin has been verified.
    const cert = socket.getPeerX509Certificate()
    if (!cert || pin(cert) !== fingerprint) {
      socket.destroy()
      throw new Error("Handoff certificate mismatch")
    }
    return socket
  }

  let kind: Awaited<ReturnType<typeof validate>> = "archive"
  async function publish(bytes: Buffer) {
    kind = await validate(bytes)
    await publishFile(file, bytes)
  }
  if (reliable) {
    await reliableReceive(dial, secret, transferByteLimit, publish, report)
    return kind
  }
  const socket = await dial(AbortSignal.timeout(60000))
  try {
    socket.write(secret)
    const bytes = await bounded(socket, route.relay !== undefined, report)
    report("verifying", bytes.length, bytes.length)
    await publish(bytes)
    report("published", bytes.length, bytes.length)
    return kind
  } finally {
    socket.destroy()
  }
}

import { execFile } from "node:child_process"
import { createHash, randomBytes, timingSafeEqual, X509Certificate } from "node:crypto"
import { once } from "node:events"
import { constants } from "node:fs"
import { link, lstat, mkdtemp, open, rm, writeFile } from "node:fs/promises"
import { isIP, SocketAddress, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { Readable } from "node:stream"
import { connect, createServer } from "node:tls"
import { promisify } from "node:util"
import { bridge, endpoint as relayEndpoint, joinRelay } from "./relay.js"
import { executable, privateAcl, windows } from "./platform.js"
import { verified } from "./core.js"
import { decodeTasks } from "./tasks.js"
import { scanReview } from "./secrets.js"

const limit = 24 * 1024 * 1024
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

  const auth = { fingerprint, secret: Buffer.from(token, "base64url") }
  if (version === "handoff-relay1") {
    if (!/^[a-f0-9]{32}$/.test(target)) throw invalid
    relayEndpoint(host)
    return { ...auth, route: { relay: host, room: target } }
  }
  if (
    version !== "handoff1" ||
    !validAddress(host) ||
    !/^[1-9]\d{0,4}$/.test(target) ||
    Number(target) > 65535
  )
    throw invalid
  return { ...auth, route: { host, port: Number(target) } }
}

async function bounded(input: Readable, framed = false) {
  const bytes = Buffer.alloc(framed ? limit + 4 : limit)
  let size = 0
  for await (const chunk of input) {
    if (size + chunk.length > bytes.length) throw new Error("Handoff exceeds 24 MiB")
    size += chunk.copy(bytes, size)
    if (framed && size >= 4) {
      const length = bytes.readUInt32BE()
      if (!length || length > limit || size > length + 4) throw new Error("Invalid relay archive size")
      if (size === length + 4) return bytes.subarray(4, size)
    }
  }
  if (!size) throw new Error("No archive received")
  if (framed) throw new Error("Incomplete relay archive")
  return bytes.subarray(0, size)
}

async function validate(bytes: Buffer, destination?: string) {
  const root = destination === undefined ? tmpdir() : dirname(destination)
  const dir = await mkdtemp(join(root, ".handoff-"))
  try {
    privateAcl(dir, "protect")
    const file = join(dir, "archive")
    await writeFile(file, bytes, { flag: "wx", mode: 0o600 })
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
    if (destination !== undefined) await link(file, destination)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function archiveBytes(file: string) {
  const before = windows ? await lstat(file, { bigint: true }) : undefined
  if (before && !before.isFile()) throw new Error("Expected a regular handoff up to 24 MiB")
  const input = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let bytes: Buffer
  try {
    const stat = await input.stat({ bigint: true })
    if (before && (stat.dev !== before.dev || stat.ino !== before.ino)) throw new Error("Archive changed during open")
    if (!stat.isFile() || stat.size > limit) throw new Error("Expected a regular handoff up to 24 MiB")
    bytes = await bounded(input.createReadStream({ autoClose: false }))
  } finally {
    await input.close()
  }
  return bytes
}

export async function send(
  file: string,
  { host = "127.0.0.1", seconds = 300, relay }: { host?: string; seconds?: number; relay?: string },
) {
  if (relay !== undefined) {
    relayEndpoint(relay)
    host = "127.0.0.1"
  }
  if (!validAddress(host)) throw new Error("Choose a concrete LAN or VPN IP address")
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 3600)
    throw new Error("Choose a lifetime of 1 to 3600 seconds")
  const bytes = await archiveBytes(file)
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
  let claimed = false
  const server = createServer({ cert: pem, key: pem, minVersion, handshakeTimeout: 5000 }, (socket) => {
    socket.on("error", () => socket.destroy())
    socket.setTimeout(5000, () => socket.destroy())
    socket.on("readable", authenticate)

    function authenticate() {
      const token = socket.read(secret.length)
      if (!token) return
      socket.off("readable", authenticate)
      if (claimed || !server.listening || Date.now() >= expires) return socket.destroy()
      if (token.length !== secret.length || !timingSafeEqual(secret, token)) return socket.destroy()
      claimed = true
      socket.once("close", close)
      socket.setTimeout(30000)
      if (!relay) return socket.end(bytes)

      // Closing the local TLS socket can tear down the bridge with bytes still queued.
      // Let the receiver close it after reading the complete encrypted frame.
      const header = Buffer.alloc(4)
      header.writeUInt32BE(bytes.length)
      socket.write(header)
      socket.write(bytes)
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
  const room = randomBytes(16).toString("hex")
  const target = relay ? ["handoff-relay1", relay, room] : ["handoff1", host, endpoint.port]
  const code = [...target, fingerprint, secret.toString("base64url")].join("/")
  const closed: Promise<void> = once(server, "close").then(() => undefined)
  const expires = Date.now() + seconds * 1000
  const timer = setTimeout(close, seconds * 1000)

  let tunnel: Socket | undefined
  if (relay) {
    try {
      tunnel = await joinRelay(relay, room, 1)
      if (!server.listening) throw new Error("Transfer expired during relay registration.")
      tunnel.once("close", close)
      bridge(tunnel, endpoint.port).catch(close)
    } catch (error) {
      close()
      throw error
    }
  }

  function close() {
    tunnel?.destroy()
    clearTimeout(timer)
    if (server.listening) server.close()
    for (const peer of peers) peer.destroy()
  }

  return {
    code,
    closed,
    close,
    get claimed() {
      return claimed
    },
  }
}

export async function receive(code: string, file: string): Promise<void> {
  const { route, fingerprint, secret } = parse(code)
  const existing = await lstat(file).catch((error) => {
    if (error.code !== "ENOENT") throw error
  })
  if (existing) throw new Error("Output already exists")

  // Trust only the out-of-band certificate pin, checked before writing any application data.
  const target =
    route.relay === undefined ? route : { socket: await joinRelay(route.relay, route.room, 2) }
  const socket = connect({ ...target, minVersion, rejectUnauthorized: false })
  const timer = setTimeout(() => socket.destroy(new Error("Transfer timed out")), 60000)
  try {
    await once(socket, "secureConnect")
    const cert = socket.getPeerX509Certificate()
    if (!cert || pin(cert) !== fingerprint) throw new Error("Handoff certificate mismatch")
    socket.write(secret)
    await validate(await bounded(socket, route.relay !== undefined), file)
  } finally {
    clearTimeout(timer)
    socket.destroy()
  }
}

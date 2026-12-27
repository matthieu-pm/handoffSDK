import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash, randomBytes, X509Certificate } from "node:crypto"
import { once } from "node:events"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { connect as tcp, createServer as tcpServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { connect, createServer } from "node:tls"
import { capture, inspect } from "../dist/core.js"
import { bridge, joinRelay, relay } from "../dist/relay.js"
import { receive, send } from "../dist/transfer.js"

const host = "127.0.0.1"

async function fixture(t, work = "working") {
  const dir = mkdtempSync(join(tmpdir(), "handoff-transfer-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, "source.handoff")
  const out = join(dir, "out.handoff")
  const git = (...args) => execFileSync("git", args, { cwd: dir })
  git("init", "-q", "--template=")
  writeFileSync(join(dir, "a"), "shared")
  git("add", "a")
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "-qm",
    "base",
  )
  writeFileSync(join(dir, "a"), "staged")
  git("add", "a")
  writeFileSync(join(dir, "a"), work)
  const context = { goal: "Keep 文\nworking", messages: [], next: "", services: ["openai"] }
  const manifest = await capture({ workspace: dir, file, context })
  return { dir, file, out, manifest }
}

test("sends a validated snapshot once, preserving its exact bytes and private mode", async (t) => {
  const { file, out, manifest } = await fixture(t, randomBytes(256 * 1024))
  const original = readFileSync(file)
  const live = await send(file, { host })
  t.after(live.close)
  writeFileSync(file, "changed after pairing")
  const [, ip, port, pin, token] = live.code.split("/")
  assert.equal(ip, host)
  assert.ok(Number(port) > 0)
  assert.equal(Buffer.from(pin, "base64url").length, 32)
  assert.equal(Buffer.from(token, "base64url").length, 32)
  await receive(live.code, out)
  await live.closed
  assert.deepEqual(readFileSync(out), original)
  assert.deepEqual(await inspect(out), manifest)
  assert.equal(statSync(out).mode & 0o777, 0o600)
  await assert.rejects(receive(live.code, out + ".again"))
  assert.ok(!existsSync(out + ".again"))
})

test("bad pin, secret, plaintext and short authentication leave the code usable", async (t) => {
  const { file, out } = await fixture(t)
  const live = await send(file, { host })
  t.after(live.close)
  const fields = live.code.split("/")
  const port = Number(fields[2])
  const bad = (i) => fields.with(i, Buffer.alloc(32).toString("base64url")).join("/")
  await assert.rejects(receive(bad(3), out), /certificate/)
  await assert.rejects(receive(bad(4), out))
  const plain = tcp({ host, port })
  const data = []
  plain.on("data", (chunk) => data.push(chunk))
  plain.end("GET / HTTP/1.1\r\n\r\n")
  await once(plain, "close")
  assert.equal(Buffer.concat(data).includes("sha256"), false)
  const short = connect({ host, port, rejectUnauthorized: false })
  await once(short, "secureConnect")
  short.end("short")
  await once(short, "close")
  assert.ok(!existsSync(out))
  await receive(live.code, out)
  await live.closed
})

test("only one concurrent recipient can claim the archive", async (t) => {
  const { file, out } = await fixture(t)
  const live = await send(file, { host })
  t.after(live.close)
  const files = [out, out + ".second"]
  const results = await Promise.allSettled(files.map((path) => receive(live.code, path)))
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1)
  assert.equal(files.filter(existsSync).length, 1)
  await live.closed
})

test(
  "expiry and explicit close terminate idle clients and reject later use",
  { timeout: 5000 },
  async (t) => {
    const { file, out } = await fixture(t)
    for (const manual of [true, false]) {
      const live = await send(file, { host, seconds: 1 })
      t.after(live.close)
      const idle = tcp({ host, port: Number(live.code.split("/")[2]) })
      await once(idle, "connect")
      idle.on("error", (error) => assert.equal(error.code, "ECONNRESET"))
      const ended = new Promise((resolve) => idle.once("close", resolve))
      if (manual) live.close()
      await Promise.all([live.closed, ended])
      await assert.rejects(receive(live.code, out))
      assert.ok(!existsSync(out))
    }
  },
)

test("existing files and dangling symlinks are never replaced", async (t) => {
  const { file, out } = await fixture(t)
  const live = await send(file, { host })
  t.after(live.close)
  writeFileSync(out, "preserve")
  await assert.rejects(receive(live.code, out), /exists/)
  assert.equal(readFileSync(out, "utf8"), "preserve")
  symlinkSync(out + ".missing", out + ".link")
  await assert.rejects(receive(live.code, out + ".link"), /exists/)
  assert.ok(!existsSync(out + ".missing"))
  await receive(live.code, out + ".new")
})

test("rejects malformed pairing, unsafe bind, lifetime and archive inputs", async (t) => {
  const { file, out } = await fixture(t)
  for (const code of ["", "handoff1", "http://127.0.0.1:123", "handoff1/127.0.0.1/1/pin/1234"])
    await assert.rejects(receive(code, out), /pairing/)
  for (const host of ["", "0.0.0.0", "0:0::0", "example.com"])
    await assert.rejects(send(file, { host }), /address/)
  for (const seconds of [0, -1, 0.1, NaN, 3601])
    await assert.rejects(send(file, { host, seconds }), /lifetime/)
  symlinkSync(file, out)
  await assert.rejects(send(out, { host }))
  const archive = JSON.parse(readFileSync(file))
  const grant = { tokens: { openai: "synthetic" } }
  writeFileSync(file, JSON.stringify({ ...archive, grant }))
  await assert.rejects(send(file, { host }), /extra fields/)
  archive.data.manifest.context.goal = "edited"
  writeFileSync(file, JSON.stringify(archive))
  await assert.rejects(send(file, { host }), /checksum/)
  const pack = Buffer.from(archive.data.pack, "base64")
  pack[pack.length - 1] ^= 1
  archive.data.pack = pack.toString("base64")
  archive.sha256 = createHash("sha256").update(JSON.stringify(archive.data)).digest("hex")
  writeFileSync(file, JSON.stringify(archive))
  await assert.rejects(send(file, { host }), /Git pack/)
  writeFileSync(file, JSON.stringify(grant))
  await assert.rejects(send(file, { host }))
  truncateSync(file, 24 * 1024 * 1024 + 1)
  await assert.rejects(send(file, { host }), /24 MiB/)
})

test("a pinned peer cannot publish invalid, truncated, oversized or grant-bearing data", async (t) => {
  const { dir, file, out } = await fixture(t)
  const pem = execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-subj",
      "/CN=test",
      "-days",
      "1",
      "-keyout",
      process.platform === "darwin" ? "/dev/stdout" : "-",
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  )
  const pin = createHash("sha256").update(new X509Certificate(pem).raw).digest("base64url")
  const secret = Buffer.alloc(32, 1)
  let response
  const server = createServer({ cert: pem, key: pem }, (socket) => {
    socket.on("error", () => socket.destroy())
    socket.once("data", () => {
      if (response === bytes) writeFileSync(out, "concurrent writer")
      socket.end(response)
    })
  })
  server.listen(0, host)
  await once(server, "listening")
  t.after(() => server.close())
  const code = ["handoff1", host, server.address().port, pin, secret.toString("base64url")].join("/")
  const bytes = readFileSync(file)
  const archive = JSON.parse(bytes)
  archive.data.manifest.context.grant = { tokens: { openai: "synthetic" } }
  const original = readdirSync(dir)
  for (response of [
    "{}",
    bytes.subarray(0, -1),
    JSON.stringify(archive),
    Buffer.alloc(24 * 1024 * 1024 + 1),
  ]) {
    await assert.rejects(receive(code, out))
    assert.deepEqual(readdirSync(dir), original)
  }
  response = bytes
  await assert.rejects(receive(code, out), { code: "EEXIST" })
  assert.equal(readFileSync(out, "utf8"), "concurrent writer")

  const forwarder = await relay()
  t.after(forwarder.close)
  const address = host + ":" + forwarder.port
  for (const [length, expected] of [
    [100, /Incomplete relay/],
    [25 * 1024 * 1024, /archive size/],
  ]) {
    const room = randomBytes(16).toString("hex")
    const tunnel = await joinRelay(address, room, 1)
    t.after(() => tunnel.destroy())
    response = Buffer.alloc(8)
    response.writeUInt32BE(length)
    const pairing = ["handoff-relay1", address, room, pin, secret.toString("base64url")].join("/")
    await Promise.all([
      bridge(tunnel, server.address().port),
      assert.rejects(receive(pairing, out + ".relay"), expected),
    ])
    assert.ok(!existsSync(out + ".relay"))
  }
})

test("relays a single pinned session across outbound connections", { timeout: 15000 }, async (t) => {
  const { file, out } = await fixture(t, randomBytes(512 * 1024))
  const server = await relay()
  t.after(server.close)
  const live = await send(file, { relay: host + ":" + server.port })
  t.after(live.close)
  assert.match(live.code, /^handoff-relay1\//)
  await receive(live.code, out)
  assert.deepEqual(readFileSync(file), readFileSync(out))
  await live.closed
  await assert.rejects(receive(live.code, out + ".again"))
})

test(
  "relayed authentication fails closed on a wrong pin, secret or expired code",
  { timeout: 15000 },
  async (t) => {
    const { file, out } = await fixture(t)
    const server = await relay()
    t.after(server.close)
    const address = host + ":" + server.port
    for (const index of [3, 4]) {
      const live = await send(file, { relay: address })
      t.after(live.close)
      const parts = live.code.split("/")
      const altered = parts.with(index, Buffer.alloc(32).toString("base64url")).join("/")
      await assert.rejects(receive(altered, out), index === 3 ? /certificate/ : undefined)
      await live.closed
      assert.ok(!existsSync(out))
    }
    const expired = await send(file, { relay: address, seconds: 1 })
    t.after(expired.close)
    await expired.closed
    await assert.rejects(receive(expired.code, out))
    assert.ok(!existsSync(out))
  },
)

test("only the room and TLS traffic cross the relay", { timeout: 20000 }, async (t) => {
  const { file, out } = await fixture(t, randomBytes(2 * 1024 * 1024))
  const server = await relay()
  t.after(server.close)
  const traffic = []
  const proxy = tcpServer((client) => {
    const upstream = tcp({ host, port: server.port })
    for (const socket of [client, upstream]) {
      socket.on("data", (chunk) => traffic.push(chunk))
      socket.on("error", () => socket.destroy())
    }
    client.pipe(upstream).pipe(client)
  })
  proxy.listen(0, host)
  await once(proxy, "listening")
  t.after(() => proxy.close())
  const live = await send(file, { relay: host + ":" + proxy.address().port })
  t.after(live.close)
  const [, , room, , token] = live.code.split("/")
  assert.match(room, /^[a-f0-9]{32}$/)
  await assert.rejects(receive(live.code.replace(room, "1234"), out), /pairing/)
  await assert.rejects(receive(live.code.replace("handoff-relay1", "handoff1"), out), /pairing/)
  await receive(live.code, out)
  await live.closed
  const wire = Buffer.concat(traffic)
  const archive = readFileSync(file)
  assert.deepEqual(readFileSync(out), archive)
  assert.ok(wire.includes(room))
  assert.ok(!wire.includes(token))
  assert.ok(!wire.includes(Buffer.from(token, "base64url")))
  assert.ok(!wire.includes(archive.subarray(0, 64)))
})
test("validates review fields only in v2 and still transfers v1 unchanged", async (t) => {
  const { file, out } = await fixture(t)
  const archive = JSON.parse(readFileSync(file))
  const { data } = archive
  if (data.manifest.version === 2) {
    assert.deepEqual(Object.keys(data.review), ["commits", "committed", "staged", "working"])
    data.review.grant = { tokens: { openai: "synthetic" } }
    writeFileSync(file, JSON.stringify(archive))
    await assert.rejects(send(file, { host }), /extra fields/)
    delete data.review.grant
    data.review.working += "edited"
    writeFileSync(file, JSON.stringify(archive))
    await assert.rejects(send(file, { host }), /checksum/i)
    delete data.review
    writeFileSync(file, JSON.stringify(archive))
    await assert.rejects(send(file, { host }))
  }

  data.manifest.version = 1
  archive.sha256 = createHash("sha256").update(JSON.stringify(data)).digest("hex")
  const legacy = JSON.stringify(archive)
  writeFileSync(file, legacy)
  const live = await send(file, { host })
  t.after(live.close)
  await receive(live.code, out)
  await live.closed
  assert.equal(readFileSync(out, "utf8"), legacy)

  data.review = { commits: "", committed: "", staged: "", working: "" }
  writeFileSync(file, JSON.stringify(archive))
  await assert.rejects(send(file, { host }), /extra fields/)
})

test("transfer rejects credential-bearing metadata in an existing v2 archive", async (t) => {
  const { file } = await fixture(t)
  const archive = JSON.parse(readFileSync(file))
  const name = "ghp_" + "Z".repeat(36)
  archive.data.review.working = "D\0" + name + "\0"
  archive.sha256 = createHash("sha256").update(JSON.stringify(archive.data)).digest("hex")
  writeFileSync(file, JSON.stringify(archive))
  await assert.rejects(
    send(file, { host }),
    (error) => /credential in review/.test(error.message) && !error.message.includes(name),
  )
})

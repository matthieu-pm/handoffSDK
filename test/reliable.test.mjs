import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHash, createHmac, randomBytes, X509Certificate } from "node:crypto"
import { once } from "node:events"
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from "node:fs"
import { connect as tcp, createServer as proxyServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { connect, createServer } from "node:tls"
import { capture, receive, relay, send } from "../dist/index.js"

const host = "127.0.0.1"
const timeout = 20000
const hash = (bytes) => createHash("sha256").update(bytes).digest()

async function fixture(t, size = 100) {
  const dir = mkdtempSync(join(tmpdir(), "handoff-reliable-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, "source.handoff")
  const out = join(dir, "received.handoff")
  const git = (...args) => execFileSync("git", args, { cwd: dir })
  git("init", "-q", "--template=")
  writeFileSync(join(dir, "file"), "base")
  git("add", "file")
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=" + join(dir, "no-hooks"), "commit", "-qm", "base")
  writeFileSync(join(dir, "file"), randomBytes(size))
  const context = { goal: "Continue", messages: [], next: "", services: [] }
  await capture({ workspace: dir, file, context })
  return { dir, file, out, bytes: readFileSync(file) }
}

async function interrupt(t, code, port, threshold = 200 * 1024) {
  let drop
  let disconnected = false
  const proxy = proxyServer((client) => {
    const upstream = tcp({ host, port })
    for (const [source, target] of [[client, upstream], [upstream, client]]) {
      source.on("error", () => source.destroy())
      source.once("close", () => target.destroy())
    }
    drop = () => {
      disconnected = true
      upstream.destroy()
      client.end()
    }
    client.pipe(upstream)
    let size = 0
    upstream.on("data", (chunk) => {
      size += chunk.length
      if (!disconnected && size > threshold) drop()
      else client.write(chunk)
    })
  })
  proxy.listen(0, host)
  await once(proxy, "listening")
  t.after(() => proxy.close())
  const parts = code.split("/")
  if (parts[0] === "handoff2") parts[2] = String(proxy.address().port)
  else parts[1] = host + ":" + proxy.address().port
  return { code: parts.join("/"), drop: () => drop() }
}

for (const relayed of [false, true]) {
  const route = relayed ? "relay" : "direct"
  test(route + " reconnects through pinned TLS, verifies and publishes once before confirmation", { timeout }, async (t) => {
    const { file, out, bytes } = await fixture(t, 768 * 1024)
    const forwarder = relayed ? await relay() : undefined
    if (forwarder) t.after(forwarder.close)
    const events = []
    let confirmedBytes
    const live = await send(file, {
      host, reliable: true, relay: forwarder && host + ":" + forwarder.port,
      onProgress(event) {
        events.push(event)
        if (event.phase === "confirmed" && existsSync(out)) confirmedBytes = readFileSync(out)
      },
    })
    t.after(live.close)
    writeFileSync(file, "changed")
    const { code } = await interrupt(t, live.code, forwarder?.port ?? Number(live.code.split("/")[2]))
    await receive(code, out, { onProgress: (event) => events.push(event) })
    await live.closed
    assert.ok(live.claimed && live.confirmed)
    assert.deepEqual(confirmedBytes, bytes)
    assert.deepEqual(readFileSync(out), bytes)
    if (process.platform !== "win32") assert.equal(statSync(out).mode & 0o777, 0o600)
    const resumed = events.filter((event) => event.phase === "resuming")
    assert.equal(resumed.length, 2)
    assert.ok(resumed[0].bytes > 0 && resumed[0].bytes < bytes.length)
    assert.equal(resumed[1].bytes, resumed[0].bytes)
    assert.deepEqual(events.filter((e) => ["verifying", "published", "confirmed"].includes(e.phase))
      .map((e) => e.phase), ["verifying", "published", "confirmed"])
    assert.ok(events.every((e) => e.total === bytes.length && e.bytes <= e.total))
    assert.ok(!JSON.stringify(events).includes(live.code.split("/").at(-1)))
  })

  test(route + " refuses confirmation when a concurrent writer wins publication", { timeout }, async (t) => {
    const { dir, file, out } = await fixture(t)
    const forwarder = relayed ? await relay() : undefined
    if (forwarder) t.after(forwarder.close)
    const live = await send(file, { reliable: true, relay: forwarder && host + ":" + forwarder.port })
    t.after(live.close)
    await assert.rejects(receive(live.code, out, {
      onProgress({ phase }) {
        if (phase === "verifying") writeFileSync(out, "preserve")
      },
    }), { code: "EEXIST" })
    await live.closed
    assert.ok(live.claimed && !live.confirmed)
    assert.equal(readFileSync(out, "utf8"), "preserve")
    assert.ok(!readdirSync(dir).some((name) => name.startsWith(".handoff-")))
  })
}

test("losing the receipt retries from the full size without publishing twice", { timeout }, async (t) => {
  const { file, out, bytes } = await fixture(t)
  const live = await send(file, { reliable: true })
  t.after(live.close)
  const proxy = await interrupt(t, live.code, Number(live.code.split("/")[2]), Infinity)
  const phases = []
  await receive(proxy.code, out, {
    onProgress(event) {
      phases.push(event)
      if (event.phase === "published") proxy.drop()
    },
  })
  await live.closed
  assert.ok(live.confirmed)
  assert.equal(phases.filter((e) => e.phase === "published").length, 1)
  assert.equal(phases.find((e) => e.phase === "resuming")?.bytes, bytes.length)
  assert.deepEqual(readFileSync(out), bytes)
})

function uint(n) {
  const value = Buffer.alloc(4)
  value.writeUInt32BE(n)
  return value
}

async function request(code, id, offset, prefix, receipt) {
  const [, , port, , token] = code.split("/")
  const socket = connect({ host, port: Number(port), rejectUnauthorized: false })
  socket.on("error", () => socket.destroy())
  await once(socket, "secureConnect")
  const body = Buffer.concat([id, uint(offset), hash(prefix)])
  const mac = createHmac("sha256", Buffer.from(token, "base64url")).update("handoff2 request\0").update(body).digest()
  socket.write(Buffer.concat([mac, body]))
  const [reply] = await once(socket, "data")
  if (receipt) {
    socket.write(receipt)
    await once(socket, "close")
  } else socket.destroy()
  return reply[0]
}

test("resume requires the original recipient, a bounded offset and the correct prefix", { timeout }, async (t) => {
  const { file, out, bytes } = await fixture(t)
  const live = await send(file, { reliable: true })
  t.after(live.close)
  const bad = (i) => live.code.split("/").with(i, Buffer.alloc(32).toString("base64url")).join("/")
  await assert.rejects(receive(bad(3), out), /certificate/)
  await assert.rejects(receive(bad(4), out), /rejected/)
  const id = randomBytes(32)
  assert.equal(await request(live.code, id, 1, bytes.subarray(0, 1)), 0)
  assert.equal(live.claimed, false)
  assert.equal(await request(live.code, id, 0, ""), 1)
  await assert.rejects(receive(live.code, out), /rejected/)
  assert.equal(await request(live.code, id, 0xffffffff, ""), 0)
  assert.equal(await request(live.code, id, 10, "bad prefix"), 0)
  assert.equal(await request(live.code, id, 10, bytes.subarray(0, 10)), 1)
  for (let i = 0; i < 3; i++) assert.equal(await request(live.code, id, 0, ""), 1)
  await live.closed
  assert.ok(live.claimed && !live.confirmed)
  assert.ok(!existsSync(out))
})

test("an archive digest alone cannot confirm publication", { timeout }, async (t) => {
  const { file, bytes } = await fixture(t)
  const live = await send(file, { reliable: true })
  t.after(live.close)
  const forged = Buffer.concat([Buffer.from([1]), hash(bytes)])
  assert.equal(await request(live.code, randomBytes(32), 0, "", forged), 1)
  await live.closed
  assert.ok(live.claimed && !live.confirmed)
})

test("a claimed reliable session still expires without a receipt", { timeout }, async (t) => {
  const { file } = await fixture(t)
  const live = await send(file, { reliable: true, seconds: 1 })
  t.after(live.close)
  assert.equal(await request(live.code, randomBytes(32), 0, ""), 1)
  await live.closed
  assert.ok(live.claimed && !live.confirmed)
})

test("a pinned sender cannot publish oversized, changed, corrupt or grant-bearing frames", { timeout }, async (t) => {
  const { dir, file, out, bytes } = await fixture(t)
  const pem = execFileSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-subj", "/CN=test", "-days", "1", "-keyout", process.platform === "darwin" ? "/dev/stdout" : "-",
  ], { stdio: ["ignore", "pipe", "ignore"] })
  const pin = hash(new X509Certificate(pem).raw).toString("base64url")
  const token = randomBytes(32).toString("base64url")
  const grant = Buffer.from(JSON.stringify({ ...JSON.parse(bytes), grant: { tokens: { test: "synthetic" } } }))
  writeFileSync(file, grant)
  await assert.rejects(send(file, { reliable: true }), /extra fields/)
  function frame(payload, size = payload.length, digest = hash(payload), offset = 0) {
    return Buffer.concat([Buffer.from([1]), uint(size), uint(offset), digest, payload])
  }
  const frames = [
    frame(bytes, 24 * 1024 * 1024 + 123),
    frame(bytes, bytes.length, hash(bytes), 1),
    frame(bytes, bytes.length, hash("wrong")),
    frame(grant),
    Buffer.concat([frame(bytes), Buffer.from("extra")]),
    frame(bytes.subarray(0, 10), bytes.length, hash("other snapshot")),
    frame(bytes.subarray(10), bytes.length, hash(bytes), 10),
  ]
  const server = createServer({ cert: pem, key: pem }, (socket) => {
    socket.on("error", () => socket.destroy())
    socket.once("data", () => socket.end(frames.shift()))
  })
  server.listen(0, host)
  await once(server, "listening")
  t.after(() => server.close())
  const code = ["handoff2", host, server.address().port, pin, token].join("/")
  const files = readdirSync(dir)
  for (const expected of [/size/, /offset/, /digest/, /extra fields/, /Unexpected data/, /changed/]) {
    await assert.rejects(receive(code, out), expected)
    assert.deepEqual(readdirSync(dir), files)
  }
  assert.equal(frames.length, 0)
})

test("CLI reserves stdout for the pairing code and reports progress and confirmation privately", { timeout }, async (t) => {
  const { file, out, bytes } = await fixture(t)
  function start(...args) {
    const child = spawn(process.execPath, ["dist/cli.js", ...args])
    t.after(() => {
      if (child.exitCode === null) child.kill()
    })
    let stderr = ""
    child.stderr.on("data", (chunk) => { stderr += chunk })
    return {
      child, closed: once(child, "close"), errors: () => stderr,
    }
  }
  const sender = start("send", file, "--host", host, "--reliable", "--seconds", "10")
  const lines = createInterface({ input: sender.child.stdout })[Symbol.asyncIterator]()
  const { value: code } = await lines.next()
  assert.ok(code?.startsWith("handoff2/"))
  const receiver = start("receive", "--output", out)
  receiver.child.stdout.resume()
  receiver.child.stdin.end(code + "\n")
  assert.equal((await receiver.closed)[0], 0)
  assert.equal((await sender.closed)[0], 0)
  assert.ok((await lines.next()).done)
  for (const secret of code.split("/").slice(3)) {
    assert.ok(!sender.errors().includes(secret))
    assert.ok(!receiver.errors().includes(secret))
  }
  assert.match(sender.errors(), /Sending.*bytes/)
  assert.match(sender.errors(), /Receiver confirmed/)
  assert.match(receiver.errors(), /Receiving.*bytes/)
  assert.match(receiver.errors(), /Verifying/)
  assert.deepEqual(readFileSync(out), bytes)
})

test("failing progress callbacks cannot interrupt publication or confirmation", { timeout }, async (t) => {
  const { file, out, bytes } = await fixture(t)
  const live = await send(file, {
    reliable: true,
    onProgress() { throw new Error("display offline") },
  })
  t.after(live.close)
  await receive(live.code, out, {
    async onProgress() { throw new Error("async display offline") },
  })
  await live.closed
  assert.ok(live.confirmed)
  assert.deepEqual(readFileSync(out), bytes)
})

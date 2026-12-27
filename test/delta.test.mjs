import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { deflateRawSync, inflateRawSync } from "node:zlib"
import { receive, relay, send } from "../dist/index.js"
import { capture, delta, expand, isDelta, restore, returnTask, validateDelta } from "../dist/index.js"

function git(cwd, ...args) {
  return execFileSync("git", [
    "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
    "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args,
  ], { cwd, encoding: "utf8" }).trim()
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "handoff-delta-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const workspace = join(dir, "repo")
  git(dir, "init", "-q", "--template=", workspace)
  writeFileSync(join(workspace, "tracked"), "base")
  git(workspace, "add", "tracked")
  git(workspace, "commit", "-qm", "base")
  return {
    dir, workspace,
    context: { goal: "Keep going", messages: [], next: "private prior summary", services: [] },
    previous: join(dir, "previous.handoff"),
    file: join(dir, "new.handoff"),
    patch: join(dir, "changes.delta"),
    output: join(dir, "expanded.handoff"),
  }
}

function digest(body) {
  return createHash("sha256").update(body).digest()
}

function envelope(header, compressed) {
  const body = Buffer.concat([header, compressed])
  return Buffer.concat([body, digest(body)])
}

function archive(data) {
  const sha256 = digest(JSON.stringify(data)).toString("hex")
  return JSON.stringify({ sha256, data })
}

test("SDK reuses shifted binary data across changes to HEAD, index, work, context and tasks", async (t) => {
  const { dir, workspace, context, previous, file, patch, output } = fixture(t)
  const base = git(workspace, "rev-parse", "HEAD")
  const tracked = join(workspace, "tracked")
  const binary = join(workspace, "binary")
  const bytes = randomBytes(512 * 1024)
  writeFileSync(binary, bytes)
  git(workspace, "add", "binary")
  await capture({ workspace, file: previous, context, base })
  const before = readFileSync(previous)

  writeFileSync(tracked, "committed")
  git(workspace, "commit", "-qam", "commit binary")
  writeFileSync(tracked, "staged")
  git(workspace, "add", "tracked")
  writeFileSync(tracked, "working")
  bytes[127] ^= 0xff
  writeFileSync(binary, bytes)
  writeFileSync(join(workspace, "extra"), "selected")
  writeFileSync(join(workspace, "private.grant"), "unrelated")
  const manifest = await capture({
    workspace, file, base, include: ["extra"],
    context: { ...context, messages: [{ role: "user", text: "Continue 文\nnow" }], next: "new" },
    background: [{ name: "test", command: ["pnpm", "test"] }],
  })
  await delta(file, { previous, output: patch })
  const encoded = readFileSync(patch)
  assert.equal(isDelta(before), false)
  assert.equal(isDelta(encoded), true)
  validateDelta(encoded)
  assert.ok(encoded.length < statSync(file).size / 10, `delta was ${encoded.length} bytes`)
  await expand(patch, { previous, output })
  assert.deepEqual(readFileSync(previous), before)
  assert.deepEqual(readFileSync(output), readFileSync(file))
  if (process.platform !== "win32") {
    for (const path of [output, patch]) assert.equal(statSync(path).mode & 0o777, 0o600)
  }
  const dest = join(dir, "restore")
  assert.deepEqual(await restore(output, workspace, dest), manifest)
  assert.equal(git(dest, "show", "HEAD:tracked"), "committed")
  assert.equal(git(dest, "show", ":tracked"), "staged")
  assert.equal(readFileSync(join(dest, "tracked"), "utf8"), "working")
  assert.deepEqual(readFileSync(join(dest, "binary")), bytes)
  assert.equal(readFileSync(join(dest, "extra"), "utf8"), "selected")
  assert.ok(!existsSync(join(dest, "private.grant")))
})

test("CLI round trips a return without carrying prior-only content or logging context", async (t) => {
  const { dir, workspace, context, previous, file, patch, output } = fixture(t)
  await capture({ workspace, file: previous, context })
  const restored = join(dir, "checkout")
  await restore(previous, workspace, restored)
  writeFileSync(join(restored, "tracked"), "result")
  await returnTask({ original: previous, workspace: restored, file, next: "private result" })
  const cli = (...args) => execFileSync(process.execPath, ["dist/cli.js", ...args], { encoding: "utf8", stdio: "pipe" })
  assert.throws(() => cli("delta", file, "--output", patch), /Missing --previous/)
  assert.throws(() => cli("expand", patch, "--previous", previous), /Missing --output/)
  assert.throws(() => cli("delta", file, "--grant", "secret"), /Unexpected --grant/)
  assert.doesNotMatch(cli("delta", file, "--previous", previous, "--output", patch), /private/)
  const instructions = inflateRawSync(readFileSync(patch).subarray(88, -32))
  assert.ok(!instructions.includes(context.next))
  assert.doesNotMatch(cli("expand", patch, "--previous", previous, "--output", output), /private/)
  assert.deepEqual(readFileSync(output), readFileSync(file))
})

test("identical and context-only archives work, including v1, and require the exact basis", async (t) => {
  const { dir, workspace, context, previous, file, patch, output } = fixture(t)
  await capture({ workspace, file: previous, context })
  const { data } = JSON.parse(readFileSync(previous))
  data.manifest.version = 1
  delete data.review
  writeFileSync(previous, archive(data))
  await delta(previous, { previous, output: patch })
  await expand(patch, { previous, output })
  assert.deepEqual(readFileSync(output), readFileSync(previous))
  data.manifest.context.goal = "Keep doing"
  writeFileSync(file, archive(data))
  await delta(file, { previous, output: patch + "2" })
  await assert.rejects(expand(patch + "2", { previous: file, output: output + "2" }), /exact previous/)
  assert.ok(!existsSync(output + "2"))
  await expand(patch + "2", { previous, output: output + "2" })
  assert.deepEqual(readFileSync(output + "2"), readFileSync(file))
  await assert.rejects(expand(patch, { previous, output: file }), /already exists/)
  await assert.rejects(delta(file, { previous, output: file }), /already exists/)
  assert.equal(readFileSync(file, "utf8"), archive(data))
  if (process.platform !== "win32") {
    const link = join(dir, "link")
    symlinkSync(file, link)
    await assert.rejects(delta(link, { previous, output: patch + "3" }))
    await assert.rejects(expand(patch, { previous, output: link }))
  }
  assert.ok(!readdirSync(dir).some((name) => name.startsWith(".handoff-")))
})

test("standalone validation bounds the envelope, compressed stream, instructions and output", async (t) => {
  const { workspace, context, previous, patch } = fixture(t)
  await capture({ workspace, file: previous, context })
  await delta(previous, { previous, output: patch })
  const raw = readFileSync(patch)
  const header = raw.subarray(0, 88)
  const compressed = raw.subarray(88, -32)
  const size = header.readUInt32BE(12)
  const invalid = (bytes, pattern) => assert.throws(() => validateDelta(bytes), pattern)
  invalid(Buffer.from("garbage"), /Expected/)
  invalid(raw.subarray(0, -1), /checksum/)
  invalid(Buffer.concat([raw, Buffer.from("extra")]), /checksum/)
  invalid(Buffer.concat([header, Buffer.alloc(24 * 1024 * 1024)]), /24 MiB/)
  const future = Buffer.from(header)
  future[7]++
  invalid(envelope(future, compressed), /version/)
  for (const [offset, value] of [[8, 0], [12, 24 * 1024 * 1024], [16, size], [20, 16 * 1024 * 1024 + 1]]) {
    const bad = Buffer.from(header)
    bad.writeUInt32BE(value, offset)
    invalid(envelope(bad, compressed), /sizes/)
  }
  for (const extra of [Buffer.from("extra"), compressed])
    invalid(envelope(header, Buffer.concat([compressed, extra])), /compressed/)
  invalid(envelope(header, compressed.subarray(0, -1)), /compressed/)
  invalid(envelope(header, deflateRawSync(Buffer.alloc(1024 * 1024))), /oversized/)
  for (const values of [[0], [-32], [-31, 0], [-size, 1], [size + 1], [size], [-32, 0]]) {
    const instructions = Buffer.alloc(values.length * 4)
    values.forEach((value, i) => instructions.writeInt32BE(value, i * 4))
    invalid(envelope(header, deflateRawSync(instructions)), /delta|outside previous/)
  }
})

test("rechecks the output hash and archive independently before publication", async (t) => {
  const { workspace, context, previous, patch, output } = fixture(t)
  await capture({ workspace, file: previous, context })
  await delta(previous, { previous, output: patch })
  const raw = readFileSync(patch)
  const header = raw.subarray(0, 88)
  header[56] ^= 1
  writeFileSync(patch, envelope(header, raw.subarray(88, -32)))
  await assert.rejects(expand(patch, { previous, output }), /output checksum/)
  assert.ok(!existsSync(output))

  const corrupt = readFileSync(previous)
  const at = corrupt.indexOf(context.goal)
  corrupt[at] ^= 1
  digest(corrupt).copy(header, 56)
  const size = header.readUInt32BE(12)
  const ops = Buffer.alloc(21)
  ops.writeInt32BE(-at, 0)
  ops.writeInt32BE(1, 8)
  ops[12] = corrupt[at]
  ops.writeInt32BE(-(size - at - 1), 13)
  ops.writeUInt32BE(at + 1, 17)
  writeFileSync(patch, envelope(header, deflateRawSync(ops)))
  validateDelta(readFileSync(patch))
  await assert.rejects(expand(patch, { previous, output }), /Handoff checksum/)
  assert.ok(!existsSync(output))
})

test("rejects noncanonical, corrupted, credential-bearing and invalid pack inputs", async (t) => {
  const { workspace, context, previous, file, patch } = fixture(t)
  await capture({ workspace, file: previous, context })
  const original = readFileSync(previous, "utf8")
  const { data } = JSON.parse(original)
  const brokenPack = Buffer.from(data.pack, "base64")
  brokenPack[10] ^= 1
  for (const [bytes, reason] of [
    [original + "\n", /canonical/],
    [original.replace('{"sha256"', '{"extra":"private","sha256"'), /canonical/],
    [original.replace(context.goal, "different"), /checksum/],
    [archive({ ...data, pack: brokenPack.toString("base64") }), /Git pack/],
    [archive({ ...data, pack: data.pack + " " }), /canonical/],
    [archive({ ...data, review: { ...data.review, commits: "password=private-value" } }), /credential/],
    [archive({ ...data, manifest: { ...data.manifest, context: { ...context, next: "token=private-value" } } }), /credential/],
  ]) {
    writeFileSync(file, bytes)
    await assert.rejects(delta(file, { previous, output: patch }), reason)
    await assert.rejects(delta(previous, { previous: file, output: patch }), reason)
    assert.ok(!existsSync(patch))
  }
})

test("relayed deltas travel without the previous file and reject damaged envelopes", async (t) => {
  const { workspace, context, previous, file, patch, output } = fixture(t)
  await capture({ workspace, file: previous, context })
  await capture({ workspace, file, context: { ...context, next: "Verify this update" } })
  await delta(file, { previous, output: patch })
  const server = await relay()
  t.after(server.close)
  const live = await send(patch, { relay: "127.0.0.1:" + server.port })
  t.after(live.close)
  const delivered = patch + ".received"
  await receive(live.code, delivered)
  await live.closed
  await expand(delivered, { previous, output })
  assert.deepEqual(readFileSync(output), readFileSync(file))
  const damaged = readFileSync(patch)
  damaged[damaged.length - 1] ^= 1
  writeFileSync(patch, damaged)
  await assert.rejects(send(patch, { reliable: true }), /checksum/)
  writeFileSync(patch, "HNDSEAL!")
  await assert.rejects(send(patch, {}), /sealed handoff/)
})

test("a staged delta cannot export an earlier conversation inside a later snapshot", async (t) => {
  const { workspace, context, previous, file, output } = fixture(t)
  await capture({ workspace, file: previous, context })
  await capture({ workspace, file, context: { ...context, next: "private handoff details" } })
  await delta(file, { previous, output: join(workspace, "renamed.bin") })
  git(workspace, "add", "renamed.bin")
  await assert.rejects(capture({ workspace, file: output, context }), /Handoff delta in Git/)
  assert.ok(!existsSync(output))
})

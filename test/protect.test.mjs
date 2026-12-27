import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createCipheriv, createHash, randomBytes, scryptSync, verify } from "node:crypto"
import {
  chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync,
  symlinkSync, truncateSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { inspect, keygen, seal, unseal, verifySignature } from "../dist/index.js"
import { isSealed, MAX_SEALED_BYTES, validateSealed } from "../dist/protect.js"
import { privateAcl, windows } from "../dist/platform.js"

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url))
const passphrase = "  test only 文 no trimming  "
const goal = "private goal to keep out of logs"
const max = 24 * 1024 * 1024
const hash = (name, bytes) => createHash(name).update(bytes).digest()

function archive(version = 2, change = () => {}) {
  const oid = "a".repeat(40)
  const repo = { base: oid, head: oid, index: oid, work: oid }
  const context = { goal, messages: [], next: "", services: [] }
  const manifest = { version, repo, context }
  if (version === 3)
    manifest.background = [{ name: "test", cwd: ".", kind: "command", args: ["node", "--version"] }]
  const header = Buffer.from("5041434b0000000200000000", "hex")
  const pack = Buffer.concat([header, hash("sha1", header)]).toString("base64")
  const data = { manifest, pack }
  if (version > 1) data.review = { commits: "", committed: "", staged: "", working: "" }
  change(data)
  return JSON.stringify({ sha256: hash("sha256", JSON.stringify(data)).toString("hex"), data })
}

function fixture(t, version) {
  const dir = mkdtempSync(join(tmpdir(), "handoff-protect-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  privateAcl(dir, "protect")
  const file = join(dir, "source.handoff")
  const key = join(dir, "sender.key")
  const sealed = join(dir, "encrypted")
  const out = join(dir, "out.handoff")
  writeFileSync(file, archive(version))
  return { dir, file, key, pub: key + ".pub", sealed, out }
}

function checkPrivate(file) {
  if (windows) privateAcl(file, "verify")
  else assert.equal(statSync(file).mode & 0o777, 0o600)
}

function run(...args) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" })
  for (const secret of [passphrase, goal, "PRIVATE KEY-----"]) {
    assert.ok(!stdout.includes(secret))
    assert.ok(!stderr.includes(secret))
  }
  return { status, stdout, stderr }
}

test("CLI signs, independently verifies, then opens with a private passphrase file", async (t) => {
  const { dir, file, key, pub, sealed, out } = fixture(t, 3)
  const password = join(dir, "pass")
  writeFileSync(password, passphrase + "\r\n", { mode: 0o600 })
  const passwordArg = ["--passphrase-file", password]
  assert.equal(run("keygen", "--output", key).status, 0)
  checkPrivate(key)
  checkPrivate(pub)
  assert.equal(run("seal", file, "--output", sealed, "--sign", key, ...passwordArg).status, 0)
  checkPrivate(sealed)
  const bytes = readFileSync(sealed)
  validateSealed(bytes)
  assert.equal(bytes.length, statSync(file).size + 122)
  assert.ok(verify(null, bytes.subarray(0, -64), readFileSync(pub), bytes.subarray(-64)))
  assert.equal(run("verify", sealed, "--verify", pub).status, 0)
  assert.equal(run("unseal", sealed, "--output", out, ...passwordArg).status, 1)
  assert.ok(!existsSync(out))
  assert.equal(run("unseal", sealed, "--output", out, "--verify", pub, ...passwordArg).status, 0)
  checkPrivate(out)
  assert.deepEqual(readFileSync(out), readFileSync(file))
  assert.equal((await inspect(out)).version, 3)
})

test("unsigned archives preserve exact legacy bytes, conceal content and have fresh salts and IVs", async (t) => {
  const { file, sealed, out } = fixture(t, 1)
  await seal(file, sealed, { passphrase })
  await seal(file, sealed + "2", { passphrase })
  const a = readFileSync(sealed)
  const b = readFileSync(sealed + "2")
  assert.equal(a.length, statSync(file).size + 58)
  assert.ok(isSealed(a))
  assert.ok(!isSealed(readFileSync(file)))
  assert.ok(!a.includes(goal) && !a.includes(passphrase) && !a.includes("manifest"))
  assert.notDeepEqual(a.subarray(14, 30), b.subarray(14, 30))
  assert.notDeepEqual(a.subarray(30, 42), b.subarray(30, 42))
  await assert.rejects(unseal(sealed, out, { passphrase, verify: "missing" }), /signed/)
  await assert.rejects(verifySignature(sealed, "missing"), /signed/)
  await assert.rejects(unseal(sealed, out, { passphrase: passphrase.trim() }), /authentication/)
  assert.ok(!existsSync(out))
  await unseal(sealed, out, { passphrase: Buffer.from(passphrase) })
  assert.deepEqual(readFileSync(out), readFileSync(file))
})

test("trusted keys are explicit and cover header, ciphertext and tag, including the signed bit", async (t) => {
  const { dir, file, sealed, key, pub, out } = fixture(t)
  await keygen(key)
  await keygen(key + "2")
  await seal(file, sealed, { passphrase, sign: key })
  await verifySignature(sealed, pub)
  await assert.rejects(verifySignature(sealed, key), /public key/)
  await assert.rejects(unseal(sealed, out, { passphrase, verify: key + "2.pub" }), /signature/)
  await assert.rejects(unseal(sealed, out, { passphrase }), /trusted/)
  const bytes = readFileSync(sealed)
  for (const index of [14, 30, 42, bytes.length - 65, bytes.length - 1]) {
    const changed = Buffer.from(bytes)
    changed[index] ^= 1
    writeFileSync(sealed, changed)
    await assert.rejects(unseal(sealed, out, { passphrase, verify: pub }), /signature/)
  }
  const stripped = bytes.subarray(0, -64)
  stripped[9] = 0
  writeFileSync(sealed, stripped)
  await assert.rejects(unseal(sealed, out, { passphrase }), /authentication/)
  assert.ok(!existsSync(out))
  assert.ok(!readdirSync(dir).some((name) => name.startsWith(".handoff-")))
})

test("strict framing rejects unknown versions, flags, wrong sizes and trailing data before decryption", () => {
  assert.equal(MAX_SEALED_BYTES, max + 122)
  const bytes = Buffer.alloc(MAX_SEALED_BYTES)
  bytes.write("HNDSEAL!")
  bytes[8] = 1
  bytes[9] = 1
  bytes.writeUInt32BE(max, 10)
  validateSealed(bytes)
  bytes[9] = 0
  const unsigned = bytes.subarray(0, -64)
  validateSealed(unsigned)
  assert.throws(() => validateSealed(bytes))
  bytes.writeUInt32BE(max + 1, 10)
  assert.throws(() => validateSealed(bytes.subarray(0, -63)))
  bytes.writeUInt32BE(0, 10)
  assert.throws(() => validateSealed(bytes.subarray(0, 58)))
  bytes.writeUInt32BE(1, 10)
  const tiny = bytes.subarray(0, 59)
  validateSealed(tiny)
  for (const n of [0, 8, 41, 58, 60]) assert.throws(() => validateSealed(bytes.subarray(0, n)))
  for (const index of [0, 8, 9]) {
    const bad = Buffer.from(tiny)
    bad[index] = 2
    assert.throws(() => validateSealed(bad))
  }
})

test("rejects grants, bad checksums, unknown fields, invalid packs and oversized input", async (t) => {
  const { file, sealed } = fixture(t)
  for (const invalid of [
    '{"tokens":{"service":"private"}}',
    archive().replace(goal, "tampered"),
    archive().replace('{"sha256"', '{"tokens":{},"sha256"'),
    archive(2, (data) => { data.pack = "AAAA" }),
    archive(3, (data) => { data.manifest.background[0].cwd = ".git" }),
  ]) {
    writeFileSync(file, invalid)
    await assert.rejects(seal(file, sealed, { passphrase }), /canonical/)
  }
  truncateSync(file, max + 1)
  await assert.rejects(seal(file, sealed, { passphrase }), /oversized/)
  writeFileSync(file + ".grant", archive())
  await assert.rejects(seal(file + ".grant", sealed, { passphrase }), /Grants/)
  assert.ok(!existsSync(sealed))
})

test("even authenticated non-archives fail privately before publication", async (t) => {
  const { dir, out, sealed } = fixture(t)
  const invalid = Buffer.from(JSON.stringify({ tokens: { service: goal } }))
  const header = randomBytes(42)
  header.write("HNDSEAL!")
  header[8] = 1
  header[9] = 0
  header.writeUInt32BE(invalid.length, 10)
  const key = scryptSync(passphrase, header.subarray(14, 30), 32, {
    N: 131072, r: 8, p: 1, maxmem: 160 * 1024 * 1024,
  })
  const cipher = createCipheriv("aes-256-gcm", key, header.subarray(30))
  cipher.setAAD(header)
  const bytes = Buffer.concat([header, cipher.update(invalid), cipher.final(), cipher.getAuthTag()])
  writeFileSync(sealed, bytes)
  const before = readdirSync(dir)
  await assert.rejects(unseal(sealed, out, { passphrase }), /canonical/)
  bytes[42] ^= 1
  writeFileSync(sealed, bytes)
  await assert.rejects(unseal(sealed, out, { passphrase }), /authentication/)
  assert.deepEqual(readdirSync(dir), before)
})

test("no clobber for files, keys, symlinks or concurrent writers", async (t) => {
  const { file, key, pub, out, sealed } = fixture(t)
  writeFileSync(pub, "reserved")
  await assert.rejects(keygen(key), /exists/)
  assert.equal(readFileSync(pub, "utf8"), "reserved")
  assert.ok(!existsSync(key))
  const results = await Promise.allSettled([keygen(out), keygen(out)])
  assert.equal(results.filter((x) => x.status === "fulfilled").length, 1)
  const original = readFileSync(out)
  await seal(file, sealed, { passphrase, sign: out })
  await verifySignature(sealed, out + ".pub")
  await assert.rejects(unseal(sealed, out, { passphrase, verify: out + ".pub" }), /exists/)
  assert.deepEqual(readFileSync(out), original)
  if (!windows) {
    symlinkSync(file, key)
    await assert.rejects(seal(key, key + "2", { passphrase }), /regular/)
    await assert.rejects(seal(file, key, { passphrase }), /exists/)
    assert.equal(readFileSync(file, "utf8"), archive())
  }
})

test("CLI rejects exposed, malformed and inline secrets without echoing them", async (t) => {
  const { file, key, sealed, dir } = fixture(t)
  const args = ["seal", file, "--output", sealed]
  const password = join(dir, "pass")
  assert.match(run(...args).stderr, /terminal/)
  assert.equal(run(...args, "--passphrase=" + passphrase).status, 1)
  for (const bad of ["\n", "two\nlines", "a".repeat(1025), Buffer.of(255)]) {
    writeFileSync(password, bad, { mode: 0o600 })
    assert.equal(run(...args, "--passphrase-file", password).status, 1)
  }
  writeFileSync(password, passphrase)
  await assert.rejects(seal(file, sealed, { passphrase: "" }), /passphrase/)
  if (!windows) {
    chmodSync(password, 0o644)
    assert.match(run(...args, "--passphrase-file", password).stderr, /private/)
    chmodSync(password, 0o600)
    symlinkSync(password, password + ".link")
    assert.match(run(...args, "--passphrase-file", password + ".link").stderr, /regular/)
    await keygen(key)
    chmodSync(key, 0o644)
    await assert.rejects(seal(file, sealed, { passphrase, sign: key }), /private/)
  }
  assert.ok(!existsSync(sealed))
})

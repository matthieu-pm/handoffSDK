import { isUtf8 } from "node:buffer"
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  scrypt,
  sign,
  verify,
} from "node:crypto"
import { runEngine } from "./pool.js"
import { publish, readInput } from "./protect-files.js"
import { scanReview } from "./secrets.js"
import { decodeTasks } from "./tasks.js"

const magic = Buffer.from("HNDSEAL!")
const version = 1
const headerSize = 42
const tagSize = 16
const signatureSize = 64
const maxPlaintext = 24 * 1024 * 1024
export const MAX_SEALED_BYTES = maxPlaintext + headerSize + tagSize + signatureSize
export const MAX_PASSPHRASE_BYTES = 1024

export type SealOptions = { passphrase: string | Buffer; sign?: string }
export type UnsealOptions = { passphrase: string | Buffer; verify?: string }

/** Recognizes the envelope prefix, including unsupported or damaged versions. */
export function isSealed(bytes: Buffer): boolean {
  return bytes.subarray(0, magic.length).equals(magic)
}

function parseEnvelope(bytes: Buffer) {
  if (!isSealed(bytes) || bytes.length < headerSize || bytes.length > MAX_SEALED_BYTES)
    throw new Error("Expected a sealed handoff.")
  const signed = bytes[9] === 1
  const size = bytes.readUInt32BE(10)
  const end = headerSize + size + tagSize
  if (
    bytes[8] !== version ||
    bytes[9] > 1 ||
    !size ||
    size > maxPlaintext ||
    bytes.length !== end + (signed ? signatureSize : 0)
  )
    throw new Error("Invalid or unsupported sealed handoff.")
  return {
    signed,
    header: bytes.subarray(0, headerSize),
    ciphertext: bytes.subarray(headerSize, end - tagSize),
    tag: bytes.subarray(end - tagSize, end),
    message: bytes.subarray(0, end),
    signature: bytes.subarray(end),
  }
}

/** Checks framing only. Authentication requires unseal or verifySignature. */
export function validateSealed(bytes: Buffer): void {
  parseEnvelope(bytes)
}

async function validatePlaintext(bytes: Buffer) {
  try {
    if (!isUtf8(bytes)) throw new Error()
    const text = bytes.toString()
    const [manifest, review] = (await runEngine(["verify-input"], text)).split("\n")
    const { sha256, data } = JSON.parse(text)
    const suffix = data.manifest.version >= 2 ? `,"review":${review}` : ""
    const expected = `{"sha256":"${sha256}","data":{"manifest":${manifest},"pack":"${data.pack}"${suffix}}}`
    if (text !== expected) throw new Error()
    const pack = Buffer.from(data.pack, "base64")
    if (
      pack.length < 32 ||
      pack.length > 16 * 1024 * 1024 ||
      pack.toString("latin1", 0, 4) !== "PACK" ||
      ![2, 3].includes(pack.readUInt32BE(4)) ||
      pack.toString("base64") !== data.pack ||
      !createHash("sha1").update(pack.subarray(0, -20)).digest().equals(pack.subarray(-20))
    )
      throw new Error()
    if (data.manifest.version >= 2) scanReview(data.review)
    if (data.manifest.version === 3) decodeTasks(data.manifest.background)
  } catch {
    // Parser diagnostics may contain fragments of private input.
    throw new Error("Expected a valid, canonical handoff archive.")
  }
}

function derive(passphrase: string | Buffer, header: Buffer) {
  if (
    !(typeof passphrase === "string" || Buffer.isBuffer(passphrase)) ||
    !passphrase.length ||
    Buffer.byteLength(passphrase) > MAX_PASSPHRASE_BYTES
  )
    throw new Error("Use a passphrase of 1–1024 bytes.")
  const params = { N: 131072, r: 8, p: 1, maxmem: 160 * 1024 * 1024 }
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(passphrase, header.subarray(14, 30), 32, params, (error, key) =>
      error ? reject(error) : resolve(key),
    )
  })
}

const pkcs8 = { format: "pem", type: "pkcs8" } as const
const spki = { format: "pem", type: "spki" } as const

export async function keygen(output: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const secret = Buffer.from(privateKey.export(pkcs8))
  try {
    await publish(output, secret, publicKey.export(spki).toString())
  } finally {
    secret.fill(0)
  }
}

async function readKey(path: string, secret: boolean) {
  const bytes = await readInput(path, 4096, secret)
  try {
    const key = secret ? createPrivateKey(bytes) : createPublicKey(bytes)
    const pem = secret ? key.export(pkcs8) : key.export(spki)
    if (key.asymmetricKeyType !== "ed25519" || bytes.toString().replaceAll("\r\n", "\n") !== pem)
      throw new Error()
    return key
  } catch {
    throw new Error(`Expected an Ed25519 ${secret ? "private" : "public"} key from handoff keygen.`)
  } finally {
    bytes.fill(0)
  }
}

async function authenticateSender(envelope: ReturnType<typeof parseEnvelope>, trusted: string) {
  if (!envelope.signed) throw new Error("Sender verification requires a signed handoff.")
  const key = await readKey(trusted, false)
  if (!verify(null, envelope.message, key, envelope.signature))
    throw new Error("Sender signature verification failed.")
}

export async function verifySignature(file: string, publicKey: string) {
  const envelope = parseEnvelope(await readInput(file, MAX_SEALED_BYTES))
  await authenticateSender(envelope, publicKey)
}

export async function seal(file: string, output: string, options: SealOptions) {
  const { passphrase, sign: path } = options
  const bytes = await readInput(file, maxPlaintext)
  try {
    await validatePlaintext(bytes)
    const signer = path === undefined ? undefined : await readKey(path, true)
    const header = randomBytes(headerSize)
    magic.copy(header)
    header[8] = version
    header[9] = signer ? 1 : 0
    header.writeUInt32BE(bytes.length, 10)
    const key = await derive(passphrase, header)
    try {
      const cipher = createCipheriv("aes-256-gcm", key, header.subarray(30), { authTagLength: tagSize })
      cipher.setAAD(header)
      const message = Buffer.concat([header, cipher.update(bytes), cipher.final(), cipher.getAuthTag()])
      await publish(output, signer ? Buffer.concat([message, sign(null, message, signer)]) : message)
    } finally {
      key.fill(0)
    }
  } finally {
    bytes.fill(0)
  }
}

export async function unseal(file: string, output: string, options: UnsealOptions) {
  const { passphrase, verify: trusted } = options
  const envelope = parseEnvelope(await readInput(file, MAX_SEALED_BYTES))
  if (trusted !== undefined) await authenticateSender(envelope, trusted)
  else if (envelope.signed) throw new Error("Signed handoff requires a trusted public key (--verify).")

  const { header, tag, ciphertext } = envelope
  const key = await derive(passphrase, header)
  let plaintext: Buffer | undefined
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, header.subarray(30), { authTagLength: tagSize })
    decipher.setAAD(header)
    decipher.setAuthTag(tag)
    plaintext = decipher.update(ciphertext)
    try {
      decipher.final()
    } catch {
      throw new Error("Handoff authentication failed. Check the passphrase and file.")
    }
    await validatePlaintext(plaintext)
    await publish(output, plaintext)
  } finally {
    key.fill(0)
    plaintext?.fill(0)
  }
}

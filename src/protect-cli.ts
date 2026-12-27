import { isUtf8 } from "node:buffer"
import { parseArgs } from "node:util"
import { keygen, MAX_PASSPHRASE_BYTES, seal, unseal, verifySignature } from "./protect.js"
import { readInput } from "./protect-files.js"

export const protectHelp = `  handoff keygen --output PRIVATE_KEY
  handoff seal FILE --output FILE [--sign PRIVATE_KEY] [--passphrase-file FILE]
  handoff unseal FILE --output FILE [--verify PUBLIC_KEY] [--passphrase-file FILE]
  handoff verify FILE --verify PUBLIC_KEY`

async function hiddenInput(confirm: boolean) {
  const { stdin, stderr } = process
  if (!stdin.isTTY || !stderr.isTTY)
    throw new Error("Use a terminal or supply a private --passphrase-file.")
  const raw = stdin.isRaw
  const buffer = Buffer.alloc(MAX_PASSPHRASE_BYTES)
  let length = 0
  let first: Buffer | undefined
  stdin.setRawMode(true)
  try {
    stderr.write("Passphrase: ")
    for await (const chunk of stdin.iterator({ destroyOnReturn: false })) {
      for (const byte of chunk) {
        if (byte === 13 || byte === 10) {
          const line = buffer.subarray(0, length)
          if (!length || length > buffer.length || !isUtf8(line))
            throw new Error("Enter a nonempty UTF-8 passphrase up to 1024 bytes.")
          if (confirm && !first) {
            first = Buffer.from(line)
            length = 0
            stderr.write("\nConfirm passphrase: ")
            continue
          }
          if (first && !first.equals(line)) throw new Error("Passphrases do not match.")
          return Buffer.from(line)
        }
        if (byte === 3 || byte === 4) throw new Error("Passphrase entry cancelled.")
        if (length > buffer.length) continue
        if (byte === 8 || byte === 127) {
          if (length) {
            length--
            while (length && (buffer[length] & 0xc0) === 0x80) length--
          }
        } else if (byte < 32) throw new Error("Passphrase entry cancelled.")
        else buffer[length++] = byte
      }
    }
    throw new Error("Passphrase entry cancelled.")
  } finally {
    buffer.fill(0)
    first?.fill(0)
    stdin.pause()
    stdin.setRawMode(raw)
    stderr.write("\n")
  }
}

async function passphrase(path: string | undefined, confirm: boolean) {
  if (path === undefined) return hiddenInput(confirm)
  const bytes = await readInput(path, MAX_PASSPHRASE_BYTES + 2, true)
  let end = bytes.length
  if (bytes[end - 1] === 10) {
    end--
    if (bytes[end - 1] === 13) end--
  }
  const line = bytes.subarray(0, end)
  if (!line.length || line.includes(10) || line.includes(13) || !isUtf8(line)) {
    bytes.fill(0)
    throw new Error("Expected one nonempty UTF-8 line in --passphrase-file.")
  }
  return line
}

const options = {
  keygen: ["output"],
  seal: ["output", "sign", "passphrase-file"],
  unseal: ["output", "verify", "passphrase-file"],
  verify: ["verify"],
}

export async function protectCommand(cmd: keyof typeof options, args: string[]) {
  const paths = new Map<string, string>()
  let input: string | undefined
  try {
    const { positionals, tokens } = parseArgs({
      args,
      allowPositionals: true,
      tokens: true,
      options: Object.fromEntries(options[cmd].map((name) => [name, { type: "string" }])),
    })
    for (const token of tokens) {
      if (token.kind !== "option") continue
      if (!token.value || paths.has(token.name)) throw new Error()
      paths.set(token.name, token.value)
    }
    if (cmd === "keygen" ? positionals.length : positionals.length !== 1 || !positionals[0])
      throw new Error()
    input = positionals[0]
    if (!paths.has(cmd === "verify" ? "verify" : "output")) throw new Error()
  } catch {
    throw new Error("Invalid protection arguments. Never pass a passphrase on the command line.\n" + protectHelp)
  }
  if (cmd === "verify") {
    await verifySignature(input, paths.get("verify")!)
    return console.log("Sender signature verified.")
  }
  const output = paths.get("output")!
  if (cmd === "keygen") {
    await keygen(output)
    return console.log("Created private key and companion .pub public key.")
  }
  const secret = await passphrase(paths.get("passphrase-file"), cmd === "seal")
  try {
    if (cmd === "seal") await seal(input, output, { passphrase: secret, sign: paths.get("sign") })
    else await unseal(input, output, { passphrase: secret, verify: paths.get("verify") })
  } finally {
    secret.fill(0)
  }
}

import { constants } from "node:fs"
import { link, lstat, mkdtemp, open, rm, unlink, writeFile } from "node:fs/promises"
import { dirname, join, parse } from "node:path"
import { privateAcl, windows } from "./platform.js"

function checkPath(path: string) {
  if (
    typeof path !== "string" ||
    !path ||
    path === "-" ||
    /\.grant[. ]*$/i.test(path) ||
    (windows && path.slice(parse(path).root.length).includes(":"))
  )
    throw new Error("Choose a local file path. Grants and standard streams are not supported.")
}

export async function readInput(path: string, limit: number, secret = false) {
  checkPath(path)
  const before = await lstat(path, { bigint: true })
  if (!before.isFile()) throw new Error("Expected a regular file, without symlinks.")
  const input = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await input.stat({ bigint: true })
    if (!stat.isFile() || before.ino !== stat.ino || before.dev !== stat.dev)
      throw new Error("Input changed during open.")
    if (!stat.size || stat.size > limit) {
      const mib = 1024 * 1024
      const max = limit < mib ? limit + " bytes" : Math.floor(limit / mib) + " MiB" +
        (limit % mib ? " plus " + (limit % mib) + " bytes" : "")
      throw new Error("Empty or oversized input file. Limit is " + max + ".")
    }
    if (secret) {
      if (windows) privateAcl(path, "verify")
      else if (stat.uid !== BigInt(process.geteuid!()) || stat.mode & 0o077n)
        throw new Error("Use a private file owned by you with mode 0600.")
    }
    const bytes = Buffer.alloc(Number(stat.size))
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await input.read(bytes, offset, bytes.length - offset)
      if (!bytesRead) throw new Error("Input changed during read.")
      offset += bytesRead
    }
    if ((await input.stat({ bigint: true })).ctimeNs !== stat.ctimeNs)
      throw new Error("Input changed during read.")
    return bytes
  } finally {
    await input.close()
  }
}

async function ensureNew(path: string) {
  checkPath(path)
  const exists = await lstat(path).catch((error) => {
    if (error.code !== "ENOENT") throw error
  })
  if (exists) throw Object.assign(new Error("Output already exists. Choose a new file."), { code: "EEXIST" })
}

export async function publish(output: string, bytes: Buffer, publicKey?: string) {
  await ensureNew(output)
  const pub = output + ".pub"
  if (publicKey) await ensureNew(pub)
  const dir = await mkdtemp(join(dirname(output), ".handoff-"))
  try {
    privateAcl(dir, "protect")
    async function stage(name: string, data: Buffer | string) {
      const file = join(dir, name)
      await writeFile(file, data, { mode: 0o600, flag: "wx" })
      privateAcl(file, "verify")
      return file
    }
    const draft = await stage("output", bytes)
    if (!publicKey) return await link(draft, output)

    const companion = await stage("public", publicKey)
    const source = await lstat(companion, { bigint: true })
    await link(companion, pub)
    try {
      await link(draft, output)
    } catch (error) {
      const current = await lstat(pub, { bigint: true })
      if (current.dev === source.dev && current.ino === source.ino) await unlink(pub)
      throw error
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

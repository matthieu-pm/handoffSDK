import { execFile } from "node:child_process"
import { lstat, mkdtemp, opendir, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { promisify } from "node:util"
import { executable, gitFlags, gitOptions, privateAcl } from "./platform.js"

const exec = promisify(execFile)

export type RestoreOptions = {
  destination: string
  seed?: string
  clone?: string
  approveClone?: (url: string) => boolean | Promise<boolean>
}

async function probe(cwd: string, base?: string) {
  const options = gitOptions()
  options.env.GIT_ALLOW_PROTOCOL = ""
  options.env.GIT_NO_LAZY_FETCH = "1"
  if (base) options.env.GIT_CEILING_DIRECTORIES = dirname(cwd)
  const args = base ? ["--verify", "--quiet", "--end-of-options", base + "^{commit}"] : ["--show-toplevel"]
  try {
    const { stdout } = await exec(executable("git"), [...gitFlags, "rev-parse", ...args], {
      ...options,
      cwd,
      timeout: 5000,
      maxBuffer: 65536,
    })
    return stdout.replace(/\r?\n$/, "")
  } catch {
    return undefined
  }
}

async function checkouts(parent: string) {
  const paths: string[] = []
  let entries = 0
  for await (const entry of await opendir(parent)) {
    // Skip oversized directories entirely so filesystem order never breaks a tie.
    if (++entries > 128) return []
    if (!entry.isDirectory()) continue
    const path = join(parent, entry.name)
    const marker = await lstat(join(path, ".git")).catch(() => undefined)
    if (marker?.isDirectory() || marker?.isFile()) paths.push(path)
    if (paths.length > 32) return []
  }
  return paths
}

async function discover(file: string, destination: string, base: string) {
  const cwd = process.cwd()
  const current = await probe(cwd)
  if (current && (await probe(current, base)) === base) return current

  const roots = [dirname(resolve(destination)), dirname(resolve(file)), dirname(current || cwd)]
  if (!current) roots.push(cwd)
  const parents = new Set(await Promise.all(roots.map((root) => realpath(root).catch(() => undefined))))
  let match: string | undefined
  for (const parent of parents) {
    if (!parent || dirname(parent) === parent) continue
    for (const candidate of await checkouts(parent).catch(() => [])) {
      if ((await probe(candidate, base)) !== base) continue
      if (match)
        throw new Error(`Multiple nearby checkouts contain base ${base}. Choose one with --seed REPO.`)
      match = candidate
    }
  }
  return match
}

function httpsUrl(value: string) {
  const invalid = new Error("Provide an HTTPS repository URL without credentials, query or fragment for --clone.")
  if (typeof value !== "string" || !/^https:\/\/[^/]/i.test(value) || /[\s\p{Cc}\\?#@]/u.test(value)) throw invalid
  const url = URL.parse(value)
  if (!url || url.protocol !== "https:" || !url.hostname || url.username || url.password) throw invalid
  return url.href
}

async function clone(cwd: string, url: string) {
  const options = gitOptions()
  options.env.GIT_ALLOW_PROTOCOL = "https"
  options.env.GIT_CEILING_DIRECTORIES = dirname(cwd)
  const args = [
    ...gitFlags, "-c", "http.followRedirects=false", "-c", "credential.helper=",
    "clone", "--quiet", "--bare", "--no-local", "--template=", "--", url, "seed",
  ]
  try {
    await exec(executable("git"), args, { ...options, cwd })
  } catch {
    throw new Error("HTTPS clone failed. Check --clone or provide a local checkout with --seed REPO.")
  }
  return join(cwd, "seed")
}

export async function withSeed<T>(
  file: string,
  base: string,
  options: RestoreOptions,
  restore: (seed: string) => Promise<T>,
): Promise<T> {
  const local = await discover(file, options.destination, base)
  if (local) return restore(local)
  if (options.clone === undefined)
    throw new Error(`Could not find base ${base} in nearby checkouts. Use --seed REPO or --clone HTTPS_URL.`)

  const url = httpsUrl(options.clone)
  if ((await options.approveClone?.(url)) !== true)
    throw new Error("Clone not approved. Provide a local checkout with --seed REPO or approve the HTTPS clone.")
  const dir = await mkdtemp(join(tmpdir(), "handoff-seed-"))
  try {
    privateAcl(dir, "protect")
    const seed = await clone(dir, url)
    if ((await probe(seed, base)) !== base)
      throw new Error(`Cloned repository is missing base commit ${base}. Use --seed with a matching clone.`)
    return await restore(seed)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { lstat, readFile, realpath, stat } from "node:fs/promises"
import { delimiter, isAbsolute, join, parse, relative, sep } from "node:path"
import { parseEnv, promisify } from "node:util"
import { systemEnv, windows } from "./platform.js"
import { redact } from "./secrets.js"

type Runtime = { name: string; version?: string; requirements: string[] }
export type SetupReport = {
  runtimes: Runtime[]
  manifests: string[]
  lockfiles: string[]
  nodeDependencies?: { declared: number; nodeModules: boolean; packageManager?: string }
  missingEnv: string[]
  installs: { command: string[]; status: "offered" | "skipped" | "installed" }[]
  warnings: string[]
}

export type SetupOptions = {
  onReport?: (report: SetupReport) => void | Promise<void>
  approve?: (command: string[]) => boolean | Promise<boolean>
}

const managers = [
  { name: "npm", locks: ["package-lock.json", "npm-shrinkwrap.json"] },
  { name: "pnpm", locks: ["pnpm-lock.yaml"] },
  { name: "yarn", locks: ["yarn.lock"] },
  { name: "bun", locks: ["bun.lock", "bun.lockb"] },
]
const manifests = ["package.json", "requirements.txt", "pyproject.toml", "go.mod", "Cargo.toml"]
const lockfiles = [...managers.flatMap((m) => m.locks), "uv.lock", "poetry.lock", "go.sum", "Cargo.lock"]
const templates = [".env.example", ".env.sample", ".env.template", ".env.dist", "env.example"]

function outside(root: string, file: string) {
  const path = relative(root, file)
  return isAbsolute(path) || path === ".." || path.startsWith(".." + sep)
}

async function environment(root: string) {
  const dirs: string[] = []
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const path = dir.replace(/^"|"$/g, "")
    if (!isAbsolute(path)) continue
    const actual = await realpath(path).catch(() => undefined)
    if (actual && outside(root, actual)) dirs.push(path)
  }
  const env = systemEnv()
  env.PATH = dirs.join(delimiter)
  if (process.env.HOME) env.HOME = process.env.HOME
  return env
}

const windowsScripts: Record<string, string> = {
  npm: "npm/bin/npm-cli.js",
  pnpm: "pnpm/bin/pnpm.cjs",
  yarn: "yarn/bin/yarn.js",
}

async function tool(root: string, env: NodeJS.ProcessEnv, name: string) {
  for (const dir of env.PATH!.split(delimiter)) {
    if (!dir) continue
    const file = join(dir, windows ? name + ".exe" : name)
    const actual = await realpath(file).catch(() => undefined)
    if (actual && outside(root, actual) && (await stat(actual)).isFile()) return [file]
    if (windows && windowsScripts[name]) {
      // Bypass .cmd shims so the checkout and arguments never pass through a shell.
      const script = join(dir, "node_modules", windowsScripts[name])
      const target = await realpath(script).catch(() => undefined)
      if (target && outside(root, target) && (await stat(target)).isFile()) return [process.execPath, target]
    }
  }
  throw new Error("Missing tool")
}

// Never let PATH filtering silently redirect pip away from the active interpreter.
async function pipInterpreter(root: string) {
  const active = process.env.VIRTUAL_ENV
  const bin = active && await realpath(join(active, windows ? "Scripts" : "bin")).catch(() => undefined)
  if (active && !bin) return
  for (const entry of (process.env.PATH ?? "").split(delimiter)) {
    const dir = entry.replace(/^"|"$/g, "")
    const file = join(dir, windows ? "python.exe" : "python3")
    if (!(await stat(file).catch(() => undefined))?.isFile()) continue
    if (!isAbsolute(dir)) return
    const location = await realpath(dir)
    if ((bin && relative(bin, location)) || !outside(root, location) || !outside(root, await realpath(file)))
      return
    return file
  }
}

async function version(root: string, env: NodeJS.ProcessEnv, name: string, args: string[], pattern: RegExp) {
  try {
    const [file] = await tool(root, env, name)
    const { stdout } = await promisify(execFile)(file, args, {
      cwd: parse(root).root,
      env: { ...env, GOTOOLCHAIN: "local", RUSTUP_AUTO_INSTALL: "0" },
      timeout: 3000,
      maxBuffer: 4096,
      windowsHide: true,
    })
    return stdout.match(pattern)?.[1]
  } catch {
    return undefined
  }
}

function requirements(...values: unknown[]) {
  const valid = values.filter((value): value is string =>
    typeof value === "string" && value.length <= 100 &&
    (value === "lts/*" || (/\d/.test(value) && /^[v\d.xX*~^<>=!|, -]+$/.test(value))),
  )
  return [...new Set(valid)]
}

function nodeInstall(pkg: Record<string, unknown>, report: SetupReport, nodeModules: boolean) {
  const deps = new Set<string>()
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const group = pkg[field]
    if (group && typeof group === "object" && !Array.isArray(group))
      for (const name of Object.keys(group)) deps.add(name)
  }
  report.nodeDependencies = { declared: deps.size, nodeModules }
  const locked = managers.filter((m) => m.locks.some((name) => report.lockfiles.includes(name)))
  const declared = typeof pkg.packageManager === "string" &&
    /^(npm|pnpm|yarn|bun)(?:@(\d{1,5}(?:\.\d{1,5}){0,2})(?:\+sha\d+\.[\da-f]+)?)?$/.exec(pkg.packageManager)
  const manager = declared ? declared[1] : locked[0]?.name ?? "npm"
  if ((pkg.packageManager !== undefined && !declared) || locked.some((m) => m.name !== manager)) {
    report.warnings.push("Conflicting or unsupported package manager. Skipping Node install.")
    return
  }
  const version = declared && declared[2]
  report.nodeDependencies.packageManager = version ? manager + "@" + version : manager
  if (manager === "npm") return ["npm", locked.length ? "ci" : "install"]
  if (!locked.length) return [manager, "install"]
  const modernYarn = manager === "yarn" && version && parseInt(version, 10) >= 2
  return [manager, "install", modernYarn ? "--immutable" : "--frozen-lockfile"]
}

async function detect(root: string, env: NodeJS.ProcessEnv) {
  let pip: string | undefined
  const report: SetupReport = {
    runtimes: [], manifests: [], lockfiles: [], missingEnv: [], installs: [], warnings: [],
  }
  const files = new Set<string>()
  const contents = new Map<string, string>()
  const inputs = [
    "package.json", ".nvmrc", ".node-version", ".python-version", "pyproject.toml", "go.mod",
    "Cargo.toml", ...templates, ".env", ".env.local",
  ]
  for (const name of new Set([...inputs, ...manifests, ...lockfiles])) {
    const path = join(root, name)
    const info = await lstat(path).catch((error) => {
      if (error.code !== "ENOENT") throw error
    })
    if (!info) continue
    if (!info.isFile()) {
      report.warnings.push(`Ignored non-file or symlink ${name}.`)
      continue
    }
    files.add(name)
    if (!inputs.includes(name)) continue
    if (info.size > 1024 * 1024) {
      report.warnings.push(`Skipped reading ${name} over 1 MiB.`)
      continue
    }
    contents.set(name, await readFile(path, "utf8"))
  }
  report.manifests = manifests.filter((name) => files.has(name))
  report.lockfiles = lockfiles.filter((name) => files.has(name))
  function offer(...command: string[]) {
    report.installs.push({ command, status: "offered" })
  }

  const node = [".nvmrc", ".node-version"].map((name) => contents.get(name)?.trim())
  if (files.has("package.json")) {
    let pkg: Record<string, unknown> | undefined
    try {
      pkg = JSON.parse(contents.get("package.json") ?? "")
      if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) throw new Error()
    } catch {
      report.warnings.push("Cannot read package.json. Skipping Node install.")
      pkg = undefined
    }
    if (pkg) {
      const engines = pkg.engines
      if (engines && typeof engines === "object" && "node" in engines && typeof engines.node === "string")
        node.push(engines.node)
      const modules = await lstat(join(root, "node_modules")).catch(() => undefined)
      const command = nodeInstall(pkg, report, modules?.isDirectory() ?? false)
      if (command) offer(...command)
    }
  }
  if (files.has("package.json") || node.some(Boolean))
    report.runtimes.push({ name: "Node.js", version: process.versions.node, requirements: requirements(...node) })

  if (files.has("requirements.txt") || files.has("pyproject.toml") || files.has(".python-version")) {
    const python = windows ? "python" : "python3"
    const required = contents.get("pyproject.toml")?.match(/^[ \t]*requires-python\s*=\s*["']([^"'\n]+)["']/m)?.[1]
    report.runtimes.push({
      name: "Python",
      version: await version(root, env, python, ["-I", "-S", "--version"], /^Python (\d+\.\d+\.\d+)\s*$/),
      requirements: requirements(contents.get(".python-version")?.trim(), required),
    })
    if (files.has("uv.lock") && files.has("poetry.lock"))
      report.warnings.push("Conflicting Python lockfiles. Skipping Python install.")
    else if (files.has("pyproject.toml") && files.has("uv.lock")) offer("uv", "sync", "--frozen")
    else if (files.has("pyproject.toml") && files.has("poetry.lock")) offer("poetry", "install")
    else if (files.has("requirements.txt")) {
      pip = await pipInterpreter(root)
      if (pip) offer(python, "-I", "-m", "pip", "install", "-r", "requirements.txt")
      else report.warnings.push("Cannot safely use the selected Python. Skipping pip. Activate a virtual environment outside the checkout.")
    }
  }
  if (files.has("go.mod")) {
    report.runtimes.push({
      name: "Go",
      version: await version(root, env, "go", ["version"], /^go version go(\d+\.\d+(?:\.\d+)?) /),
      requirements: requirements(contents.get("go.mod")?.match(/^go[ \t]+([\d.]+)/m)?.[1]),
    })
    offer("go", "mod", "download")
  }
  if (files.has("Cargo.toml")) {
    report.runtimes.push({
      name: "Rust",
      version: await version(root, env, "rustc", ["--version"], /^rustc (\d+\.\d+\.\d+) /),
      requirements: requirements(contents.get("Cargo.toml")?.match(/^[ \t]*rust-version\s*=\s*["']([\d.]+)["']/m)?.[1]),
    })
    offer("cargo", "fetch", ...(files.has("Cargo.lock") ? ["--locked"] : []))
  }

  function keys(name: string) {
    return Object.keys(parseEnv(contents.get(name) ?? "")).filter(
      (key) => /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key) && redact(key) === key,
    )
  }
  const local = new Set([...keys(".env"), ...keys(".env.local")])
  report.missingEnv = [...new Set(templates.flatMap(keys))]
    .filter((name) => !local.has(name) && !Object.hasOwn(process.env, name))
    .sort()
  return { report, pip }
}

/** Inspects a receiver checkout. Only a separate, literal true for a command permits its execution. */
export async function setup(directory: string, options: SetupOptions = {}): Promise<SetupReport> {
  const root = await realpath(directory)
  if (!(await stat(root)).isDirectory()) throw new Error("Choose a setup directory.")
  const env = await environment(root)
  const { report, pip } = await detect(root, env)
  await options.onReport?.(structuredClone(report))
  if (!options.approve) return report
  for (const install of report.installs) {
    if ((await options.approve([...install.command])) !== true) {
      install.status = "skipped"
      continue
    }
    const [name, ...args] = install.command
    try {
      const [file, ...prefix] = await tool(root, env, name)
      if (args[2] === "pip" && (file !== pip || file !== (await pipInterpreter(root))))
        throw new Error("Python selection changed")
      const child = spawn(file, [...prefix, ...args], { cwd: root, env, windowsHide: true, stdio: "ignore" })
      const [code] = await once(child, "close")
      if (code !== 0) throw new Error()
      install.status = "installed"
    } catch {
      throw new Error(`Setup failed running ${install.command.join(" ")}. Check the tool on PATH and retry manually.`)
    }
  }
  return report
}

export function formatSetup(report: SetupReport) {
  const lines = ["Environment setup"]
  for (const runtime of report.runtimes) {
    const required = runtime.requirements.length ? " (requires " + runtime.requirements.join(", ") + ")" : ""
    lines.push(`${runtime.name}  ${runtime.version ?? "version unavailable"}${required}`)
  }
  if (report.nodeDependencies) {
    const { declared, nodeModules, packageManager } = report.nodeDependencies
    lines.push(`${packageManager ?? "Node"}  ${declared} direct dependencies, node_modules ${nodeModules ? "present" : "absent"}`)
  }
  lines.push(
    "Dependencies  " + (report.manifests.join(", ") || "none detected"),
    "Lockfiles     " + (report.lockfiles.join(", ") || "none detected"),
    "Missing env   " + (report.missingEnv.join(", ") || "none detected"),
    ...report.warnings,
  )
  for (const { command, status } of report.installs) lines.push(`Install (${status})  ${command.join(" ")}`)
  return lines.join("\n")
}

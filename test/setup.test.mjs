import test from "node:test"
import assert from "node:assert/strict"
import { execFile, execFileSync, spawnSync } from "node:child_process"
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { promisify } from "node:util"
import { BackgroundLaunchError, capture, resume, send, setup } from "../dist/index.js"

const cli = resolve("dist/cli.js")
const unix = { skip: process.platform === "win32" }

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "handoff-setup-"))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const workspace = join(root, "project space")
  const destination = join(root, "restored")
  const file = join(root, "task.handoff")
  mkdirSync(workspace)
  const write = (name, text) => writeFileSync(join(workspace, name), text)
  const tool = (name, text) =>
    writeFileSync(join(root, name), "#!/bin/sh\n" + text + "\n", { mode: 0o700 })
  const env = {
    ...process.env,
    PATH: [root, process.env.PATH].join(delimiter),
    HANDOFF_SETUP_LOCAL: "private-local-value",
  }
  const run = (...args) =>
    spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8", input: "yes\n" })
  write("package.json", JSON.stringify({ engines: { node: ">=22" }, dependencies: { a: "1" } }))
  write("package-lock.json", "{}")
  tool("npm", 'echo private-installer-output >&2; echo "$*:$HANDOFF_SETUP_LOCAL" >> installs')
  tool("codex", "cat > foreground")
  return { root, workspace, destination, file, write, tool, env, run }
}

function useTools(t, env) {
  const old = process.env
  process.env = env
  t.after(() => { process.env = old })
}

async function archive(f) {
  f.write("env.example", "SETUP_REQUIRED=\n")
  const git = (...args) => execFileSync("git", [
    "-c", "core.hooksPath=/dev/null", "-c", "user.email=test@example.invalid",
    "-c", "user.name=Test", "-c", "commit.gpgsign=false", ...args,
  ], { cwd: f.workspace })
  git("init", "--template=", "-q")
  git("add", ".")
  git("commit", "-qm", "base")
  await capture({
    workspace: f.workspace, file: f.file,
    context: { goal: "Setup test", messages: [], next: "Verify", services: [] },
    background: [{ name: "check", command: ["node", "-e", "console.log('started')"] }],
  })
}

test("CLI report and JSON show only requirements, names and fixed commands", (t) => {
  const { write, workspace, run } = fixture(t)
  write(".nvmrc", "v22.1.0\n")
  write(".node-version", "22; touch injected")
  write(".env.example", 'SETUP_A=private-example\nexport SETUP_B="private-multiline\nHIDDEN=value"\nHANDOFF_SETUP_LOCAL=\nLOCAL=\n')
  write(".env.sample", "SETUP_A=duplicate\nOTHER=\n")
  write(".env", "LOCAL=private-dotenv\n")
  write(".env.local", "OTHER=private-dotenv-local\n")
  const output = run("setup", "--in", workspace)
  assert.equal(output.status, 0, output.stderr)
  assert.match(output.stdout, /SETUP_A, SETUP_B/)
  assert.match(output.stdout, /npm ci/)
  const json = run("setup", "--in", workspace, "--json")
  assert.equal(json.status, 0, json.stderr)
  const report = JSON.parse(json.stdout)
  assert.deepEqual(report.runtimes, [
    { name: "Node.js", version: process.versions.node, requirements: ["v22.1.0", ">=22"] },
  ])
  assert.deepEqual(report.manifests, ["package.json"])
  assert.deepEqual(report.nodeDependencies, { declared: 1, nodeModules: false, packageManager: "npm" })
  assert.deepEqual(report.lockfiles, ["package-lock.json"])
  assert.deepEqual(report.missingEnv, ["SETUP_A", "SETUP_B"])
  assert.deepEqual(report.installs, [{ command: ["npm", "ci"], status: "offered" }])
  assert.doesNotMatch(output.stdout + output.stderr + json.stdout + json.stderr, /private-|HIDDEN|duplicate|injected/)
  assert(!existsSync(join(workspace, "installs")))
})

test("CLI never accepts piped input or --yes as install approval", (t) => {
  const { workspace, run } = fixture(t)
  for (const flags of [["--yes"], ["--install", "--yes"], ["--install"], ["--install", "--json"]]) {
    const result = run("setup", "--in", workspace, ...flags)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /Unexpected --yes|terminal|Choose --install/)
  }
  assert(!existsSync(join(workspace, "installs")))
  assert.notEqual(run("setup").status, 0)
  assert.notEqual(run("setup", "file", "--in", workspace).status, 0)
  assert.match(run("receive", "invalid", "--setup").stderr, /Missing --agent/)
})

test("interactive CLI runs only the individually confirmed install", { skip: process.platform !== "darwin" }, (t) => {
  const { workspace, write, tool, env } = fixture(t)
  write("requirements.txt", "")
  tool("python3", 'if [ "$3" = --version ]; then echo Python 3.12.0; else echo "$*" >> installs; fi')
  const output = execFileSync("/usr/bin/expect", ["-c", `
    set timeout 10
    spawn -noecho $env(NODE) $env(CLI) setup --in $env(DIR) --install
    expect_after timeout {exit 1} eof {exit 2}
    expect -exact "Run npm ci?"
    send "y\\r"
    expect -exact "Run python3 -I -m pip install -r requirements.txt?"
    send "n\\r"
    expect eof
    exit [lindex [wait] 3]
  `], {
    env: { ...env, NODE: process.execPath, CLI: cli, DIR: workspace },
    encoding: "utf8", timeout: 15000,
  })
  assert.match(output, /installed npm ci/)
  assert.match(output, /skipped python3/)
  assert.doesNotMatch(output, /private-/)
  assert.equal(readFileSync(join(workspace, "installs"), "utf8"), "ci:\n")
})

test("ambiguous, malformed and untrusted package metadata never becomes executable input", async (t) => {
  const { write, workspace } = fixture(t)
  for (const content of ["{private-malformed", '{"packageManager":"npm; touch injected"}', "null"]) {
    write("package.json", content)
    const result = await setup(workspace, { approve: () => assert.fail() })
    assert.deepEqual(result.installs, [])
    assert.doesNotMatch(JSON.stringify(result), /private-|injected/)
    assert(result.warnings.length)
  }
  write("package.json", "{}")
  write("yarn.lock", "")
  assert.deepEqual((await setup(workspace)).installs, [])
})

test("lockfile detection and fixed Node install commands", async (t) => {
  const { workspace, write } = fixture(t)
  rmSync(join(workspace, "package-lock.json"))
  for (const [manager, lock, expected] of [
    ["npm@10", undefined, ["npm", "install"]],
    ["pnpm@10.8.1", "pnpm-lock.yaml", ["pnpm", "install", "--frozen-lockfile"]],
    ["yarn@1.2.3", "yarn.lock", ["yarn", "install", "--frozen-lockfile"]],
    ["yarn@4.1.1", "yarn.lock", ["yarn", "install", "--immutable"]],
    ["bun@1.0.0", "bun.lockb", ["bun", "install", "--frozen-lockfile"]],
  ]) {
    write("package.json", JSON.stringify({ packageManager: manager }))
    if (lock) write(lock, "")
    const report = await setup(workspace)
    assert.equal(report.nodeDependencies.packageManager, manager)
    assert.deepEqual(report.installs[0].command, expected)
    if (lock) rmSync(join(workspace, lock))
  }
})

test("version probes avoid the project, ignore symlinks and never invoke package managers", unix, async (t) => {
  const { root, workspace, write, tool, env } = fixture(t)
  useTools(t, { ...env, PATH: [".", workspace, root].join(delimiter) })
  write("pyproject.toml", '[project]\nrequires-python = ">=3.10"')
  write(".python-version", "3.12.0")
  write("uv.lock", "")
  write("Cargo.toml", 'rust-version = "1.80"')
  write("Cargo.lock", "")
  write("go.mod", "go 1.24\n")
  write("go.sum", "")
  write("sensitive", "HIDDEN=value")
  symlinkSync("sensitive", join(workspace, ".env.example"))
  tool("python3", 'test "$PWD" = / && test -z "$HANDOFF_SETUP_LOCAL" && echo Python 3.12.0')
  tool("rustc", "echo rustc 1.80.1 extra")
  tool("go", "echo private-probe-output")
  writeFileSync(join(workspace, "python3"), "#!/bin/sh\necho Python 1.2.3", { mode: 0o700 })
  for (const name of ["npm", "uv", "cargo"]) tool(name, 'echo invoked > "$0.invoked"')
  const result = await setup(workspace)
  assert.deepEqual(result.runtimes.map((r) => r.version), [process.versions.node, "3.12.0", undefined, "1.80.1"])
  assert.deepEqual(result.runtimes.map((r) => r.requirements), [[">=22"], ["3.12.0", ">=3.10"], ["1.24"], ["1.80"]])
  assert.deepEqual(result.installs.map((i) => i.command.join(" ")), [
    "npm ci", "uv sync --frozen", "go mod download", "cargo fetch --locked",
  ])
  assert.doesNotMatch(JSON.stringify(result), /HIDDEN|private-/)
  for (const name of ["npm", "uv", "cargo"]) assert(!existsSync(join(root, name + ".invoked")))
})

test("SDK approves each immutable plan separately and skips rejection and truthy non-booleans", unix, async (t) => {
  const { workspace, write, env } = fixture(t)
  useTools(t, env)
  write("requirements.txt", "private-requirement\n")
  const commands = []
  const result = await setup(workspace, {
    onReport(report) { report.installs[0].command[0] = "unexpected" },
    async approve(command) {
      commands.push([...command])
      command[1] = "unexpected"
      return commands.length === 1
    },
  })
  assert.deepEqual(commands, [["npm", "ci"], ["python3", "-I", "-m", "pip", "install", "-r", "requirements.txt"]])
  assert.deepEqual(result.installs.map((i) => i.status), ["installed", "skipped"])
  assert.doesNotMatch(JSON.stringify(result), /private-|unexpected/)
  await setup(workspace, { approve: () => "yes" })
  assert.equal(readFileSync(join(workspace, "installs"), "utf8"), "ci:\n")
})

test("rejection skips the command and approval cannot run a checkout tool via PATH or a symlink", unix, async (t) => {
  const { root, workspace, env } = fixture(t)
  useTools(t, { ...env, PATH: [".", workspace, root].join(delimiter) })
  rmSync(join(root, "npm"))
  writeFileSync(join(workspace, "npm"), "#!/bin/sh\necho invoked > installs", { mode: 0o700 })
  symlinkSync(join(workspace, "npm"), join(root, "npm"))
  const report = await setup(workspace, { approve: () => false })
  assert.equal(report.installs[0].status, "skipped")
  await assert.rejects(setup(workspace, { approve: () => true }), /Setup failed.*npm ci/)
  assert(!existsSync(join(workspace, "installs")))
})

test("resume completes approved setup after restore and before any launch", unix, async (t) => {
  const f = fixture(t)
  await archive(f)
  useTools(t, f.env)
  const marker = join(f.destination, "installs")
  const foreground = join(f.destination, "foreground")
  f.tool("codex", "test -f installs || exit 1; cat > foreground")
  const result = await resume(f.file, {
    seed: f.workspace, destination: f.destination, agent: "codex",
    approve: () => true, selectBackground: () => ["check"],
    setup: {
      approve(command) {
        assert.deepEqual(command, ["npm", "ci"])
        assert(existsSync(join(f.destination, "package.json")))
        assert(!existsSync(foreground))
        return true
      },
    },
    onStart(job) {
      t.after(() => rmSync(dirname(job.log), { recursive: true, force: true }))
      assert(existsSync(marker))
      assert(!existsSync(foreground))
    },
  })
  assert.equal(result.started.length, 1)
  assert.equal(result.setup.installs[0].status, "installed")
  assert(existsSync(foreground))
})

test("setup failure keeps the restored checkout and prevents both launches without leaking output", unix, async (t) => {
  const f = fixture(t)
  await archive(f)
  useTools(t, f.env)
  f.tool("npm", "echo private-failure >&2; exit 1")
  await assert.rejects(resume(f.file, {
    seed: f.workspace, destination: f.destination, agent: "codex",
    approve: () => true, selectBackground: () => ["check"],
    setup: { approve: () => true },
  }), (error) => {
    assert(error instanceof BackgroundLaunchError)
    assert.deepEqual(error.started, [])
    assert.match(error.message, /Setup failed.*npm ci.*checkout kept/)
    assert.doesNotMatch(error.message, /private-/)
    return true
  })
  assert(existsSync(join(f.destination, "package.json")))
  assert(!existsSync(join(f.destination, "foreground")))
})

test("real CLI resume and receive opt in to a local report without implicit installs", unix, async (t) => {
  const f = fixture(t)
  await archive(f)
  const args = ["--agent", "codex", "--seed", f.workspace, "--yes", "--to"]
  const plain = f.run("resume", f.file, ...args, join(f.root, "plain"))
  assert.equal(plain.status, 0, plain.stderr)
  assert.doesNotMatch(plain.stderr, /Environment setup/)
  const resumed = f.run("resume", f.file, "--setup", ...args, f.destination)
  assert.equal(resumed.status, 0, resumed.stderr)
  const live = await send(f.file, {})
  t.after(() => live.close())
  const target = join(f.root, "received")
  const received = await promisify(execFile)(process.execPath, [
    cli, "receive", live.code, "--output", join(f.root, "received.handoff"), "--setup", ...args, target,
  ], { env: f.env })
  for (const [dir, result] of [[f.destination, resumed], [target, received]]) {
    assert.match(result.stderr, /Missing env +SETUP_REQUIRED/)
    assert.match(result.stderr, /Skipping installs/)
    assert.doesNotMatch(result.stdout + result.stderr, /private-/)
    assert(!existsSync(join(dir, "installs")))
    assert(existsSync(join(dir, "foreground")))
  }
})

test("pip never falls back to system Python when the active environment is in the checkout", unix, async (t) => {
  const { workspace, tool, write, env } = fixture(t)
  const venv = join(workspace, ".venv")
  const bin = join(venv, "bin")
  mkdirSync(bin, { recursive: true })
  write("requirements.txt", "")
  tool("python3", 'if [ "$3" = --version ]; then echo Python 3.12.0; else touch system-install; fi')
  writeFileSync(join(bin, "python3"), "#!/bin/sh\ntouch local-install\n", { mode: 0o700 })
  useTools(t, { ...env, VIRTUAL_ENV: venv, PATH: [bin, env.PATH].join(delimiter) })
  const report = await setup(workspace, { approve: (command) => command.includes("pip") })
  assert.ok(report.warnings.some((warning) => warning.includes("Skipping pip")))
  assert.ok(!report.installs.some((item) => item.command.includes("pip")))
  assert.ok(!existsSync(join(workspace, "system-install")))
  assert.ok(!existsSync(join(workspace, "local-install")))
})

test("pip approval cannot switch to another interpreter if the first disappears", unix, async (t) => {
  const { root, workspace, write, tool, env } = fixture(t)
  const bin = join(root, "first")
  mkdirSync(bin)
  write("requirements.txt", "")
  tool("first/python3", "echo Python 3.12.0")
  tool("python3", "echo switched > unexpected")
  delete env.VIRTUAL_ENV
  useTools(t, { ...env, PATH: [bin, env.PATH].join(delimiter) })
  await assert.rejects(setup(workspace, {
    approve(command) {
      if (!command.includes("pip")) return false
      rmSync(join(bin, "python3"))
      return true
    },
  }), /Setup failed/)
  assert.ok(!existsSync(join(workspace, "unexpected")))
})

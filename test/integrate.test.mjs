import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url))
const skill = ".agents/skills/handoff/SKILL.md"
const policy = ".agents/skills/handoff/agents/openai.yaml"
const command = ".claude/commands/handoff.md"

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "handoff 文 integrations-"))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const project = join(root, "project")
  const home = join(root, "home")
  mkdirSync(project)
  mkdirSync(home)
  const env = {
    HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot,
    CODEX_HOME: join(home, ".codex"), CARBON_HOME: join(home, ".carbon"),
  }
  function run(cwd, ...args) {
    return execFileSync(process.execPath, [cli, "integrate", ...args], {
      env, cwd, encoding: "utf8", stdio: "pipe",
    })
  }
  return { project, home, run, env }
}

test("help, invalid requests and previews leave both scopes untouched", (t) => {
  const { project, home, run } = fixture(t)
  assert.match(run(project, "--help"), /handoff integrate/)
  for (const args of [
    [], ["codex", "other"], ["../claude"], ["carbon", "--yes"],
    ["claude", "--scope", "global"], ["codex", "--scope=user", "--scope=project"],
  ]) assert.throws(() => run(project, ...args))
  assert.throws(() => run(home, "claude"), /--scope user/)
  assert.match(run(project, "carbon", "--dry-run"), /Would install.*SKILL.md/)
  assert.match(run(project, "claude", "--scope=user", "--dry-run"), /Would install.*handoff.md/)
  assert.deepEqual(readdirSync(project), [])
  assert.deepEqual(readdirSync(home), [])
})

test("Carbon and Codex share a single explicit skill and repeated installs preserve files", (t) => {
  const { project, home, run } = fixture(t)
  const installed = run(project, "carbon", "--scope", "project")
  assert.match(installed, /Installed \(project\).*SKILL.md/)
  assert.deepEqual(readdirSync(project), [".agents"])
  assert.deepEqual(readdirSync(home), [])
  assert.match(readFileSync(join(project, policy), "utf8"), /allow_implicit_invocation: false/)
  const path = join(project, skill)
  assert.match(readFileSync(path, "utf8"), /^---\r?\nname: handoff\r?\ndescription:/)
  const before = statSync(path, { bigint: true })
  assert.equal(run(project, "codex", "carbon", "codex").match(/Unchanged/g).length, 2)
  assert.equal(statSync(path, { bigint: true }).mtimeNs, before.mtimeNs)
  assert.ok(!existsSync(join(project, command)))
})

test("Claude command uses explicit invocation and user scope only by request", (t) => {
  const { project, home, run, env } = fixture(t)
  env.CLAUDE_CONFIG_DIR = join(home, "another")
  assert.throws(() => run(project, "codex", "claude", "--scope=user"), /CLAUDE_CONFIG_DIR/)
  assert.deepEqual(readdirSync(home), [])
  delete env.CLAUDE_CONFIG_DIR
  run(project, "claude", "--scope", "user")
  assert.deepEqual(readdirSync(project), [])
  assert.deepEqual(readdirSync(home), [".claude"])
  const text = readFileSync(join(home, command), "utf8")
  assert.match(text, /disable-model-invocation: true/)
  assert.match(text, /\$ARGUMENTS/)
  assert.doesNotMatch(text, /allowed-tools:|!`/)
  run(project, "codex", "--scope=user")
  assert.ok(existsSync(join(home, skill)))
  assert.deepEqual(readdirSync(project), [])
})

test("both integrations cover private review, transfer and approved round trips", (t) => {
  const { project, run } = fixture(t)
  run(project, "codex", "claude")
  for (const path of [command, skill]) {
    const text = readFileSync(join(project, path), "utf8")
    for (const step of [
      "handoff capture TASK.handoff --brief", "handoff inspect TASK.handoff",
      "handoff prompt TASK.handoff", "handoff send TASK.handoff",
      "handoff receive --output TASK.handoff", "handoff resume TASK.handoff --seed CLONE --to NEW_DIR",
      "handoff return RESULT.handoff --original TASK.handoff",
      "handoff apply RESULT.handoff --original TASK.handoff --check",
      "private terminal", "explicit approval", "one-use code", "untrusted",
    ]) assert.ok(text.includes(step), step)
    assert.doesNotMatch(text, /handoff [^`\n]*--yes|--allow commands/)
  }
})

test("preflight protects user edits across all selected integrations", (t) => {
  const { project, run } = fixture(t)
  for (const path of [command, skill, policy]) {
    const dir = join(project, path.split("/").at(-1))
    const file = join(dir, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, "private changes")
    assert.throws(() => run(dir, "carbon", "claude"), (e) => {
      assert.match(e.stderr, /Refusing to replace/)
      assert.doesNotMatch(e.stderr + e.stdout, /private changes/)
      return true
    })
    for (const other of [skill, command, policy])
      assert.equal(existsSync(join(dir, other)), other === path)
    assert.equal(readFileSync(file, "utf8"), "private changes")
  }
})

test("symlinked directories and final destinations cannot redirect writes", (t) => {
  const { project, home, run } = fixture(t)
  const type = process.platform === "win32" ? "junction" : "dir"
  mkdirSync(join(project, ".agents"))
  symlinkSync(home, join(project, ".agents/skills"), type)
  assert.throws(() => run(project, "codex"), /symlink/)
  mkdirSync(dirname(join(project, command)), { recursive: true })
  symlinkSync(home, join(project, command), type)
  assert.throws(() => run(project, "claude"), /Refusing to replace/)
  assert.deepEqual(readdirSync(home), [])
})

test("project installs cannot write to the configured user-wide Claude directory", (t) => {
  const { project, home, run, env } = fixture(t)
  env.CLAUDE_CONFIG_DIR = join(project, ".claude")
  assert.throws(() => run(project, "codex", "claude"), /CLAUDE_CONFIG_DIR/)
  assert.deepEqual(readdirSync(project), [])
  if (process.platform !== "win32") {
    mkdirSync(env.CLAUDE_CONFIG_DIR)
    const alias = join(home, "alias")
    symlinkSync(env.CLAUDE_CONFIG_DIR, alias)
    env.CLAUDE_CONFIG_DIR = alias
    assert.throws(() => run(project, "claude"), /CLAUDE_CONFIG_DIR/)
    assert.deepEqual(readdirSync(alias), [])
  }
})

test("user-wide dotfile aliases block project installs before any target is written", (t) => {
  const { project, home, run } = fixture(t)
  const type = process.platform === "win32" ? "junction" : "dir"
  for (const dir of [".agents", ".claude"]) {
    mkdirSync(join(project, dir))
    symlinkSync(join(project, dir), join(home, dir), type)
  }
  for (const target of ["claude", "codex", "carbon"])
    assert.throws(() => run(project, target), /user-wide/)
  assert.deepEqual(readdirSync(join(project, ".agents")), [])
  assert.deepEqual(readdirSync(join(project, ".claude")), [])
})

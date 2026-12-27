import { readlinkSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { parseArgs } from "node:util"

export const integrateUsage =
  "handoff integrate <codex|carbon|claude> [...] [--scope project|user] [--dry-run]"

const help = `${integrateUsage}

Install in the current directory (project) or explicitly in your home directory (user).
Codex ($handoff) and Carbon with Codex (/handoff) share one skill.
Claude Code (/handoff) uses a separate command. Existing files are never replaced.`

function sameDirectory(left: string, right: string) {
  const a = statSync(left, { bigint: true, throwIfNoEntry: false })
  const b = statSync(right, { bigint: true, throwIfNoEntry: false })
  return !!a && !!b && a.dev === b.dev && a.ino === b.ino
}

function overlaps(local: string, user: string) {
  if (sameDirectory(local, user)) return true
  const link = lstatSync(user, { throwIfNoEntry: false })
  const target = link?.isSymbolicLink() ? resolve(dirname(user), readlinkSync(user)) : user
  return basename(target).toLowerCase() === basename(local).toLowerCase() &&
    sameDirectory(dirname(target), dirname(local))
}

function checkScope(root: string, home: string, targets: string[]) {
  for (const path of targets) {
    if (overlaps(join(root, path), join(home, path)))
      throw new Error("Project target overlaps a user-wide integration. Choose a separate project.")
  }
}

function installRoot(scope: string, claude: boolean, skill: boolean) {
  if (scope !== "project" && scope !== "user") throw new Error("Choose --scope project or user.")
  const home = homedir()
  if (!isAbsolute(home)) throw new Error("Expected an absolute home directory.")
  const root = scope === "user" ? home : process.cwd()
  const dir = lstatSync(root, { bigint: true })
  if (dirname(root) === root || !dir.isDirectory())
    throw new Error("Choose a regular directory below the filesystem root.")
  if (scope === "project") {
    if (sameDirectory(home, root))
      throw new Error("Run in a project directory or explicitly choose --scope user.")
    if (skill) {
      checkScope(root, home, [".agents", ".agents/skills", ".agents/skills/handoff", ".agents/skills/handoff/agents"])
      const codex = resolve(process.env.CODEX_HOME || join(home, ".codex"), "skills")
      const skills = join(root, ".agents/skills")
      if (overlaps(skills, codex) || overlaps(join(skills, "handoff"), join(codex, "handoff")))
        throw new Error("Project target overlaps user-wide Codex skills. Choose a separate project.")
    }
    if (claude) checkScope(root, home, [".claude", ".claude/commands"])
    if (claude && process.env.CLAUDE_CONFIG_DIR) {
      const config = resolve(process.env.CLAUDE_CONFIG_DIR)
      const local = join(root, ".claude")
      if (overlaps(local, config) || overlaps(join(local, "commands"), join(config, "commands")))
        throw new Error("Project target overlaps CLAUDE_CONFIG_DIR. Choose a separate project.")
    }
  } else if (
    claude &&
    process.env.CLAUDE_CONFIG_DIR &&
    relative(join(home, ".claude"), process.env.CLAUDE_CONFIG_DIR)
  ) {
    throw new Error("Custom CLAUDE_CONFIG_DIR detected. Use project scope for Claude Code.")
  }
  return root
}

function checkParents(root: string, path: string, create: boolean) {
  let dir = root
  for (const part of path.split("/").slice(0, -1)) {
    dir = join(dir, part)
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (!stat) {
      if (!create) return false
      mkdirSync(dir, { mode: 0o700 })
    } else if (!stat.isDirectory()) {
      throw new Error(`Refusing a symlink or non-directory on the way to ${path}.`)
    }
  }
  return true
}

function plan(root: string, asset: string, path: string) {
  const bytes = readFileSync(new URL("../integrations/" + asset, import.meta.url))
  const file = join(root, path)
  const stat = checkParents(root, path, false) && lstatSync(file, { throwIfNoEntry: false })
  if (stat && (!stat.isFile() || stat.size !== bytes.length || !readFileSync(file).equals(bytes)))
    throw new Error(`Refusing to replace ${path}. Review the existing file before retrying.`)
  return { path, file, bytes, present: !!stat }
}

export function integrate(args: string[]) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      scope: { type: "string", multiple: true },
      "dry-run": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  })
  if (values.help) return console.log(help)
  if (!positionals.length || positionals.some((name) => !["codex", "carbon", "claude"].includes(name)))
    throw new Error(help)
  if (values.scope && values.scope.length > 1) throw new Error("Specify --scope only once.")
  const scope = values.scope?.[0] ?? "project"
  const claude = positionals.includes("claude")
  const skill = positionals.includes("codex") || positionals.includes("carbon")
  const root = installRoot(scope, claude, skill)
  const files = []
  if (skill) {
    // Install invocation policy before making the skill discoverable.
    for (const asset of ["handoff/agents/openai.yaml", "handoff/SKILL.md"])
      files.push(plan(root, asset, ".agents/skills/" + asset))
  }
  if (claude) files.push(plan(root, "claude/handoff.md", ".claude/commands/handoff.md"))

  for (const { path, file, bytes, present } of files) {
    if (!present && !values["dry-run"]) {
      checkParents(root, path, true)
      writeFileSync(file, bytes, { flag: "wx", mode: 0o600 })
    }
    const status = present ? "Unchanged" : values["dry-run"] ? "Would install" : "Installed"
    console.log(`${status} (${scope}) ${path}`)
  }
}

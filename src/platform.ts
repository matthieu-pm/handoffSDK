import { execFileSync } from "node:child_process"
import { realpathSync, statSync } from "node:fs"
import { basename, delimiter, isAbsolute, join, resolve } from "node:path"

export const windows = process.platform === "win32"

export function systemEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  if (windows) {
    for (const key of [
      "SystemRoot",
      "WINDIR",
      "TEMP",
      "TMP",
      "PATHEXT",
      "ComSpec",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA",
    ]) {
      if (process.env[key]) env[key] = process.env[key]
    }
  }
  return env
}

export function searchPath() {
  return (process.env.PATH ?? "")
    .split(delimiter)
    .map((dir) => dir.replace(/^"|"$/g, ""))
    .filter(isAbsolute)
}

export function windowsInclude(path: string) {
  const relative = path.replaceAll("\\", "/")
  if (relative.startsWith("/") || relative.includes(":") || /[. ](?:\/|$)/.test(relative))
    throw new Error("Expected an explicit relative Windows file path")
  return relative
}

let appleGit: string | undefined

function resolveAppleGit() {
  // /usr/bin/git is a launcher that looks up the active developer directory on every call.
  let selected: string[] = ["/Applications/Xcode.app/Contents/Developer", "/Library/Developer/CommandLineTools"]
  try {
    selected = [realpathSync("/var/db/xcode_select_link")]
  } catch {}
  const git = selected
    .map((dir) => dir + "/usr/bin/git")
    .find((file) => statSync(file, { throwIfNoEntry: false })?.isFile())
  return git ?? "git"
}

export function executable(name: string) {
  if (process.platform === "darwin" && name === "git") return (appleGit ??= resolveAppleGit())
  if (!windows) return name
  // Windows searches the child's working directory before PATH for bare executables.
  for (const dir of searchPath()) {
    const file = join(dir, name + ".exe")
    if (statSync(file, { throwIfNoEntry: false })?.isFile()) return file
  }
  throw new Error(`Install ${name} on PATH.`)
}

export function gitOptions() {
  const env: NodeJS.ProcessEnv = {
    ...systemEnv(),
    PATH: windows
      ? searchPath().join(delimiter)
      : ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin", ...searchPath()].join(delimiter),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: windows ? "NUL" : "/dev/null",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  }
  return { env, windowsHide: true, timeout: 120000, maxBuffer: 128 * 1024 * 1024 }
}

export const gitFlags = [
  "--no-pager",
  "--no-replace-objects",
  "--literal-pathspecs",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.autocrlf=false",
]

export function privateAcl(path: string, action: "protect" | "verify") {
  if (!windows) return
  const script = `
    $ErrorActionPreference = 'Stop'
    $path = $env:HANDOFF_PATH
    $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    if ($env:HANDOFF_ACTION -eq 'protect') {
      $acl = [System.Security.AccessControl.DirectorySecurity]::new()
      $acl.SetAccessRuleProtection($true, $false)
      $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
        $user, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
      [System.IO.Directory]::SetAccessControl($path, $acl)
      $acl = [System.IO.Directory]::GetAccessControl($path)
    } else {
      $acl = [System.IO.File]::GetAccessControl($path)
    }
    $rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
    if (!$rules.Count) { exit 1 }
    foreach ($rule in $rules) {
      if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin @(
        $user.Value, 'S-1-5-18', 'S-1-5-32-544')) { exit 1 }
    }
  `
  try {
    execFileSync(
      join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        env: {
          ...systemEnv(),
          PATH: join(process.env.SystemRoot!, "System32"),
          HANDOFF_PATH: resolve(path),
          HANDOFF_ACTION: action,
        },
        windowsHide: true,
        stdio: ["ignore", "ignore", "pipe"],
        timeout: 30000,
      },
    )
  } catch (error) {
    const { code, stderr } = error as NodeJS.ErrnoException & { stderr?: Buffer }
    const reason = code || stderr?.toString().split(/\r?\n/, 1)[0] || "unexpected access rules"
    throw new Error(
      `Cannot confirm private Windows permissions (${reason}). Use a private NTFS location with Windows PowerShell available.`,
    )
  }
}

export function windowsAgent(agent: "claude" | "codex", directories = searchPath()) {
  const pkg = agent === "codex" ? "@openai/codex/bin/codex.js" : "@anthropic-ai/claude-code/cli.js"
  for (const dir of directories) {
    const exe = join(dir, agent + ".exe")
    if (statSync(exe, { throwIfNoEntry: false })?.isFile()) return [exe]
    if (!statSync(join(dir, agent + ".cmd"), { throwIfNoEntry: false })?.isFile()) continue
    // Run npm's entry point directly so neither the prompt nor flags pass through cmd.exe.
    const modules = basename(dir).toLowerCase() === ".bin" ? join(dir, "..") : join(dir, "node_modules")
    if (agent === "claude") {
      const binary = join(modules, "@anthropic-ai/claude-code/bin/claude.exe")
      if (statSync(binary, { throwIfNoEntry: false })?.isFile()) return [binary]
    }
    const file = join(modules, pkg)
    if (statSync(file, { throwIfNoEntry: false })?.isFile()) return [process.execPath, file]
  }
  throw new Error(`Cannot start ${agent}. Install the native executable or npm CLI on PATH.`)
}

# Receiver setup

Inspect a checkout before running anything from the project.

```sh
handoff setup --in ./work
handoff setup --in ./work --json
handoff setup --in ./work --install
```

The first two commands only report. `--install` asks in a terminal before each command. Enter or **n** skips that command. **y** or **yes** runs it. The standalone command rejects `--yes` and piped approvals.

```sh
handoff resume task.handoff --to ./work --agent codex --setup
handoff receive --to ./work --agent claude --setup
```

With `--setup`, Handoff reports after verified restore and offers installs before starting selected jobs and the agent. `--yes` never approves installs. Without a terminal, this flow prints the report and skips installs. Declining an install lets launch continue. A failed install stops launch and keeps the checkout, including any partial changes.

## What gets checked

Setup looks only at the given directory. It ignores symlinks and skips reading metadata over 1 MiB. Runtime versions come from the running Node process and local Python, Go and Rust version commands outside the checkout. Compare them with the reported requirements yourself. Setup does not install runtimes or check version ranges.

| Project | Inputs and offers |
| --- | --- |
| Node.js | `.nvmrc`, `.node-version`, `package.json` engines, direct dependency count and `node_modules` presence. Uses `packageManager` and npm, pnpm, Yarn or Bun lockfiles. Defaults to npm. |
| Python | `.python-version`, `requires-python` in `pyproject.toml`, uv or Poetry lockfiles, or pip for `requirements.txt`. Activate a virtual environment outside the checkout before approving pip to avoid a system install. Setup skips pip if the selected interpreter is inside the project or does not match the active virtual environment. |
| Go and Rust | `go.mod`, `go.sum`, `Cargo.toml` and `Cargo.lock`. Offers `go mod download` or `cargo fetch`. |

Use `env.example` with empty assignments such as `API_TOKEN=` to share required names. Setup also recognizes local `.env.example`, `.env.sample`, `.env.template` and `.env.dist`. Capture still rejects changes to `.env` and `.env.*`. A name is missing if absent from the receiver process, `.env` and `.env.local`. Empty assignments count as present. Setup never adds environment data to archives, prints values, writes dotenv files or injects their contents into jobs or agents.

**Approve installs only in trusted projects.** Handoff runs fixed argument lists without a shell and hides installer output. Package managers can still download code, run scripts, read local files and change your system. Windows supports native executables and standard npm, pnpm and Yarn JavaScript entry points on PATH.

## SDK

```js
import { setup } from "@carbonhq_/handoff-sdk"

const report = await setup("./work")
const result = await setup("./work", {
  onReport: (plan) => console.log(plan.missingEnv),
  approve: (argv) => confirmInstall(argv.join(" ")),
})
```

Supply your own `confirmInstall` UI. Only a literal `true` or a promise resolving to it approves that command. Check `result.installs` for `offered`, `skipped` or `installed`. Pass `setup: true` to `resume` for a report or `setup: { onReport, approve }` for separate install approvals. The result includes `setup` when requested. SDK `receive` continues to save the archive only.

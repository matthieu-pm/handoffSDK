# Handoff

Move an unfinished coding task between checkouts or agents. Keep the staged diff, working files and conversation together. Grant temporary API access separately.

Handoff is an experimental, local-first SDK. The Blood engine captures and verifies Git state, reads transcripts, builds the continuation prompt and validates access policies. The TypeScript SDK provides the CLI, agent launchers and streaming HTTP and TLS transport. No hosted account is required.

## Install on macOS, Linux or Windows

The same npm tarball contains the CLI, SDK and Blood engine compiled to WebAssembly. Install Node.js 24 or newer and Git. Sending also requires OpenSSL 3 or newer on PATH. Only agent launches need Codex or Claude Code.

Install the CLI globally or add the SDK to your project.

```sh
npm install -g @carbonhq_/handoff-sdk
handoff --help
```

```sh
npm install @carbonhq_/handoff-sdk
```

On Windows use Git for Windows, an NTFS volume and Windows PowerShell. Handoff uses access control lists to protect archives, restored checkouts and grants. Put `git.exe`, `openssl.exe` (for sending) and your agent on PATH. Handoff can launch native agent executables and standard npm installations. In PowerShell, use `npm.cmd` and `npx.cmd` if script execution is disabled. Capture follows the source Git line-ending settings so clean CRLF files stay clean. Choose Git paths that are valid on both systems. Windows cannot represent all Unix filenames or distinguish case on a typical checkout.

### Add agent commands

Run `handoff integrate codex carbon claude --dry-run` from your project to preview the files. Omit `--dry-run` to install, and list only the hosts you use. Codex and Carbon with Codex share a skill. Claude Code gets a slash command. Try `$handoff capture` in Codex or `/handoff capture` in Carbon or Claude Code. See [integration locations and user scope](docs/integrations.md).

## Build from source

Build on macOS or Linux, including WSL. In addition to the runtime tools, install pnpm 12, [Blood 0.0.19](https://github.com/anomalyco/blood/releases/tag/v0.0.19), Clang 19 or newer and `wasm-ld` (LLVM LLD 19+ or the linker bundled with stable Rust). The installed SDK needs none of these build tools.

```sh
export PATH="$HOME/.blood/bin:$PATH"
pnpm install --frozen-lockfile
pnpm build
pnpm demo
export HANDOFF_CLI="$PWD/dist/cli.js"
handoff() { node "$HANDOFF_CLI" "$@"; }
handoff --help
```

The demo creates and removes two temporary checkouts. It restores a staged retry count of 3 while keeping the on-disk value of 4. No model or credentials are involved.

## Benchmark

Run `pnpm bench` to interrupt an HTTP retry fix, transfer it over local TLS and verify the restored checkout against the original. It also applies a binary Git patch to a separate clone and shows what each approach preserved. No agent or API key is required.

See the [launch results and reproduction steps](benchmark/README.md) for all three repository sizes, the [40 high-effort runs](benchmark/README.md#high-effort) with Opus 5.6, GPT-6.3-Astra, Sonnet 5.6 and GPT-6.2-Sol, and the earlier comparison that included Grok.

Run `pnpm bench:continuation` for two [cross-model continuation cases](benchmark/continuation/README.md) with larger repositories and longer conversations. The default uses offline reference edits. Live trials require explicit opt-in and may incur charges.

## Move a task

Run these commands in the source checkout after the current turn settles.

```sh
handoff capture
handoff inspect task.handoff
handoff prompt task.handoff
handoff send task.handoff
```

On the receiving machine, run the following command from a trusted clone containing the shared Git base. Choose a new destination directory and paste the pairing code at the prompt.

```sh
handoff receive --to ../retry --agent codex
```

Without an agent, `receive` saves `received.handoff` and displays the review. Use `--output FILE` to change the filename. A saved archive also works offline.

```sh
handoff resume received.handoff --to ./retry --agent claude
```

Resume shows the task, changes, requested services and the login or temporary grant it will use for approval. It restores and verifies the checkout before launching a fresh noninteractive Codex or Claude Code session. Pass `--yes` for preapproved automation. A local login may incur charges. The agent uses its saved login, including one in `CLAUDE_CONFIG_DIR` or `CODEX_HOME`. API keys in your environment are not passed to it. If launch fails after restore, the verified directory remains available. Use `handoff launch received.handoff --in ./retry --agent claude` to retry. To inspect the code before running any agent, use `handoff restore received.handoff --seed /path/to/clone --to ./retry` and review `git -C retry status` first.

### Find the base commit

`restore`, `resume` and `receive --agent` always honor `--seed REPO`. Otherwise Handoff checks the current checkout first, even from a subdirectory. If it lacks the archive's base commit, Handoff looks for a single matching checkout beside the archive, destination or current checkout. Outside a checkout it also looks in and beside the current directory. It only checks immediate directories, skips symlinks and skips search directories with more than 128 entries or 32 checkouts. If several match, choose a trusted one with `--seed`.

If no local checkout matches, you can supply a fallback URL on the receiving machine.

```sh
handoff restore received.handoff --to ./retry --clone https://example.org/team/project.git
```

Handoff asks before cloning. `--yes` preapproves the clone and any requested agent launch. Use a public HTTPS URL without credentials, query or fragment. Handoff ignores URLs in the archive, disables redirects, checks the base commit and removes the temporary bare clone on success or failure. For private repositories, clone separately and pass `--seed`.

### Bring work back

Keep the original archive on both machines. Use `capture` followed by `send FILE` for the outbound trip. A bare `send` removes its temporary archive.

```sh
# Original checkout
handoff capture task.handoff
handoff send task.handoff

# Other machine, from a clone containing the base
handoff receive --output task.handoff
handoff restore task.handoff --to ../work
# After working in ../work
handoff return result.handoff --original task.handoff --workspace ../work
handoff send result.handoff

# Back in the original checkout
handoff receive --output result.handoff
handoff apply result.handoff --original task.handoff --check
handoff apply result.handoff --original task.handoff
```

Run `return` and `apply` from the checkout root or use `--workspace DIR`. The return captures local commits, staging and working files. Previously selected untracked files travel again if still present. Pass `--include PATH` for each new untracked file. If an originally tracked or staged file becomes untracked and still exists on disk, return stops until you stage it or explicitly include it. Add an optional summary with `--next TEXT`. The return omits the original dialogue, background tasks and service requests.

`apply` compares the original and returned working trees, then merges the difference into your current working files. Your HEAD and staging area stay unchanged. To inspect the returned commits and staging separately, restore the return into a new directory using the source checkout as the seed. Both checkouts must still descend from the original HEAD.

`--check` previews affected paths without writing. Overlapping edits, conflicting binary changes, unsupported file types and path collisions block the entire apply. Review the conflicting files in a separate restore and reconcile them before retrying. Use `--yes` for preapproved automation. Pause concurrent edits until apply finishes. If rollback finds another edit, it keeps that edit and reports where to recover the originals. Only use trusted archives. The original checksum identifies the trip and cannot authenticate the sender.

```ts
import { returnTask, applyTask } from "@carbonhq_/handoff-sdk"

const trip = { original: "task.handoff", file: "result.handoff" }
await returnTask({ ...trip, workspace: "../work", include: ["new.test.ts"] })
const plan = await applyTask({ ...trip, workspace: ".", check: true })
if (plan.conflicts.length === 0) await applyTask({ ...trip, workspace: "." })
```

The SDK returns `{ changes, conflicts }`. Any conflict prevents writes. You can pass an `approve(plan)` callback to review clean changes immediately before applying. Without `check` or a callback, a clean plan applies immediately.

### Choose what the agent may do

`resume`, `receive` and `launch` accept `--allow edits` (the default) or `--allow commands`. The approval prompt shows the level for the foreground agent. These flags take precedence over the default permission or sandbox mode in your agent settings.

| Level | Claude Code | Codex |
| --- | --- | --- |
| `edits` | Edits files in the checkout. Most other shell commands, such as tests, are blocked. | Edits files and runs commands in the Codex sandbox, which covers the checkout and temporary folders, without network. |
| `commands` | Also runs any shell command as you, without a sandbox. | Same sandbox, with network. |

```sh
handoff resume received.handoff --seed /path/to/clone --to ./retry --agent claude --allow commands
```

If Claude finishes with blocked actions, Handoff lists them and exits with an error, even if Claude worked around them. Its edits stay in the checkout. Review them, then run `handoff launch` with `--allow commands` to continue. Codex handles sandbox failures itself, so read its final message.

`edits` is a permission level, not isolation. Allow rules and hooks in your settings or the restored project still apply. Use `commands` only with archives you trust.

### Choose what travels

- Capture locates the Git root and searches local Codex, Claude Code and Carbon JSONL logs for matching checkout metadata. It prefers a single active match identified by environment variables such as `CODEX_THREAD_ID`, then a sole match if no active session was indicated. If Handoff cannot verify the indicated session, it requires explicit selection. When multiple candidates remain, choose a conversation in the terminal. Scripts must supply `--session LOG --format codex|claude|carbon` or `--context task.json` in that case. Logs without matching workspace metadata require explicit selection.
- The base is the unique merge base with the remote tracking branch, falling back to origin's default, main or master when there is no remote tracking branch. Selection uses local refs. Fetch first if needed. A repository with no remotes defaults to HEAD. Override with `--base REF` to choose an ancestor available to the receiver.
- Tracked changes and local commits since the base travel automatically. Untracked files stay out unless named with `--include PATH`. Repeat it for each additional file.
- `inspect` shows bytes, commits, changed paths by Git state, message count and requested services. `inspect --json` returns the full manifest including conversation text. Service requests grant no privileges.
- `--compact` selects short excerpts on decisions, constraints, attempts and next steps, plus recent dialogue. Large conversations compact automatically. This local heuristic may miss details. Use `transcript` to edit the result before capture. Tool output, reasoning blocks and images are omitted. For a manual task, start with [examples/task.json](examples/task.json).
- Use `--brief` instead of `--compact` on `transcript`, `capture` or `send` without an archive. The SDK equivalent is `await sessionContext("carbon", log, { brief: true })`. Both produce the usual editable task context.
- A brief keeps up to five distinct excerpts each for decisions, constraints, failed attempts, test results and outstanding work, plus up to four recent dialogue excerpts. Each quote is at most 480 characters. `[user #3]` identifies the speaker and the third visible text block. Local rules use redacted conversation only. They can miss details or retain outdated plans. Test results are reported by participants and may be unverified.
- `--goal` and `--next` override the first user excerpt and last outstanding item. Use `--next ""` to clear the next step. Overrides leave the quoted history intact.

```sh
umask 077
handoff transcript /path/to/session.jsonl --format carbon --brief \
  --goal "Finish the retry fix" --next "Run the focused tests" \
  --service openai > task.json
# Review and edit task.json before capture.
handoff capture retry.handoff --workspace /path/to/source --base origin/main \
  --context task.json --include tests/retry.test.ts
```

### Prepare the restored checkout

```sh
handoff setup --in ./work
handoff setup --in ./work --install
```

The [setup report](docs/setup.md) lists runtime versions and requirements, manifests, lockfiles, missing environment names and suggested install commands. It omits environment values. Use `--json` for scripts. To review each command before the agent and jobs start, add `--setup` to `resume` or to `receive` with an agent. Every install requires separate approval even with `--yes`. Installers can execute project code with your permissions.

### Restart background tasks

Background tasks require version 0.1.1 or later.

List the jobs you want to carry in a JSON file like [examples/jobs.json](examples/jobs.json). Handoff leaves source processes alone. Jobs start from scratch on the destination. Stop the originals first if duplicate work would be harmful.

```json
[
  { "name": "web", "cwd": "apps/web", "command": ["pnpm", "dev"] },
  { "name": "review", "agent": "claude", "brief": "Check the retry diff and report risks without editing." }
]
```

```sh
handoff capture work.handoff --background jobs.json
handoff inspect work.handoff
handoff send work.handoff
```

On the receiver, `handoff receive --output work.handoff --seed ./clone --to ./work --agent codex` and `handoff resume work.handoff --seed ./clone --to ./work --agent codex` show the jobs alongside the review. After approving the main task, type the names to start, separated by spaces. Press Enter to skip all jobs. Selected jobs launch after restore and before the main agent. The main agent gets their names, PIDs and log paths.

For dependency installation, add `--setup`. To configure the checkout by hand, use `handoff restore` first. Once ready, select jobs in the restored checkout at the original HEAD.

```sh
handoff restart work.handoff --in ./work
```

For preapproved automation, add `--restart web --restart review --yes` to restart, resume or receive with an agent. Only named jobs run. On its own, `--yes` never approves background work. Start a new transfer with `handoff send --background jobs.json` to combine capture and send.

- Use up to 32 names (unique ignoring case) of 1–48 ASCII letters, digits, hyphens or underscores, starting with a letter or digit. The encoded list is limited to 64 KiB. The optional working directory defaults to the checkout root and must match a directory in the captured Git tree, including case, without symlinks.
- Commands are executable and argument arrays. There is no implicit shell. On Windows, use executables such as `node` directly. Batch scripts and npm command shims require an explicit interpreter. Each agent is a fresh `codex exec -` or `claude -p` session with its own brief on stdin. Put the relevant progress and remaining steps in that brief.
- Review every job as executable code. Jobs run with your local permissions and share the checkout. Agents use local logins and can incur charges, even when the main agent has a grant. Source environment variables, grants, process memory, logs and session IDs do not travel. Leave secrets out of the list.
- Handoff refuses duplicate active job names in one checkout. Processes can outlive the main agent. A later launch failure leaves earlier jobs running.

Use [job management](docs/jobs.md) to wait for a TCP listener on loopback, inspect output and stop the supervised process.

```sh
handoff restart work.handoff --in ./work --restart web --ready web:3000 --yes
handoff status --in ./work
handoff logs web --in ./work
handoff stop web --in ./work
```

The SDK accepts the same list in `capture({ ...options, background })`. Supply `selectBackground` to `resume` or call `restart` later. Return an empty array to skip all jobs. The result of `resume` includes the manifest fields and a `started` array with each job’s name, PID and private log path. The optional `onStart` callback receives each launch as it happens. If a later launch, the foreground agent or the callback fails, check `BackgroundLaunchError.started` for jobs already launched.

```ts
import { restart } from "./dist/index.js"

const started = await restart("work.handoff", {
  destination: "./work",
  selectBackground: jobs => jobs.filter(job => job.name === "web").map(job => job.name),
  onStart: ({ name, pid, log }) => console.log(name, pid, log)
})
```

### Send a protected update

When both machines have the **exact same previous archive**, create an [incremental handoff](docs/incremental.md). You can [encrypt and sign](docs/protect.md) either a delta or a full archive. Generate a signing key once outside the checkout. Give the recipient only the public key through a trusted channel and share the passphrase separately.

```sh
# Sender
handoff keygen --output ../sender.key
handoff delta next.handoff --previous prior.handoff --output update.delta.handoff
handoff seal update.delta.handoff --sign ../sender.key --output update.sealed.handoff
handoff send update.sealed.handoff --reliable

# Recipient
handoff receive --output update.sealed.handoff
handoff unseal update.sealed.handoff --verify ../sender.key.pub --output update.delta.handoff
handoff expand update.delta.handoff --previous prior.handoff --output next.handoff
handoff inspect next.handoff
```

For passphrase encryption alone, omit key generation, `--sign` and `--verify`. Signed files always require a trusted public key. Sealing leaves the original plaintext on disk. Protect or remove unencrypted copies when you no longer need them.

### Transfer directly or through a relay

`handoff send` without a filename captures a temporary archive using the capture options. The CLI picks the first external IPv4 address or loopback. On a LAN or VPN use `--host IP` to select the reachable interface. Keep the sender running. Codes expire after 300 seconds by default, configurable with `--seconds 1` through `--seconds 3600`. Treat the code like a password and share it through a private, authenticated channel. Passing it as a positional argument to `receive` may expose it in process listings and shell history.

For internet transfers, run the included relay on a server reachable by both machines. The listener defaults to loopback. Restrict access to your participants before exposing a TCP port. The relay accepts unauthenticated connections and has no account system.

```sh
# On your relay server
handoff relay --host 0.0.0.0 --port 7766

# On the sender, substitute your server's hostname
handoff send retry.handoff --relay relay.example.org:7766

# On the receiver
handoff receive --output retry.handoff
```

Both peers connect outbound. The relay pairs a random room and forwards a TLS 1.3 stream. The receiver checks the ephemeral certificate fingerprint from the code before sending the one-use secret. The relay sees connection metadata and can interrupt a transfer. The code includes the relay address. Only accept codes from trusted senders. API grants travel separately.

Add [`--reliable`](docs/reliable.md) on the sender for progress, retries from the last received offset and confirmation after the receiver checks and saves the file. Both processes must stay open. Default transfers work with older clients and cannot confirm delivery.

For full archives, the receiver verifies the canonical archive and pack checksum. For sealed files it checks framing, and for deltas it checks the envelope, checksum and instructions. A delivery receipt covers those checks and the save. Only `unseal` authenticates the ciphertext with your passphrase, and only `expand` verifies the reconstructed archive against the previous one. Neither type launches an agent on receipt.

## Grant temporary access

Run the broker on the trusted machine holding your keys. Create your own local policy outside the restored project. Never accept a policy from the recipient or agent. Each route tells the broker which environment variable to send to which host. Use only APIs you trust with that credential, and avoid endpoints that echo request headers or forward arbitrary requests.

```json
{
  "seconds": 900,
  "requests": 30,
  "tokenBudget": 50000,
  "routes": [
    {
      "service": "openai",
      "models": ["your-approved-model"],
      "origin": "https://api.openai.com",
      "method": "POST",
      "path": "/v1/responses",
      "secret": "OPENAI_API_KEY",
      "auth": "bearer"
    }
  ]
}
```

Replace the placeholder with your exact model name or omit `models` to allow any model. Load the named variable through your secret manager. Save the policy as routes.json. The service must appear in the task's services list. [More examples](examples/routes.json) cover Anthropic and GitHub. Remove unused routes before starting.

```sh
handoff broker retry.handoff --policy routes.json --grant access.grant
```

Type `usage` in the broker terminal to see totals and per-service counters, `revoke openai` to stop that service including active requests, or `quit` to revoke everything. Keep this process running while access is needed. The CLI creates a private file (mode 0600 on Unix, a restricted ACL on Windows) containing temporary bearer tokens, the handoff checksum, expiry and a loopback port. Protect the file like a password. Keep it outside the workspace. On another machine, transfer it separately over an authenticated channel and forward the printed port from the receiver with SSH. Replace PORT in both positions.

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:PORT:127.0.0.1:PORT user@source
```

Use the same local port. Launch in another terminal on the receiver.

```sh
handoff launch retry.handoff --in ./retry --agent codex --grant access.grant
```

The launcher checks the archive checksum and gives the agent its service token. Codex uses a custom Responses provider. Claude uses an Anthropic gateway. Service compatibility depends on CLI version and gateway support. The automated tests use stand-in CLIs. Verify your provider setup before relying on it.

- Stop the broker to revoke access and abort active requests. Expiry also shuts it down. Remove the receiver's copy after use.
- Each service gets its own bearer token. Anyone with one can use its allowed routes until revocation or expiry. The broker does not authenticate the agent process.
- Exact method and path, including query strings, must match. Redirects are blocked. Only selected headers and JSON bodies up to 8 MiB are forwarded. Successful responses stream through. Upstream error bodies are discarded.
- Supported authentication modes are bearer, basic (a user:password value), x-api-key, api-key and x-goog-api-key. Other protocols, OAuth refresh and request signing require adapters.
- Limits apply to the entire grant, up to 24 hours and 10,000 upstream requests. Requests may incur charges. Optional `models` lists restrict the top-level model on POST routes.
- Optional `tokenBudget` is shared across OpenAI Responses, Chat Completions and Anthropic Messages. GET routes count against requests only. Budgeted policies reject unsupported write routes and restrict inputs such as remote context, media and hosted tools. The broker reserves input bytes plus framing and the requested output maximum before dispatch. Without an explicit maximum it caps output at the remaining allowance. Concurrent requests compete for that allowance. JSON and streaming usage reconcile reservations. Missing usage, interrupted streams and provider errors consume the reservation as an estimate. Provider accounting can differ, so use provider-side spend limits.
- Loopback HTTP is for a trusted host or private SSH tunnel. Do not expose it publicly. Keep provider keys on a separate machine or under a separate account from untrusted code.

## TypeScript

Import from `@carbonhq_/handoff-sdk` after installing the package, or from `./dist/index.js` when working in a source checkout.

```ts
import { capture, inspect, restore, launch, broker, access } from "@carbonhq_/handoff-sdk"

await capture({
  workspace: "./repo",
  base: "origin/main",
  file: "retry.handoff",
  context: {
    goal: "Finish retry support",
    messages: [{ role: "user", text: "Keep the public API unchanged." }],
    next: "Review the failing test",
    services: ["github"]
  }
})
const task = await inspect("retry.handoff")
await restore("retry.handoff", "./clone", "./retry")
await launch("retry.handoff", "./retry", "claude", undefined, "commands")
```

Use `restore(file, destination)` for discovery, or `restore(file, { destination, seed, clone, approveClone })`. Only `destination` is required. `resume` accepts the same seed options. The SDK only clones if the receiver provides `clone` and `approveClone(url)` returns or resolves to `true`. SDK `receive(code, file)` still just saves the archive.

The last argument to `launch` is the access level, `"edits"` by default. `resume` takes it as `allow`.

A trusted application can call `await broker(file, policy, secrets)`, obtain `access(live.grant, "github")` from the returned broker and use the returned URL plus the approved path with an Authorization Bearer token. Use `live.usage()`, `live.revokeService("github")` and `live.revoke()` for reporting and revocation. The native entry points are in [engine](engine).

## Boundaries and verification

Unsealed archives contain plaintext conversation and repository data. A checksum detects accidental changes. It cannot authenticate the sender. Review local commits and files before exporting. CLI and SDK capture redact recognized credentials in task text and reject matches in exported Git objects, including intermediate commits and review metadata for deleted paths, without rewriting history. Detection covers common provider tokens, private keys, authorization headers and credential assignments. It can miss secrets or flag examples. Inspect the result. The Blood engine alone checks filenames only. A capture scan is limited to 128 MiB of expanded Git object output. Restore only trusted archives. See the [format and limits](FORMAT.md).

Run `pnpm check` and `pnpm test` to rebuild the WebAssembly engine and run the Blood and Node suites. Run `pnpm pack` to create the portable tarball. The package workflow installs that same tarball on Linux, macOS and Windows and exercises capture, TLS transfer, restore, background restart and a stand-in agent with a temporary grant.

MIT licensed.

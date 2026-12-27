# Handoff

Move an unfinished coding task between checkouts or agents. Keep the staged diff, working files and conversation together. Grant temporary API access separately.

Handoff 0.1 is an experimental, local-first SDK. The Blood engine captures and verifies Git state, reads transcripts, builds the continuation prompt and validates access policies. The TypeScript SDK provides the CLI, agent launchers and streaming HTTP and TLS transport. No hosted account is required.

## Try it locally

Use Node 24, pnpm 12, Git, and [Blood 0.0.19](https://github.com/anomalyco/blood/releases/tag/v0.0.19). The tests use OpenSSL 3 or newer for a disposable HTTPS server. The first tested platform is Apple Silicon macOS.

```sh
export PATH="$HOME/.blood/bin:$PATH"
pnpm install --frozen-lockfile
pnpm build
pnpm demo
export PATH="$PWD/dist:$PATH"
handoff --help
```

The demo creates and removes two temporary checkouts. It restores a staged retry count of 3 while keeping the on-disk value of 4. No model or credentials are involved.

## Move a task

Finish the current turn first. Pick a trusted Git repository and a shared commit available on both machines. Here the source has an origin/main branch that is an ancestor of HEAD.

```sh
umask 077
handoff transcript /path/to/session.jsonl --format carbon \
  --goal "Finish the retry fix" --next "Run the focused tests" \
  --service openai > task.json
```

Use `--format codex` for JSONL response items or `--format claude` for JSONL messages. The importer takes visible user and assistant text. It skips tool output, images and reasoning blocks. Export a settled conversation and review task.json for secrets, unrelated turns and obsolete branches. For a manual task, start from [examples/task.json](examples/task.json).

```sh
handoff capture retry.handoff --workspace /path/to/source --base origin/main \
  --context task.json --include tests/retry.test.ts
handoff inspect retry.handoff
```

Omit `--include` to skip untracked files. Repeat it for each additional file. The default base is HEAD, so specify an earlier shared commit to transfer local commits. Send the archive through a private, authenticated channel. The receiver needs a trusted local repository containing the base.

```sh
handoff restore retry.handoff --seed /path/to/clone --to ./retry
git -C retry status
handoff prompt retry.handoff
handoff launch retry.handoff --in ./retry --agent codex
```

Review the code and prompt before launching. A launch starts a new noninteractive session with the installed Codex or Claude Code CLI. Use `--agent claude` for Claude Code. The CLI may use its local login and incur charges. Handoff does not migrate running processes, native session IDs, login cookies or pending approvals.

## Grant temporary access

Run the broker on the trusted machine holding your keys. Create your own local policy outside the restored project. Never accept a policy from the recipient or agent. Each route tells the broker which environment variable to send to which host. Use only APIs you trust with that credential, and avoid endpoints that echo request headers or forward arbitrary requests.

```json
{
  "seconds": 900,
  "requests": 30,
  "routes": [
    {
      "service": "openai",
      "origin": "https://api.openai.com",
      "method": "POST",
      "path": "/v1/responses",
      "secret": "OPENAI_API_KEY",
      "auth": "bearer"
    }
  ]
}
```

Load the named variable through your secret manager. Save the policy as routes.json. The service must appear in the task's services list. [More examples](examples/routes.json) cover Anthropic and GitHub. Remove unused routes before starting.

```sh
handoff broker retry.handoff --policy routes.json --grant access.grant
```

Keep this process running. The CLI creates a mode-0600 file containing temporary bearer tokens, the handoff checksum, expiry and a loopback port. Protect the file like a password. Keep it outside the workspace. On another machine, transfer it separately over an authenticated channel and forward the printed port from the receiver with SSH. Replace PORT in both positions.

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:PORT:127.0.0.1:PORT user@source
```

Use the same local port. Launch in another terminal on the receiver.

```sh
handoff launch retry.handoff --in ./retry --agent codex --grant access.grant
```

The launcher checks the archive checksum and gives the agent its service token. Codex uses a custom Responses provider. Claude uses an Anthropic gateway. Service compatibility depends on CLI version and gateway support. The tests use stand-in CLIs. Verify your provider setup before relying on it.

- Stop the broker to revoke access and abort active requests. Expiry also shuts it down. Remove the receiver's copy after use.
- Each service gets its own bearer token. Anyone with one can use its allowed routes until revocation or expiry. The broker does not authenticate the agent process.
- Exact method and path, including query strings, must match. Redirects are blocked. Only selected headers and JSON bodies up to 8 MiB are forwarded. Successful responses stream through. Upstream error bodies are discarded.
- Supported authentication modes are bearer, basic (a user:password value), x-api-key, api-key and x-goog-api-key. Other protocols, OAuth refresh and request signing require adapters.
- Limits apply to the entire grant, up to 24 hours and 10,000 upstream requests. Requests may incur charges. The broker does not enforce spend, model, or body restrictions. Use provider-side limits.
- Loopback HTTP is for a trusted host or private SSH tunnel. Do not expose it publicly. Keep provider keys on a separate machine or under a separate account from untrusted code.

## TypeScript

After building, import from `./dist/index.js` or install your platform's local tarball. The package name is provisional.

```ts
import { capture, inspect, restore, launch, broker, access } from "@handoff/sdk"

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
```

A trusted application can call `await broker(file, policy, secrets)`, obtain `access(live.grant, "github")` from the returned broker and use the returned URL plus the approved path with an Authorization Bearer token. Call `live.revoke()` when finished. The native entry points are in [engine](engine).

## Boundaries and verification

Archives contain plaintext conversation and repository data. A checksum detects accidental changes. It cannot authenticate the sender. Review local commits and files before exporting. Filename checks catch common secret files and cannot detect arbitrary secrets in source or messages. Restore only trusted archives. See the [format and limits](FORMAT.md).

Run `pnpm check` and `pnpm test`. The latter rebuilds the binary and runs both suites. `pnpm pack` embeds the host-native binary, so distribute that archive only to matching hosts. Build from source elsewhere. No release has been published.

MIT licensed.

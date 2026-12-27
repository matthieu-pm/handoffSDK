# Manage background jobs

Use the restored checkout root. Job management works after the launching CLI or foreground agent exits, without reopening the archive.

```sh
handoff restart work.handoff --in ./work --restart web --ready web:3000:15000 --yes
handoff status --in ./work
handoff status --in ./work --json
handoff logs web --in ./work
handoff stop web --in ./work
```

```js
import { restart, status, logs, stop } from "@carbonhq_/handoff-sdk"

const destination = "./work"
await restart("work.handoff", {
  destination,
  selectBackground: () => [{ name: "web", tcpPort: 3000, timeoutMs: 15000 }],
})
console.log(await status(destination))
console.log(await logs(destination, "web"))
await stop(destination, "web")
```

## Starting jobs

Select names as before with `--restart` or `selectBackground`. A name can be active only once per checkout, ignoring case. Concurrent launches compete for an exclusive lock. Handoff observes startup for 250 ms by default. A quick successful exit counts as a completed job. A launch error or early failure aborts the remaining selection and leaves earlier jobs in `BackgroundLaunchError.started`.

For a service, add `--ready NAME:PORT[:TIMEOUT_MS]` once per selected job on `restart`, `resume` or `receive` with an agent. The SDK also accepts readiness objects alongside ordinary names in `selectBackground`. These local options never change the archive or approve a job. Jobs use the existing filtered local environment and receive no foreground grant.

Handoff rejects a port already accepting connections and waits for TCP on `127.0.0.1` before proceeding. The timeout defaults to 10 seconds (1–300000 ms). An early exit fails the check. A timeout stops that job. A connection alone cannot prove application health or identify the listener. No shell probe runs.

## State and safety

- `status` shows the latest run per name, including its PID, log path and outcome. States are `starting`, `running`, `exited`, `failed`, `stopped` and `stale`. Later failures appear here.
- `logs` returns the last MiB of combined stdout and stderr as UTF-8. Full logs can contain secrets. Logs and metadata stay under the current user's private `~/.handoff-jobs` directory, keyed by checkout path and filesystem identity. Old logs remain until removed. Moving or replacing the checkout can change its identity.
- `stop` contacts the supervisor for that run through private files. Only the supervisor signals its direct child, with forced termination after 1.5 seconds if needed. Run services in the foreground of their task. Daemonized processes and grandchildren can outlive it.
- A missing supervisor can leave a live child. Handoff refuses to signal a saved PID or take over a stale lock. Check the process independently. Only after confirming the old job and supervisor are gone, remove the `active` file beside the printed log to reuse the name.

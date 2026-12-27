# Cross-model continuation

Run from the [configured repository](../../README.md#try-it-locally) with the Git history containing `272300d`. The default run is offline. It needs no Carbon login, transcripts or API keys.

```sh
export PATH="$HOME/.blood/bin:$PATH"
pnpm bench:continuation
pnpm bench:continuation --json > /tmp/continuation.jsonl
node benchmark/continuation/report.mjs /tmp/continuation.jsonl
node --test test/continuation.test.mjs
```

## What the fixtures check

Each temporary repository contains the 35 SDK modules transpiled from the pinned Git source tree, a deliberately regressed implementation, and a generated replay corpus. The conversations are scripted. The named models describe the optional live routes.

| Case | Planned route | Tracked files | Messages | Scratch start | Restored start | Reference finish, both arms |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `meter` | Astra → Opus | 2,437 | 42 | 13/21 | 19/21 | 21/21 |
| `brief` | Opus → Astra | 3,637 | 54 | 5/15 | 10/15 | 15/15 |

The offline runner applies deterministic reference edits. It exercises SDK session import, local capture, restore and prompt generation. It compares HEAD, index tree, tracked edits, the selected regression test and full context. An unselected synthetic `.env` must stay behind. Only setup duration, byte counts and checks are measured. No agent performance or savings can be inferred.

- **Meter** starts with partial support for legacy receipts. Finish counting tokens, then handle split, repeated, failed and truncated streams across three APIs.
- **Brief** starts with partial filtering of session events. Finish excluding private and setup messages, then preserve attribution, deduplicate quotes and bound sections in long briefs.

The [independent grader](grade.mjs) runs outside the checkout in a time-limited Node child with restricted permissions and an empty environment. Both final checkouts must pass every named check and the same replay test across all 2,400 streams or 3,600 logs. The runner also checks edit scope. A failed trial exits nonzero. JSONL includes failing check names and per-turn outcomes.

## Optional paid run

Each command can start **three fresh Carbon sessions** with normal permissions. Plan usage or provider charges apply, including failed attempts. Use an isolated environment with local Carbon, Codex and Claude Code configured. Model labels and high effort are checked before launch. The runner rejects receipt mismatches and fast mode. After building, choose one command.

```sh
node benchmark/continuation/cli.mjs --live meter --accept-plan-usage --json > /tmp/meter.jsonl
node benchmark/continuation/cli.mjs --live brief --accept-plan-usage --json > /tmp/brief.jsonl
```

1. The source model tackles the first milestone in a checkout with a local commit, staged and unstaged work, and a failing untracked test. This is a planned stop between turns. The score must improve and remain incomplete.
2. The same receiving model gets the full specification twice. Scratch uses a clean clone. Handoff uses the restored checkpoint and SDK prompt with scripted history. Scratch runs first for meter, Handoff first for brief. This compares saved work and context together.
3. Replay the JSONL with the offline report command above. If a timeout, question or receipt error stops the runner, inspect Carbon and the retained temporary checkout before retrying. A new run starts over and can incur new charges.

## Reading the numbers

Each line holds one pair. Source usage is shown separately. Savings compare **receiver turns only**, scratch minus Handoff, with percentages relative to scratch. Negative values mean Handoff used more. Only fully successful pairs qualify. Missing values and percentages with zero denominators are null. One pair per case cannot establish a speed or cost advantage.

- `agentMs` runs from the user event to turn end, excluding fixture setup, SDK work and grading. `transfer.setupMs` times local capture through prompt generation. There is no network transfer.
- The runner reads only the new turns through Carbon and their matching local `$CARBON_HOME/sessions/<id>.jsonl` logs (default `~/.carbon`). It prefers single-session per-model totals, adds cache reads and applicable writes to fresh input, and keeps output separate. Missing components leave that metric unknown. Prompt bytes are recorded separately. No token estimates are substituted.
- `costUsd` is Carbon's reported amount where available. Actual plan billing may differ. No price table is applied. The JSONL excludes transcript text, tool output, session IDs and paths. Simulated usage appears only in tests.

# A coding task across two machines and four turns

**30 of 30 transfers verified. All 10 final checkouts passed 8 independent checks each.** Median active turn time was 5m 12s. Each solution started zero new workers across six warm inspections.

[Launch chart](../launch/04-roundtrip.png) · [Editable SVG](../launch/04-roundtrip.svg) · [Raw results](results.jsonl)

| First model | Second model | Active time | Transfers verified | Independent checks | Node tests passed |
| --- | --- | ---: | ---: | ---: | ---: |
| GPT-6.3-Astra | Opus 5.6 | 6m 37s | 3/3 | 8/8 | 88 |
| Opus 5.6 | GPT-6.2-Sol | 6m 42s | 3/3 | 8/8 | 90 |
| GPT-6.3-Astra | Sonnet 5.6 | 4m 32s | 3/3 | 8/8 | 88 |
| GPT-6.2-Sol | Sonnet 5.6 | 3m 36s | 3/3 | 8/8 | 83 |
| Opus 5.6 | Sonnet 5.6 | 6m 20s | 3/3 | 8/8 | 92 |
| GPT-6.3-Astra | GPT-6.2-Sol | 4m 49s | 3/3 | 8/8 | 84 |
| GPT-6.3-Astra | GPT-6.3-Astra | 4m 50s | 3/3 | 8/8 | 84 |
| Opus 5.6 | Opus 5.6 | 5m 42s | 3/3 | 8/8 | 91 |
| Sonnet 5.6 | Sonnet 5.6 | 2m 43s | 3/3 | 8/8 | 83 |
| GPT-6.2-Sol | GPT-6.2-Sol | 5m 34s | 3/3 | 8/8 | 85 |

## Method

We took the worker reuse change from [Handoff PR #6](https://github.com/matthieu-pm/handoffSDK/pull/6) and started ten times at [the parent commit](https://github.com/matthieu-pm/handoffSDK/commit/114d21335310b7e3e51001fe94afd6914dcfc669). The repository had no closed GitHub issues. We used one part of a merged change with a measurable failure. After warming up, six sequential inspections started six more workers on that commit. The merged version started zero.

Each pair had one run. All four turns used high effort with fast mode off. A controller watched for file changes, stopped an active Carbon turn and checked for an interrupted turn end before starting the next one.

| Turn | Machine | Model | Work |
| --- | --- | --- | --- |
| 1 | Mac | First | Write a regression for repeated worker starts. |
| 2 | Mac | Second | Implement worker reuse in the TypeScript SDK and engine. |
| 3 | Boat Linux VM | Second | Compile and work on concurrent calls and error recovery. |
| 4 | Mac | First | Finish the implementation and tests. |

Every resume used a fresh Carbon session. For same-model pairs the first transition still used a new session. The controller used the original task brief, visible assistant messages and a short next step for each transfer. It omitted tool output, internal reasoning and machine-specific setup instructions. Agents resumed from the generated SDK prompt and the restored checkout. No provider session or in-memory execution state was migrated.

Handoff v0.1.2 handled capture, TLS transfer, restore and prompt generation. The first transfer ran over loopback. The other two used the SDK relay over a private Boat port forward. Both machines had a seed at the same commit, dependencies and the compiled v0.1.1 Blood WASM. Each transfer compared the archive SHA-256, Git HEAD and index tree, a digest of tracked and selected untracked paths and bytes, and the message count. The harness compared the context to the manifest on capture and decoded the generated prompt on restore.

## Reading the results

[results.jsonl](results.jsonl) records four turns, three transfers and one grade per pair. Carbon receipts supply effort and fast mode. Session logs verify model versions and turn timestamps. Active time sums the four intervals from user message to turn end. It excludes time between turns, including transfers, setup and external grading. Several pairs ran concurrently. One sample per pair on a single task cannot establish model rankings, general reliability or a speed advantage over starting fresh.

We compiled each final checkout and ran the same [independent grader](grade.mjs) outside it. The eight checks cover sequential results, worker reuse, rejected invalid calls, isolation of simultaneous results, recovery, task context, Git restore and natural Node exit. We also ran each checkout’s Node suite, including its new tests. The Linux-only filename test skips on macOS. Test counts vary because agents wrote different tests.

## Run notes

- The first Linux receive found a version mismatch between the transport SDK and the task WASM in the staging directory. We restored the v0.1.2 transport binary and verified its digest before resuming the same transfer.
- In Astra → Opus the Linux interruption landed during testing before another persistent edit. In Sol → Sonnet three temporary JSONL test fixtures remained. We excluded them from the selected files. We recovered both captures using their original stopped sessions. We also restarted the local relay controller with asynchronous waits so one long final turn could not delay other pairs.
- In Opus → Sonnet a generated test spun for over two minutes. We terminated that test subprocess. The agent revised the test in the same final turn.
- Some Linux commands required automatic permission review. The machines used different OS and harness configurations. The stopwatch includes time waiting for tools.

## Reproduction

The controller scripts are scoped to this task. Live runs consume provider usage and VM time. Use fresh private directories and one private Linux VM with both Carbon harnesses signed in. Verify the four model versions before running. The CLI aliases can change.

1. Build the v0.1.2 SDK here and put its package.json, dist and benchmark/roundtrip on Linux under ~/bench. Make an isolated Git clone named base at the parent commit on each side, without newer history. Install the pinned dependencies and build v0.1.1 inside each base. You can transfer the prebuilt v0.1.1 WASM into base/dist on Linux. Keep it separate from the transport SDK.
2. Set ROOT to the absolute local directory containing base, VM to the Boat ID and PORT to a free port. Forward that localhost port to the VM using the same port number in both places. Start the remote Carbon server. Use the same user for the remote controller.
3. For each pair number N from 1 to 10 run these commands from this repository. Log files and receipts stay in ROOT. A pending turn needs inspection before continuing.

```sh
node benchmark/roundtrip/local.mjs "$ROOT" "$N" 1
node benchmark/roundtrip/local.mjs "$ROOT" "$N" 2
node benchmark/roundtrip/cross.mjs "$ROOT" "$VM" "$PORT" "$N"
node benchmark/roundtrip/score.mjs "$ROOT" "$N"
```

4. Verify provider versions from the session records. Stop the forwarding process and VM. Run `node benchmark/roundtrip/score.mjs "$ROOT"` for JSONL. The local and remote timestamp sidecars used for the published run are optional.

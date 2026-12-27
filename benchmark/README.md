# What survives an interrupted coding session?

We stopped halfway through an HTTP retry fix. One change was committed locally, another was staged, and a third was still on disk in the same file. A new test was failing. The conversation explained why.

**Handoff preserved all five pieces in 21 of 21 local transfers.** With 2,000 tracked files and a 1 MiB binary edit, it took a median **0.37 seconds** to capture the task, send it over loopback TLS, restore a new checkout and generate the next agent’s prompt.

## What arrived

| Verified on the receiving side | Binary Git patch | Handoff |
| --- | ---: | ---: |
| Tracked file changes, including binary edits where present | 21/21 | 21/21 |
| Original local commit ID | 0/21 | 21/21 |
| Exact staged tree, separate from working edits | 0/21 | 21/21 |
| Selected untracked regression test | 0/21 | 21/21 |
| Goal, two messages and next step | 0/21 | 21/21 |

The baseline is one `git diff --binary origin/main` applied with `git apply` to a fresh clone. It brings over the combined tracked changes. Other Git workflows can carry more information. We provided no separate notes or files with the patch. Both methods left the unselected `.env` behind.

## How long it took

| Base files | Extra binary edit | Archive bytes | Capture | TLS | Restore | Prompt | Total median | Total range |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 3 | None | 2,401 | 42 ms | 9 ms | 27 ms | <1 ms | **78 ms** | 74–84 ms |
| 250 | 128 KiB | 177,366 | 62 ms | 9 ms | 61 ms | <1 ms | **134 ms** | 126–153 ms |
| 2,000 | 1 MiB | 1,401,078 | 204 ms | 18 ms | 155 ms | 3 ms | **375 ms** | 292–429 ms |

Seven measured runs per size after one warm-up each, zero failures. Stage medians are independent. The original pipeline took medians of 702, 810 and 1,201 ms on the same machine, measured between two runs of this version. Small tasks now wait mostly on starting Git processes. With 2,000 files, writing the new checkout and rehashing it to verify the result take the most time.

Capture skips rehashing a file only when its size, inode, modification time and change time match Git's index to the nanosecond, and no attribute or line-ending setting could convert it. Windows, Git before 2.41 and repositories with conversion attributes rehash every tracked file, which takes longer.

These are generated repositories on one Apple M5 running macOS 26.6.2, Node 24.22.2, Git 2.54.0, Blood 0.0.19 and OpenSSL 4.1.0. Trials use new directories, alternate size order and move one task at a time. The receiver already has the shared base. The clock includes certificate creation and receipt validation. It excludes fixture setup, external checks, human approval and model time. Internet latency, large Git histories and real user transcripts are outside this test.

## Can another agent finish?

Each pair tackled the same three-file task twice in separate Carbon sessions. Both received the full specification. One started from the base commit. The other received the SDK-restored checkout and generated prompt, including a hint about date parsing. The prior dialogue is scripted. The agents made real edits. The [20 checks](grade.mjs) ran outside the task checkout.

The base passed 6/20 checks before editing. Both the Git patch and Handoff started at 17/20 because they contained the same partial implementation. We ran live agents on the base and Handoff conditions only.

Turn time runs from the user message to the end of the turn in Carbon. It excludes preparing the checkout and grading. Carbon launched each agent after local setup. The SDK generated the Handoff prompt and restored the checkout.

### High effort

We ran five pairs per model. Each provider ran one session at a time, with Claude Code and Codex running alongside each other. Each model alternated which condition went first. Across all models, each condition went first ten times.

**All 40 runs passed all 20 checks.** Handoff finished sooner in 13 of 20 pairs, including every Opus and Sonnet pair. Starting from scratch was quicker in seven of the ten Codex pairs.

| Model | Scratch median (range) | Handoff median (range) | Median paired difference | Handoff sooner |
| --- | ---: | ---: | ---: | ---: |
| Opus 5.6 | 21.31 s (17.69–141.08) | 17.68 s (16.27–18.30) | 3.01 s sooner | 5/5 |
| GPT-6.3-Astra | 27.50 s (25.63–31.67) | 27.83 s (27.13–31.15) | 0.59 s later | 2/5 |
| Sonnet 5.6 | 18.46 s (17.53–28.80) | 16.88 s (16.40–17.26) | 1.74 s sooner | 5/5 |
| GPT-6.2-Sol | 33.70 s (23.21–43.90) | 41.99 s (28.45–48.56) | 4.66 s later | 1/5 |

We subtracted Handoff time from scratch time within each pair, then took the median. One Opus scratch run took 141.08 seconds after a shell command waited for input. We kept it. Excluding that pair reduces the Opus median advantage from 3.01 to 2.24 seconds.

These results describe one synthetic coding task. Both conditions reached the same final score. Five pairs per model and variable turn times leave a general speed advantage inconclusive. The comparison measures the combined effect of saved work and context. It cannot isolate the value of the conversation alone.

Run `node benchmark/summarize.mjs` to recompute the table from the [40 high-effort runs](high.jsonl) without starting agents. We verified each run’s configuration, distinct checkout, task brief and timestamps against Carbon’s records.

### Medium effort

**All ten agents finished at 20/20.** The restored agent finished sooner in all five pairs, with a median paired difference of 2.65 seconds. One Grok pair accounts for 83% of the total difference. With one task, five pairs and variable provider latency, a general speed advantage is inconclusive.

| Pair | Agent and model | First run | Base | Handoff |
| ---: | --- | --- | ---: | ---: |
| 1 | Codex · GPT-6.3-Astra | Base | 21.36 s | 14.93 s |
| 2 | Claude Code · Opus 5 | Handoff | 23.06 s | 22.40 s |
| 3 | Grok 4.7 | Base | 97.81 s | 41.42 s |
| 4 | Codex · GPT-6.3-Astra | Handoff | 19.26 s | 17.84 s |
| 5 | Claude Code · Opus 5 | Base | 28.44 s | 25.80 s |

The first run was recovered from its completed session after fixing the runner’s receipt parsing. All ten [recorded durations](agents.jsonl) were checked against the session timestamps.

## Switching models and machines mid-turn

We interrupted a worker reuse fix three times per run, moving from a Mac to a Linux VM and back. [All 30 transfers matched and all 10 final checkouts passed eight independent checks](roundtrip/README.md). Each pair ran once. The [launch charts](launch/) include the transfer, timing and agent results.

## Larger continuation cases

The [continuation benchmark](continuation/README.md) compares a restored task with starting from a clean clone on two SDK regressions. Run `pnpm bench:continuation` offline to verify grading and replay. Optional paid Carbon runs report quality, turn time, input and output tokens, cost where available, and paired savings.

## Reproduce

From the repository root, follow the [toolchain setup](../README.md#try-it-locally), then run either command.

```sh
pnpm bench
pnpm bench --json > local-results.json
```

The [local samples](results.json) include every measured stage and preservation check. The benchmark uses temporary directories and a local listener. It needs no model access.

**Optional live evaluations consume plan usage or provider credits.** Run inside a Carbon project with the relevant harnesses configured. Sessions use the current Carbon permissions. The runner grades the generated module in a separate Node process with restricted permissions.

To reproduce the high-effort run, build once and run the two commands concurrently. Each starts 20 sessions. The runner checks Carbon’s model labels before launching because the Claude aliases can change.

```sh
pnpm build
node benchmark/agents.mjs --run-high claude_code > claude.jsonl &
node benchmark/agents.mjs --run-high codex > codex.jsonl &
wait
node benchmark/summarize.mjs claude.jsonl codex.jsonl
```

For the original medium-effort comparison, the following command runs ten sessions sequentially using Codex, Claude Code and Grok.

```sh
pnpm bench:agents --run > local-agents.jsonl
```

Each line records the model, starting score, final result and turn duration. A timeout or unanswered question stops that runner and leaves the active checkout in place. If interrupted, check the last session and its output before appending the remaining trials. For example, `node benchmark/agents.mjs --run-high codex 7 >> codex.jsonl` resumes at trial 7 of 20 for Codex. Use `pnpm bench:agents --run N` for the medium-effort run, where N is the next trial from 1 to 10.

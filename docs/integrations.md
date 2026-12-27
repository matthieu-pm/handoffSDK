# Handoff integrations

With `handoff` on PATH, run from the project root. Installing the npm package alone leaves agent directories untouched. Choose one or more targets.

```sh
handoff integrate carbon --dry-run
handoff integrate codex
handoff integrate carbon claude
handoff integrate claude --scope user
```

| Target | Files relative to scope | Example in the agent |
| --- | --- | --- |
| `codex` | `.agents/skills/handoff/SKILL.md` and `.agents/skills/handoff/agents/openai.yaml` | `$handoff capture` |
| `carbon` | Same skill, installed once | Start a Carbon **Codex** message with `/handoff capture` |
| `claude` | `.claude/commands/handoff.md` | `/handoff capture` in Claude Code |

[Codex](https://developers.openai.com/codex/skills/) and Carbon with Codex discover the same skill. Carbon resolves a leading slash through the selected agent's command list. For Carbon with Claude Code, install `claude`. Other agents that scan `.agents/skills` can also see the files and may ignore Codex's explicit invocation policy. [Claude Code](https://code.claude.com/docs/en/skills) still supports command files and gives a same-named skill precedence. Restart the host if the entry is missing.

Carbon behavior was checked against Carbon desktop source at `bb2637d9d`, in `apps/desktop/src-tauri/src/skills.rs` and `harness/codex/commands.rs`.

## Scope and updates

- `--scope project` (default) writes under the current directory. Choose the checkout where the agent runs. Commit the files only if you intend to share them.
- `--scope user` explicitly selects your home directory for all projects. The installer refuses project scope at home and user-scoped Claude installs with a custom `CLAUDE_CONFIG_DIR`. It also refuses project installs that would write into that configured user directory.
- `--dry-run` checks destinations without writing. The installer checks all targets first, rejects symlinks below the chosen root and leaves identical files unchanged. It never replaces conflicting files. After an interrupted install, review the listed paths and rerun. To update or remove, back up edits and remove only the listed files you installed. Removing the shared skill affects both Codex and Carbon.

## Use

Replace `capture` with `inspect`, `send`, `receive`, `resume` or `return` and supply non-secret details. These are instructions for an agent. The host still controls tool permissions.

Capture uses `--brief`, which can retain sensitive excerpts. Review the local prompt, commits and files before approving a transfer. Keep the original archive for return. Run send and receive in private terminals so the pairing code stays out of chat. Inspect incoming archives and approve the destination and agent before resume. Preview returned changes with `handoff apply RESULT.handoff --original TASK.handoff --check` before confirming an apply.

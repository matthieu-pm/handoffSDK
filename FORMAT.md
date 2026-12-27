# Handoff file formats v1–v3

The extension is .handoff. A regular UTF-8 JSON file has two fields in this order.

- `sha256` is the lowercase 64-digit SHA-256 checksum of the canonical JSON encoding of `data`.
- `data` contains `manifest`, `pack` and `review`, in that order. Readers also accept v1 archives, which omit `review` from the payload and checksum. A nonempty background task list uses v3. Without it, writers emit v2. Older clients reject versions they do not recognize.

The engine uses Blood 0.0.19 std.json.encode on the typed payload in [format.blood](engine/format.blood). Use compact JSON in declaration order, with no trailing newline in the checksum input. Checksum verification covers the decoded fields. Unknown fields have no semantics. The checksum is unkeyed. Use an authenticated channel to establish provenance.

## Manifest

| Field | Contents |
| --- | --- |
| version | Integer 1, 2 or 3 |
| repo | Ordered object with base, head, index and work |
| context | Ordered object with goal, messages, next and services |
| background | v3 only, array of restart instructions after context |

The four repository fields are lowercase 40-digit Git object IDs. Base is the shared ancestor commit. Head is the source commit. Index and work are Git trees representing staged and working files. The context fields are a nonempty goal string, an ordered array of messages with role and text, a next-step string and an array of requested service names. Roles are user and assistant. Service names contain 1–48 lowercase ASCII letters, digits or hyphens. No service name grants access.

## Background tasks

Version 3 adds a checksum-covered array of 1–32 entries, at most 64 KiB encoded. Each entry contains `name`, `cwd`, `kind` and `args` in that order. The CLI and SDK map a command array to kind `command` with that array as args. Agent briefs become kind `codex` or `claude` with the brief as the sole argument. The working directory is relative to the checkout and defaults to `.`. A task definition grants no permission to run it.

## Git payload

Pack is standard padded Base64 of a Git pack produced by pack-objects with revisions HEAD, index tree, work tree and exclusions for both the base commit and its tree. The sender copies the index to a private scratch directory to snapshot staged content, tracked working changes and selected additional files. New objects go to a scratch object store that is deleted afterwards, so capture never writes to the source index or object store. It checks the three states again before writing.

Restore creates an exclusive new directory, initializes an empty repository without templates, copies the base and its history from a local seed while rehashing every object, checks the pack with index-pack --strict and verifies ancestry. It sets detached HEAD, checks out work, then loads index without updating files. It rechecks the IDs, rehashes every checked-out file against work and removes the newly created destination if restoration fails. Restored Git objects are not flushed to disk individually, so keep the archive until the system has written them. Create a branch before further development if desired. No remote, other branches, stashes, hooks or repository settings are imported.

## Review

The v2 and v3 review object has four strings in order. `commits` holds Git short IDs and subjects separated by newlines. `committed`, `staged` and `working` are NUL-delimited status and path pairs from Git diff with rename detection disabled. They compare base to HEAD, HEAD to index and index to working tree respectively. The checksum covers this sender-provided summary. Trust the sender and verify the actual restored code before running it.

## Limits

All versions target ordinary SHA-1 Git repositories. Use a settled checkout without merges, submodules, sparse checkouts, LFS or custom filters. Export explicitly selected regular untracked files. Git file modes and contents travel. Extended attributes, empty directories, ignored untracked files and index flags do not.

Context is limited to 512 KiB, native transcript input to 32 MiB (the CLI streams longer logs), compressed pack to 16 MiB and archive to 24 MiB. Compressed size does not bound expanded size. Treat archives and seed repositories as trusted input. Use a separate grant over a private channel for live access. A grant is never part of this format.

## Return trips

A return uses an ordinary v2 archive. Its base is the outbound HEAD. Its goal is the literal string `Return of handoff ` followed by the outbound archive's verified SHA-256 field. Its messages and services are empty. The next step can carry a new summary. Keep both archives to apply the difference between their verified working trees. The return's review, like any v2 review, describes changes relative to Git states within that archive.

## Optional envelopes

The [delta format](docs/incremental.md) reconstructs the exact bytes of an archive using a previous archive. The [sealed format](docs/protect.md) encrypts either an archive or a delta and can include a sender signature. These envelopes are separate from archive versions 1–3. Both can travel over [reliable transfers](docs/reliable.md) or the default transport between updated peers.

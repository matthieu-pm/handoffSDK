# Handoff file format v1

The extension is .handoff. A regular UTF-8 JSON file has two fields in this order.

- `sha256` is the lowercase 64-digit SHA-256 checksum of the canonical JSON encoding of `data`.
- `data` contains `manifest` and `pack`, in that order.

The engine uses Blood 0.0.19 std.json.encode on the typed payload in [format.blood](engine/format.blood). Use compact JSON in declaration order, with no trailing newline in the checksum input. Checksum verification covers the decoded fields. Unknown fields have no semantics. The checksum is unkeyed. Use an authenticated channel to establish provenance.

## Manifest

| Field | Contents |
| --- | --- |
| version | Integer 1 |
| repo | Ordered object with base, head, index and work |
| context | Ordered object with goal, messages, next and services |

The four repository fields are lowercase 40-digit Git object IDs. Base is the shared ancestor commit. Head is the source commit. Index and work are Git trees representing staged and working files. The context fields are a nonempty goal string, an ordered array of messages with role and text, a next-step string and an array of requested service names. Roles are user and assistant. Service names contain 1–48 lowercase ASCII letters, digits or hyphens. No service name grants access.

## Git payload

Pack is standard padded Base64 of a Git pack produced by pack-objects with revisions HEAD, index tree, work tree and the excluded base commit. The sender reads staged content and builds a temporary index for tracked working changes and selected additional files. It checks the three states again before writing. Git may retain unreachable snapshot objects locally.

Restore creates an exclusive new directory, initializes an empty repository without templates, fetches the base from a local seed, checks the pack with index-pack --strict and verifies ancestry. It sets detached HEAD, checks out work, then loads index without updating files. It rechecks the IDs and removes the newly created destination if restoration fails. Create a branch before further development if desired. No remote, other branches, stashes, hooks or repository settings are imported.

## Limits

Version 1 targets ordinary SHA-1 Git repositories. Use a settled checkout without merges, submodules, sparse checkouts, LFS or custom filters. Export explicitly selected regular untracked files. Git file modes and contents travel. Extended attributes, empty directories, ignored untracked files and index flags do not.

Context is limited to 512 KiB, transcript input to 32 MiB, compressed pack to 16 MiB and archive to 24 MiB. Compressed size does not bound expanded size. Treat archives and seed repositories as trusted input. Use a separate grant over a private channel for live access. A grant is never part of this format.

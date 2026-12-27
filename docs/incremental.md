# Incremental handoffs

Use a delta when both sides have the exact same prior `.handoff` file. Keep that file. A fresh capture of the same checkout can have different bytes.

On the sending side, create a normal archive with `capture` or `return`, then make the delta.

```sh
handoff capture new.handoff --context task.json
handoff delta new.handoff --previous prior.handoff --output changes.delta.handoff
```

Transfer only `changes.delta.handoff` over a private, authenticated channel. With a delta-aware sender and receiver, use `handoff send changes.delta.handoff` and `handoff receive --output changes.delta.handoff` with a fresh pairing code. Expand before using the archive.

```sh
handoff expand changes.delta.handoff --previous prior.handoff --output new.handoff
handoff inspect new.handoff
```

For a return trip, use the outbound archive as both `return --original` and `delta --previous`. After expansion, use `apply` as usual. Both commands require a new output path and create private files.

## SDK

```js
import { delta, expand } from "@carbonhq_/handoff-sdk"

await delta("new.handoff", { previous: "prior.handoff", output: "changes.delta.handoff" })
// On the recipient
await expand("changes.delta.handoff", { previous: "prior.handoff", output: "new.handoff" })
```

`isDelta(bytes)` recognizes the magic prefix. `validateDelta(bytes)` throws on malformed envelopes, including excess data, without requiring the previous file. Only expansion can verify the basis and reconstructed archive. Use trusted captures. Checksums do not authenticate the sender. Deltas may contain sensitive code or conversation and must be protected like full archives. Grants and pairing codes stay separate.

## Format and limits

Version 1 compares canonical v1–v3 archives with the Base64 pack replaced by its raw bytes. This keeps shifted binary regions reusable. The encoder references matching ranges in the prior archive and writes unmatched current bytes literally. Repacking or extensive edits can make a delta as large as a full archive.

The 88-byte header contains `HDELTA\0`, a one-byte version, four big-endian uint32 values (prior and current sizes in this binary representation, current pack offset and length), then the two SHA-256 digests of the original archive files in the same order. A single raw DEFLATE stream follows. The final 32 bytes are SHA-256 of the header and compressed stream.

Each instruction begins with a signed big-endian int32. A positive length precedes literal bytes. A negative length copies that many bytes from the prior archive at the following big-endian uint32 offset. Copies span at least 32 bytes. Zero lengths and adjacent literals are invalid. Instructions inflate to at most the current binary size plus four bytes. Encoded deltas and canonical archives are limited to 24 MiB each, Git packs to 16 MiB. Expansion checks the exact output digest, canonical archive, metadata and pack checksum. Full Git object verification remains part of restore.

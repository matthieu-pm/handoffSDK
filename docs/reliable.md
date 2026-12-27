# Reliable transfers

Use an updated sender and receiver. Choose one sender command and share its one-use code privately. Paste it at the receiver prompt to keep it out of shell history.

```sh
handoff send task.handoff --reliable --host 192.168.1.20
handoff send task.handoff --reliable --relay relay.example.org:7766
```

```sh
handoff receive --output task.handoff
```

The sender writes the code once to stdout. Progress and confirmation go to stderr. Keep both processes running. The receiver detects `handoff2` and `handoff-relay2` automatically. The relay protocol is unchanged. Omit `--reliable` for v1 peers. V1 supports progress but has no resume or delivery receipt.

## SDK

Pass `{ reliable: true, onProgress }` to `send` and optionally `{ onProgress }` as the third argument to `receive`. The callback receives a `TransferProgress` with `direction`, `phase`, `bytes` and optional `total`. Phases are `transferring`, `retrying`, `resuming`, `verifying`, `published` and `confirmed`. A resume reports the verified offset, which may be lower than the sender's previous write count.

After `await live.closed`, check `live.confirmed` for a reliable delivery receipt. `live.claimed` only indicates authentication. The receiver sends its receipt after validating the archive and exclusively publishing a private file (0600 on Unix, restricted ACL on Windows). This records the receiver's acknowledgement. It cannot prove a peer is honest or that a workspace was restored. If confirmation is lost, check for the file before starting over. Existing files are never replaced.

## Recovery limits

- Each connection checks the TLS 1.3 certificate pin. An HMAC authenticates the receiver's random resume secret, byte offset and SHA-256 prefix digest. Only the original receiver can resume. The sender checks the prefix against its immutable snapshot. The receiver checks the full size and SHA-256 before normal archive validation. Grants remain separate.
- Partial bytes and resume credentials live only in memory. An interruption can trigger up to four retries within 60 seconds. The sender also enforces its original `--seconds` expiry, a 60-second window after the claim and at most eight relay registrations. A restart or exhausted retries require a new pairing.
- Full archives and deltas are limited to 24 MiB, plus up to 122 bytes for an optional sealed envelope. A receipt for a sealed file confirms framing and delivery. A delta receipt covers its checksum and instruction validation. Use `unseal` to authenticate encrypted contents and `expand` to validate the reconstructed archive. The relay sees room and traffic metadata and can interrupt service.

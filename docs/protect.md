# Protect a handoff at rest

Seal a canonical handoff or [delta](incremental.md) of up to 24 MiB. For a sealed delta, unseal before expanding with the exact previous archive. Keep grants separate. Sealing leaves the original plaintext in place, so manage that file and its backups separately.

```sh
handoff seal task.handoff --output task.sealed
handoff unseal task.sealed --output restored.handoff
```

Use a long, unique passphrase and share it separately. The terminal hides input and asks twice when sealing. There is no recovery option. For automation, add `--passphrase-file PATH` to either command. Use one nonempty UTF-8 line of at most 1024 bytes. One final LF or CRLF is removed. Spaces are preserved. Never put secrets in arguments.

## Authenticate the sender

Generate a local Ed25519 key pair once, outside your checkout. Keep the unencrypted private key local. Give recipients the companion `.pub` file over a trusted channel.

```sh
handoff keygen --output sender.key
handoff seal task.handoff --output signed.sealed --sign sender.key
handoff verify signed.sealed --verify sender.key.pub
handoff unseal signed.sealed --output verified.handoff --verify sender.key.pub
```

`verify` checks the sender signature without a passphrase or decryption. It cannot validate the contents. Signed handoffs require a trusted public key even if already verified. Always use `--verify` when you expect a specific sender. This rejects unsigned handoffs, which anyone with the passphrase could create.

Inputs must be regular files. Use private directories. On POSIX, your private key and passphrase file must be owned by you and inaccessible to group and others (mode 0600). Outputs use mode 0600 or private Windows ACLs and require a filesystem supporting hard links. Existing files are never replaced. Handoff authenticates and validates the archive in memory before writing plaintext. Review the code before running it.

## SDK

```js
import { keygen, seal, unseal, verifySignature } from "@carbonhq_/handoff-sdk"

// Obtain passphrase (string or Buffer) from a trusted secret source.
await keygen("sender.key")
await seal("task.handoff", "task.sealed", { passphrase, sign: "sender.key" })
await verifySignature("task.sealed", "sender.key.pub")
await unseal("task.sealed", "out.handoff", { passphrase, verify: "sender.key.pub" })
```

Omit `sign` and `verify` for unsigned encryption. Verification failures reject the promise.

## Envelope v1

The 42-byte authenticated header contains ASCII `HNDSEAL!`, version byte 1, signature flag byte 0 or 1, a big-endian uint32 plaintext length, 16 random salt bytes and a 12-byte random nonce. Length and signature presence are visible. No filenames or public keys are embedded.

[Node crypto](https://nodejs.org/api/crypto.html) derives 32 bytes with scrypt (N = 131072, r = 8, p = 1, maxmem = 160 MiB). AES-256-GCM uses the full header as associated data. Ciphertext is followed by a 16-byte tag and, if signed, a 64-byte Ed25519 signature over header, ciphertext and tag. Trailing bytes are rejected. Overhead is 58 bytes unsigned or 122 signed, for a maximum of 25,165,946 bytes.

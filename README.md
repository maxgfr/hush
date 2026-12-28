# hush

**Talk without leaving a trace.** Create a link, send it, talk. Everything is end-to-end encrypted with hybrid post-quantum cryptography ([pqbox](https://github.com/maxgfr/pqbox), suite `pqbox-max`), there is no account and no server, and when you end the conversation every key is erased.

[![Demo: two friends plan a surprise party in a private conversation opened with a link, check five emojis, share a picture, then end it and everything is erased](docs/demo.webp)](https://hush.maxgfr.fr/)

**→ [hush.maxgfr.fr](https://hush.maxgfr.fr/)** · installable as an app (PWA) · CLI: `brew install maxgfr/tap/hush`

## How it works

1. **You create a link.** It holds a random 256-bit secret in its `#fragment`, which browsers never send to any server. It expires (10 min to 7 days), a one-to-one link works only once, and it can also require a passphrase that you give another way.
2. **The other person opens it.** The two devices find each other through public Nostr relays and WebTorrent trackers, or through QR codes with no network at all. Those only ever see a topic that changes daily and ciphertext.
3. **A post-quantum handshake runs.** It uses a hybrid key exchange, ML-KEM-1024 + ECDH P-384, keyed by the link, and everything after it, including your IP addresses, is encrypted. You compare 5 emojis: if they match, nobody is sitting between you.
4. **You talk.** Messages go peer to peer over WebRTC, or are relayed (still end-to-end encrypted) when no direct path exists. They travel in a ratchet:
   - a new key for every message, and the keys of the past erased every 5 minutes (forward secrecy);
   - a fresh post-quantum key exchange every 5 minutes (post-compromise security);
   - every message padded so its length leaks almost nothing.
5. **You end it.** Both sides erase the keys and the messages. The PWA keeps only a tab-local conversation route and a private, short-lived resumption link for accidental reloads; it does not save chat messages, files or passphrases to that storage. The route and its capability are removed when the conversation ends.

| | |
|---|---|
| One-to-one links | The first person to open the link takes it. A latecomer is told "link already used", which reveals an interception. |
| Accidental reload | The same browser tab can reconnect to an open peer using a new encrypted session; the address bar holds a local route, not a shareable invite. It does not restore past messages on the reloaded side. |
| Group links | A full mesh of pairwise post-quantum sessions, up to 16 people. The room can be locked. |
| Named rooms | A group under an ID you choose, easy to say aloud: `max-team`. The ID only leads to the room. To enter, someone inside accepts you, or you know the room's passphrase. It is open as long as someone is in it. An ID can also serve to send files and folders: whoever enters is offered them, directly from your device, as long as your page or CLI is open. Web app and CLI only: the phone apps do not support rooms yet. |
| Files | Up to 4 GB, files and folders, sent peer to peer and checked with SHA-256. Without a direct path they come through a sealed copy. |
| Drops | Send files by link, like a transfer service: peer to peer while you are both online, otherwise from a sealed copy on public blob servers that only ever see ciphertext. One-time or not, with a passphrase, or sealed to contacts or yourself so the link holds no key. |
| Disappearing messages | A timer from 30 s to 1 week, enforced on both sides. |
| Identifier, no sign-up | `hush1…` is computed on your device from your public signing key (ML-DSA-87 + ECDSA P-384), so nobody can impersonate it. |
| Contacts (opt-in) | Reconnect later without a new link. Saved contacts are kept in an encrypted vault (Argon2id + XChaCha20-Poly1305) that only your passphrase opens. |
| Requests by identifier (opt-in) | Someone who knows your identifier can ask to talk, with a proof of work against spam, and only once you accept. |
| Encrypted backups | One file with your identifier, contacts and any history you chose to keep. The CLI reads the same format. |
| Sync between your browsers (opt-in) | Your identifier and contacts, never messages, sealed with pqbox by [localkeep](https://github.com/maxgfr/localkeep) before they go to a storage of your own (a private GitHub, GitLab or Codeberg repository, S3, WebDAV, a folder). Set up from the contacts screen; the phones and the CLI use backup files. |
| Offline | Swap the handshake as QR codes on a shared Wi-Fi or hotspot, with no Internet at all. |

The protocol (handshakes, ratchet, envelopes, vault, backups, drops) is a single Rust crate, and every cryptographic primitive in it comes from [pqbox](https://github.com/maxgfr/pqbox). It is compiled to WebAssembly for the web app. Natively, it powers the engine shared by the CLI and the Android and iOS apps, which also talk over Bluetooth and Wi-Fi with no network at all. See [PROTOCOL.md](PROTOCOL.md) for every byte and [SECURITY.md](SECURITY.md) for what is protected and what is not.

File sharing uses a direct connection when available. Keep the sender's page open until
delivery or until the app confirms that the encrypted copy is ready. A storage
outage falls back to a direct-only link, explicitly marked as such; without a
direct connection or an available sealed copy a download cannot proceed. Public
storage is best-effort, not a guarantee of availability until expiration.

## Cryptography

Every primitive comes from [pqbox](https://github.com/maxgfr/pqbox) (`pqbox` 1.x on crates.io), with its strongest default suite, `pqbox-max`. There is one suite and nothing is negotiated.

| Purpose | Algorithm | Strength |
|---|---|---|
| Key exchange (handshakes, rekeys, drops sealed to contacts) | Hybrid KEM: ML-KEM-1024 (FIPS 203) + ECDH P-384 | NIST category 5 for ML-KEM-1024. Safe as long as either half holds. |
| Signatures (identities, contact cards, signed drops) | Composite ML-DSA-87 (FIPS 204) **and** ECDSA P-384, both required | Category 5 for ML-DSA-87. |
| Encryption | XChaCha20-Poly1305 | 256-bit keys. |
| Key derivation | HKDF-SHA-256, HMAC-SHA-256; Argon2id (64 MiB, 3 passes) for passphrases | |
| Verification | 5-emoji SAS from committed nonces | 2⁻³⁰ per attempt. |

That is much stronger than RSA, which a quantum computer breaks outright. It still is not "uncrackable": [SECURITY.md](SECURITY.md) lists the limits honestly. The layers underneath hush's own encryption are not post-quantum and are not relied on: WebRTC's DTLS, TLS to relays and blob servers, and the throwaway secp256k1 signatures the Nostr and Blossom protocols require. They only ever carry hush's ciphertext.

## CLI

```bash
brew install maxgfr/tap/hush
hush chat                                   # prints a link (and a QR code), then chat in the terminal
hush chat 'https://hush.maxgfr.fr/#3.s.…'
hush room max-team                          # open a room under an ID, and let each person in
hush room max-team --passphrase             # or: whoever knows the passphrase enters (it is asked for)
hush chat max-team                          # join a room by its ID (or its link)
hush send photos/ --room max-team           # offer files to whoever enters, until Ctrl-C; nothing stored
hush receive max-team --out ~/Downloads     # ask to enter; asks you before it saves someone's files
hush send report.pdf photos/                # prints a link: peer to peer now, a sealed copy for later
hush send film.mkv --p2p-only               # nothing stored: the link works while this runs
hush send contrat.pdf --to Alice --identity hush-backup.hush   # sealed to a contact, signed by you
hush receive 'https://hush.maxgfr.fr/#3.d.…' --out ~/Downloads
hush drop rm 'https://hush.maxgfr.fr/#3.d.…'           # delete the sealed copy
hush backup inspect hush-backup.hush        # read a backup made by the web app
hush new --group --expires 1440             # just print a link
```

In a chat:
- `/ok` and `/no` confirm or reject the emojis. When several people are there, say whose: `/ok 2`, with the number given when they came in.
- `/file PATH` sends a file.
- `/get ID` downloads one.
- `/code CODE` pastes an offline code.
- `/accept N` and `/refuse N` answer someone who asks to enter the room.
- `/quit` ends the conversation and erases the keys.

Useful flags:
- `--passphrase` (or `HUSH_PASSPHRASE`) for links that need one.
- `--ttl SECONDS` for disappearing messages.
- `--relay-only --turn URL` to hide your IP address.
- `--server HOST` (or `HUSH_BLOSSOM`) for the blob servers of sealed copies, `--no-servers` for none.
- `--yes` makes `hush receive` save what anyone in a room offers without asking, for scripts. It is needed without a terminal in a room entered by approval, and has no effect elsewhere. In a room, `hush receive` ends once everyone whose files you take has offered them all and they arrived. It exits with 1 if some did not, or if their sender could not read some, and with 7 if you accept no one's files (`hush receive --help` lists the codes).
- `--once` deletes a drop after its first download (it otherwise stays until it expires); `--expires MINUTES` (10 to 10080).
- `--offline` to swap QR codes with no network.

## Phones

The Android and iOS apps open the same links, groups, contacts and backups as the web app. They do not support named rooms yet, and refuse their links. Nearby, they also find each other over Bluetooth LE or Wi-Fi, with no network at all. See [docs/MOBILE.md](docs/MOBILE.md) for how they work, how to build and install them, and the two-phone test checklist.

## Development

```bash
# Rust workspace: core, CLI, WebAssembly and mobile bindings
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings

# Web app (Bun, Preact): needs the wasm-bindgen CLI matching Cargo.lock
cargo install wasm-bindgen-cli --version 0.2.128 --locked
cd web
bun install
bun run wasm           # builds the Rust core to src/core/pkg
bun run dev            # http://localhost:5173 with a local relay and tracker
bun run test           # unit tests
bun run test:e2e       # Playwright: browsers, phones, CLI and engine interop
                       # (first: cargo build -p hush-cli && cargo build -p hush-app --example peer)
```

```
crates/hush-core    the protocol over pqbox: handshakes, ratchet, envelopes, identities, vault, backups, drops, framing
crates/hush-wasm    WebAssembly bindings for the web app
crates/hush-app     the engine shared by the CLI and the phones: conversations, contacts, vault, every transport
crates/hush-cli     the `hush` command
crates/hush-ffi     UniFFI bindings (Kotlin, Swift) of the engine for the phones: see docs/MOBILE.md
mobile/             the Android (Compose) and iOS (SwiftUI) apps and their build scripts
web/                the web app: signaling, WebRTC, UI, service worker
```

## License

MIT

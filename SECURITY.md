# Security

hush is built for one thing: two (or a few) people exchanging messages and files so that nobody else can read them, now or later, and so that nothing is left once the conversation ends. This page says what that holds against, and where it stops.

Report vulnerabilities privately through [GitHub security advisories](https://github.com/maxgfr/hush/security/advisories/new).

## Cryptography

Every primitive comes from [pqbox](https://github.com/maxgfr/pqbox), suite `pqbox-max`: hybrid ML-KEM-1024 + ECDH P-384 key exchange and sealed boxes, composite ML-DSA-87 + ECDSA P-384 signatures, XChaCha20-Poly1305, HKDF-SHA-256, HMAC-SHA-256 and SHA-256. Passphrases go through pqbox's Argon2id key derivation. A hybrid holds as long as either half holds: the post-quantum half against a quantum computer, P-384 if a flaw is found in the lattice schemes. There is one suite, nothing is negotiated, and pqbox refuses keys and ciphertexts of any other suite.

What is **not** post-quantum, and not relied on: WebRTC's DTLS, TLS to relays and blob servers, and the BIP-340 Schnorr signatures over secp256k1 that Nostr and Blossom require (made with throwaway keys, on envelopes and blobs that are already encrypted). The web app also keeps the TURN password under a non-extractable WebCrypto AES-GCM key (see Limits): a store for a credential, not part of the end-to-end encryption.

## Keys

| Key | Where it comes from | Where it lives | Lifetime |
|---|---|---|---|
| Link secret (256 bits) | Random, in the link's `#fragment` | The link, until it expires | 10 min – 7 days |
| Link passphrase (optional) | You, through another channel | Mixed into the handshake key with Argon2id (64 MiB, 3 passes) | |
| Handshake keys | Fresh hybrid ML-KEM-1024 + ECDH P-384 keys (pqbox-max) | Memory | One handshake |
| Session root and chains | The handshake | Memory | Rekeyed every 5 min or 1000 messages; erased on "End" |
| Identity seed (optional) | Random, on your device; the ML-DSA-87 + ECDSA P-384 signing key and the weekly ML-KEM-1024 + P-384 prekeys derive from it | The encrypted vault | Until you delete it |
| Vault key | Random, wrapped by Argon2id(passphrase) | IndexedDB (web) | Until you erase the vault |

## Layers

1. **The link.** It is a 256-bit secret in the URL fragment, which browsers never send to the web server. Every bootstrap key derives from it: the rendezvous topic (rotating daily), the envelope key and the handshake pre-shared key. With a passphrase, the handshake key also needs the passphrase. The topic does not, so a wrong passphrase fails visibly.
2. **Signaling envelopes.** Messages to the relays are sealed with XChaCha20-Poly1305 under the link key and bound to the topic. Sender, recipient, type, time and length (padded) are all inside, and stale or replayed envelopes are dropped.
3. **The handshake** (`NNpsk0 + pqbox-max`, three messages).
   - The joiner's first message proves it holds the link (and passphrase).
   - The creator encapsulates to the joiner's fresh ML-KEM-1024 + P-384 key.
   - The WebRTC offer and answer (which carry IP addresses) only travel in messages 2 and 3, encrypted under the post-quantum handshake key.
   - Each side commits to a random nonce before seeing the other's, and the code only covers what was fixed before either nonce was revealed. An attacker in the middle therefore cannot grind the 5-emoji code (30 bits): it gets one try.
   - Every first message gets its own key (Noise's `psk` rule), even when many people open the same link.
4. **The session.**
   - **Per message:** each direction and lane has a KDF chain. Every message key is used once and forgotten. The root the chains start from stays in memory until the next rekey, so forward secrecy works by epoch: someone who takes a device's memory can open the recorded messages of the current epoch (5 minutes or 1000 messages, longer while the other side does not answer a rekey), not those of earlier ones.
   - **Every 5 minutes or 1000 messages:** a fresh ML-KEM-1024 + P-384 exchange moves the session to a new root and erases the old one. This is post-compromise security, against quantum adversaries too, as long as the attacker only listens after the theft: one who also stands in the middle can keep up.
   - **Every frame:** padded with Padmé (at least 256 bytes). Replays, reflections, cross-lane moves and forgeries are rejected without disturbing the state.
5. **Transport.** WebRTC DTLS wraps the session frames as a second layer. hush does not rely on it: the same frames are relayed through Nostr when no direct path exists, and will travel over Bluetooth or Wi-Fi in the mobile apps.
6. **At rest (opt-in).** Records in the vault are sealed with XChaCha20-Poly1305 under a key wrapped by Argon2id(passphrase), and their storage keys are HMACs so contact identifiers do not show. Backups use the same construction. Nothing is written to disk unless you create a vault.
7. **Sync (web app, opt-in, off until you set it up).** One file on a storage of your own holds your identity seed and your contacts (identifier, name, contact secret, and the bundle each was saved with), never messages. [localkeep](https://github.com/maxgfr/localkeep) seals it with pqbox (XChaCha20-Poly1305) under a random key that only the setup code holds. The storage's address and token are sealed in this browser under a key kept in the vault. It only runs while the vault is unlocked, and erasing the vault erases them.

## Identity without sign-up

An identifier is `hush1` + bech32m(SHA-256(the pqbox ML-DSA-87 + ECDSA P-384 public key)).
- Whoever presents keys that hash to it is its owner: impersonating one needs a SHA-256 second preimage.
- Signatures are composite: ML-DSA-87 **and** ECDSA P-384 must both verify, over a message that includes the identifier.
- A contact card signs the session's transcript hash, so it cannot be replayed into another conversation.

## Files

| How a file travels | Encryption | Same as a message? |
|---|---|---|
| In a conversation, peer to peer | The session itself: ML-KEM-1024 + P-384 handshake, a key per frame, a post-quantum rekey every 5 minutes | Identical: same keys, same forward secrecy |
| In a conversation, through a sealed copy (no direct path) | XChaCha20-Poly1305 under a random 256-bit file key; the key only travels inside the session | The key has the session's protection; the stored blobs are only as long-lived as the conversation (deleted when it ends) |
| A drop link | The same AEAD under a random 256-bit file key, wrapped by a key derived from the link's 256-bit secret (and Argon2id of the passphrase) | Same ciphers and strength (256-bit keys, safe against quantum computers), but **no forward secrecy**: whoever later holds the link (and its passphrase) and a copy of the blobs can open them |
| A drop sealed to people | The file key in a pqbox sealed box (ML-KEM-1024 + P-384) to each recipient's prekey, signed with ML-DSA-87 and ECDSA P-384 | Post-quantum like a contact handshake, and like its first message without forward secrecy: the prekeys derive from the identity seed |

Everything stored is ciphertext: file names, types, sizes and hashes are inside the encrypted manifest, every segment is a 4 MiB blob indistinguishable from random bytes (`drop::tests::nothing_in_clear`), and each drop has fresh keys. What a stored drop cannot have is forward secrecy, since nobody is online to agree on a fresh key: keep drop links short-lived and one-time, add a passphrase given another way, or send peer to peer only when that matters.

## Who sees what

| Observer | Sees | Never sees |
|---|---|---|
| GitHub Pages (the web server) | That someone loaded the app; IP address | The link secret (fragment), any message |
| Nostr relays / WebTorrent trackers | IP address, timing, a random-looking topic that changes daily, envelope sizes (padded) | Who talks to whom, names, content, IP of the other side |
| Blob servers (sealed drops) | IP addresses of the sender and of each recipient, when and how much (blobs of 4 MiB, the count of segments), how often a drop is fetched | Names, content, who it is for, the link or its passphrase (a drop sealed to identities does not name them) |
| STUN servers | IP address | Anything else |
| TURN server (if you set one) | IP addresses, sizes and timing of encrypted traffic | Content |
| The other person | Your IP address (unless you force TURN with "Always go through TURN"), your display name | Your vault, other conversations |
| Your own storage, if you set up sync | IP address, your account there, that the file is hush's (its name, the message of its commits, the site that asks), each opening of your vault, the size of the file and so roughly how many contacts you have (about 9 KB each), and when you add or remove one, or create your identifier | Names, identifiers, keys, when or with whom you talk (talking changes nothing in the file, and coming back to an open vault asks nothing) |
| Someone who obtains a link after it was used | A one-to-one link: nothing (it is consumed, and session keys never depended on the link alone). A group link: they can join until the room is locked or the link expires | Past messages |

## Verification

Compare the 5 emojis with the other person, by voice or in person:
- If they match, the session is end-to-end between you two.
- If they differ, someone is in the middle (it must hold the link). Press "They differ": the session ends.

Saved contacts were verified when they were saved, and reconnect with a mutually authenticated handshake (`KKpsk0 + pqbox-max`) that needs both identities' keys and the contact secret.

## Limits (read these)

- **The code you run comes from GitHub Pages.** Whoever controls the GitHub account, the CI or a dependency could serve a modified app.
  - Mitigations: the service worker only updates when you accept, the site is built by public CI from this repository, and the CLI is an independent client of the same protocol.
  - For the highest stakes, use the CLI or a self-hosted copy.
- **What the origin holds.** hush has its own domain, `hush.maxgfr.fr`, so the browser keeps the owner's other sites out. Its first address, `maxgfr.github.io/hush`, shares its origin with them, and data saved there stays there until you erase it. The protections against such a neighbour are kept, for that data and for copies hosted next to other sites.
  - **Protected:**
    - the vault is always encrypted by your passphrase, which never leaves memory;
    - the offline copy of the app is checked file by file against hashes built into the service worker, so a rewritten cache is never served;
    - only hush's own pages can switch it to a new version.
  - **Not protected:**
    - a page of the same origin, if you visit it, can script a hush tab it opens;
    - it can read and change hush's plain-text preferences (relays, TURN server, display name). None of them protects a message. A TURN server's password is kept encrypted under a key the browser will not export, but such a page can still have the browser decrypt it and use that relay. Give hush a login that is good for nothing else.
- **Endpoints.** Malware, a malicious browser extension, or someone holding your unlocked phone sees what you see.
  - JavaScript strings and the browser's memory cannot be wiped reliably. "End" erases the session keys at once. Leaving the end screen reloads the page to drop the rest, except while the vault is unlocked (to keep contacts reachable): lock it, or close the tab.
- **A link intercepted before it is opened.**
  - If an attacker opens a one-to-one link first, they become the peer. The real recipient sees "link already used", and the emojis will not match if the attacker relays.
  - Send links through a channel you trust, keep the expiry short, add a passphrase given another way, and always compare the emojis.
- **The link lingers in the messenger you sent it through.** It stops working once used or expired.
- **Metadata.** Relays and trackers see IP addresses and timing.
  - Contacts' daily topics are unlinkable to outsiders, but a relay could notice one IP subscribing to several of them.
  - Use TURN-only mode, a VPN or Tor at the system level if that matters.
- **Passphrases** are only as strong as their entropy, slowed by Argon2id. Someone holding a protected link can try passphrases offline against a captured first message. Use long, random passphrases.
- **Both apps must be open** for messages. There is no server and no push, so a message cannot reach a closed app.
- **Sealed drops wait on public servers.** When a file cannot go peer to peer, its ciphertext waits on Blossom servers until it expires.
  - They see ciphertext only, under the same post-quantum keys, but they see IP addresses, sizes and timing, and they keep the bytes as long as they like: deletion is a request, and "one-time" is honored by clients, not enforced. Whoever later obtains the link (and its passphrase) and the bytes can open the drop.
  - A drop sealed to identities opens only with one of those identities' seeds; its link holds no key.
  - Send with "peer to peer only" (`--p2p-only`) or turn the servers off in Settings (`--no-servers`) to store nothing anywhere.
  - Files shared under a room's id (`hush send --room`, or "send" with an id on the web) are never stored: they only travel over a direct connection. That is not so for a file attached in a room's chat: it is an ordinary file, and a sealed copy of it can go through the blob servers when someone in the room has no direct connection.
- **Group messages** are encrypted pairwise. A member who leaves keeps what they already received. Names are made unique within a group and renames are announced, but a name is still chosen by its owner: compare the emojis with each member.
- **Named rooms have a guessable name.** A room's id is chosen by a person and says nothing secret. Whoever guesses it, or hears it, has the powers below.
  - They see whether the room is open, can knock, and read the display names of those who knock.
  - They can impersonate the room to someone who is entering, or claim that it is already open. Nobody owns an id. Only the emojis tell who is there.
  - They can answer a guest who knocks before any member does. The guest's reply holds the addresses its browser or CLI connects from, so **they learn that guest's IP address**. "Only use TURN" (`--relay-only`) hides it. The members' own addresses are only sent to who they accept.
  - They can keep others waiting. A member is shown at most 20 requests at a time, and each costs its sender about a second of computing: someone who keeps 20 alive **fills the list, and nobody else can ask to enter** until some of them are refused. A refusal holds for as long as that request is repeated, but a new one can be made. The person in the room is told that requests are not shown.
  - So **give a passphrase to a room whose id many people know, or could guess.** Without the passphrase, nobody can then ask to enter, answer as the room, or learn an address.
  - A knock's name is whatever its sender typed.
  - Until about 40 s after entering a room by approval, a guest still takes answers from members it has not met, and someone who recorded its knock can forge one. They then appear in that guest's room though nobody accepted them, read what it writes there, and can let others in, but only in that guest's eyes: the other members neither see them nor let in whom they admit, and a lock they set stops with that guest.
  - Someone that guest accepts by hand during that time is admitted for the whole room, once the guest is in it. Compare the emojis with the people you see before you accept anyone.
  - A room's passphrase can be attacked offline: someone who knows the id and records one attempt to enter can try passphrases against it. Argon2id slows each guess, and a new room refuses fewer than 12 characters. Choose several random words.
  - Files shared under an id are offered to whoever enters, including people another member let in, as soon as they are in and before anyone compared the emojis. They never touch a blob server, so whoever gets them also sees your IP address, unless you use TURN-only mode.
  - In a room entered by approval, whoever answers your knock may be someone who guessed the id. `hush receive` therefore saves nothing before you say yes, once per person and with their emojis: compare them first. The answer also covers what that person offers later. `--yes` gives this up: anyone who passes for the room can then write files into the folder. A passphrase room is not asked about, since its passphrase proves who can be there. In every case paths are checked as for any folder, and no file is replaced.
  - So compare the emojis with every person your room shows, not only the one you came for, before you say anything that matters.
- **Contacts.**
  - Contacts are saved only after both people compared the emojis. They reconnect with keys only they hold.
  - The first message of a reconnection carries no secret, but it has no forward secrecy: prekeys are derived from the identity seed.
  - People who connected by identifier are authenticated by that identifier, not by emojis.
- **Who has the sync's setup code and can read the storage is you.** They get your identity seed and your contacts' secrets, and can pass for you. If they can write there too, they can put someone else's keys under a contact's name.
  - Show the code only to your own devices. It cannot be taken back: a storage that keeps a history (a Git repository) keeps the earlier sealed files too. If it leaked, erase the vault, make a new identifier and meet your contacts again.
  - Do not use the code in another app of the same storage: it would keep the token and the key outside hush's vault.
  - Who can only write to the storage cannot read or forge the file, but can put an earlier one back. Your devices then find again the contacts you removed since, without being told, and announce themselves to them: remove them again. Contacts made since are not lost from a device that has them.
  - One vault holds one identity: a storage that holds another one is refused, and nothing is written on either side.
  - A contact removed on one device is removed on the others at their next sync, with the messages kept there. Whether a contact's messages are kept is each device's own choice. localkeep keeps a safety copy of what a sync replaced or removed (the contact, never its messages), sealed under a key held in the vault.
  - For a folder of the device, its name and the browser's handle to it are stored outside the vault, in clear: only the browser can store them.
  - Two devices are the same person to a contact, who talks to one of them at a time.
- **Requests by identifier** carry no proof of who sent the envelope. Someone watching the relays who wins a race can make one request or lookup fail (never read or complete it), and a flood of lookups slows answers down.
- **Memory on phones and in the CLI.** The Rust engine does not wipe every secret from memory after use (decrypted vault records, contact secrets, passphrases). Lock the vault and quit the app when that matters.
- **The libraries.** pqbox and the crates it builds on (Cryspen's `libcrux-ml-kem`, whose portable code is formally verified; `ml-dsa`, `p384` and `argon2` from RustCrypto) have not all been independently audited, and pqbox's ML-KEM-1024 + P-384 combiner is its own, modeled on X-Wing but not standardized (see pqbox's threat model). Constant-time behavior is not guaranteed under a JavaScript engine's JIT or WebAssembly engine.
- **This code has been reviewed by its authors, not independently.** See [docs/AUDIT.md](docs/AUDIT.md) for what was checked, against which literature, and what was fixed.

## Phones

The Android and iOS apps run the same engine as the CLI, natively (no JavaScript). Over Bluetooth and Wi-Fi they carry the same sealed envelopes and frames as the relays: a nearby link adds reach, not trust. See [docs/MOBILE.md](docs/MOBILE.md) for what stays on the phone, and what a nearby link reveals:
- a rotating token while advertising;
- a `_hush._tcp` service on a shared Wi-Fi network;
- on Android over Wi-Fi Direct, the phone's Wi-Fi Direct device name.

## Browser hardening

- A strict Content-Security-Policy: no inline script, `connect-src 'self' wss: https:`.
- Trusted Types.
- No third-party resource.
- The app refuses to run inside a frame.
- Received files that are not previewable images are handed over as opaque downloads, never rendered.
- Test overrides in the address (`?relay=`) only work on `localhost`.
- No referrer is sent.
- The receiver removes the invitation fragment from the address bar as soon as it is read. An outgoing file drop deliberately displays its shareable fragment in the address bar until the sender leaves the sending screen (replacing, not adding, a history entry). A browser profile, URL copy or screenshot may therefore expose that capability.
  An opaque `#chat.<id>` route replaces it during a link conversation. The
  browser's tab-scoped sessionStorage holds the route, unused/group invitation
  or a private, 24-hour one-to-one resumption invitation. It contains no
  transcripts, files, passphrases, ratchet keys or plaintext messages.
  Browsers may keep sessionStorage when restoring a tab: it is not an
  OS-keystore or protection against a compromised browser profile.
  A direct resume invitation is freshly generated and sent only through the
  existing authenticated encrypted session, never placed in the URL and
  never accepted from an old or unrelated invitation. Resumption performs a
  fresh handshake, rotates the private invitation and asks for fresh emoji
  verification. Both ends must use a supporting PWA; the other tab must
  still be open. Explicit End deletes the route and discards its listener.
  Group reload rejoins an unlocked, unexpired group as a new session; it
  cannot bypass a locked room. Former messages are not restored on reload.

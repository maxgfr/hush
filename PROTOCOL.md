# hush protocol

Links are at version 3. Version 3 moved every primitive to [pqbox](https://github.com/maxgfr/pqbox), suite `pqbox-max`: links of versions 1 and 2 are refused, and so are the bundles, vaults, backups and drops of earlier versions. (Version 2 changed the link handshake, §3, after the [October 2026 audit](docs/AUDIT.md).)

Everything here is implemented once, in `crates/hush-core`. The web app (through WebAssembly), the CLI and the mobile bindings call the same code. This document is the reference for anyone writing another client.

There is a single cipher suite, pqbox's `pqbox-max`, and nothing is negotiated, so nothing can be downgraded. Every primitive below is a call to the `pqbox` crate (1.x); pqbox refuses keys, ciphertexts and signatures of any other suite.

- `H` = SHA-256. `HMAC` = HMAC-SHA-256.
- `KDF(ikm, salt, info, L)` = HKDF-SHA-256 (RFC 5869, extract then expand). The derivations below use two shorthands for it:
  - `Extract(salt, ikm) = KDF(ikm, salt, "hush/v1/extract", 32)`;
  - `Expand(k, info, L) = KDF(k, no salt, info, L)`.
- `AEAD(k, n, aad, pt)` = XChaCha20-Poly1305 with the nonce `0^16 || u64(n)`: `ciphertext || tag`.
- `XAEAD(k, aad, pt)` = pqbox's AEAD format, XChaCha20-Poly1305 with a random nonce: `"PQB" || 0x02 || 0x31 || 0x01 || nonce(24) || ciphertext || tag`, the 6-byte header authenticated with `aad`. 46 bytes of overhead.
- `KEM` = pqbox-max hybrid KEM: ML-KEM-1024 (FIPS 203) + ECDH P-384, combined as `SHA3-256(ss_mlkem || ss_p384 || ct_p384 || pk_p384 || "pqbox/v1/kem-max")`. Keys and ciphertexts in pqbox's format (6-byte header included): encapsulation key 1671 bytes, ciphertext 1671 bytes, shared secret 32 bytes. Invalid P-384 points are rejected.
- `SealedBox(ek, pt)` = a pqbox sealed box: `KEM` to `ek`, HKDF-SHA-256, XChaCha20-Poly1305. 1711 bytes of overhead. Anonymous.
- `Sig` = pqbox-max composite signature: ML-DSA-87 (FIPS 204) **and** ECDSA P-384, both of which must verify. Public key 2695 bytes, signature 4729 bytes (headers included).
- `Argon2id` (RFC 9106, version 0x13, no secret or associated data; pqbox's `password::derive_key`) stretches passphrases. Its costs are constants of each format: vaults and backups store theirs in the header, link format 3 implies m = 64 MiB, t = 3, p = 1.
- Every label is an ASCII string starting with `hush/v1/` or `hush/v2/`, except the handshakes' protocol names (`hush/v3/…`).
- Integers are big-endian.
- `b64u` is unpadded base64url with canonical trailing bits.

## 1. Links

```
https://hush.maxgfr.fr/#3.<mode>.<b64u(L)>.<expiry>[.h<b64u(header)>.s<servers>][.p]
mode    s (one-to-one) | g (group) | d (drop: one-to-one, files only, see §9)
L       32 random bytes
expiry  minutes since the Unix epoch, base 36, no leading zero
.h .s   drop links only: where the sealed copy is stored (§9). header = H(header blob);
        servers = 1 to 4 hosts (`name[:port]`, lowercase, not ending in `.p`) joined by `~`
.p      the link needs a passphrase

https://hush.maxgfr.fr/#3.r.h<b64u(header)>.s<servers>      a drop sealed to identities: no secret
https://hush.maxgfr.fr/#3.n.<id>[.p]                        a named room: a chosen id, no secret (§10)
```

Only what follows `#` is the link: the address in front of it is no input of any key, and a client reads the fragment whatever comes before it. Links made before the site had its own domain start with `https://maxgfr.github.io/hush/#` and stay valid.
Hosts contain dots, so only the first four fields split on `.`; the rest is the optional locator, then `.p`. A host is reached over HTTPS, except `localhost` and `127.0.0.1` (plain HTTP, for tests).

```
root    = Extract("hush/v1/link", L)
topic_d = Expand(root, "hush/v1/link/topic" || u32(d), 32)      d = floor(unix_ms / 86400000)
env_key = Expand(root, "hush/v1/link/env", 32)
room_id = Expand(root, "hush/v1/link/room", 16)
psk     = Expand(root, "hush/v1/link/psk", 32)
        or, with a passphrase P (NFKC-normalized):
psk     = Expand(Extract(root, Argon2id(P, salt = H("hush/v1/link/pass" || L)[..16], m = 64 MiB, t = 3, p = 1)), "hush/v1/link/psk", 32)
```

Clients listen on the topics of today and yesterday.

## 2. Envelopes (signaling)

```
envelope = 0x02 || XAEAD(env_key, aad = "hush/v1/env" || 0x02 || topic, pad(inner))
inner    = ts_ms(u64) || from(16) || to(16, all zero = everyone) || kind(1) || body
```

- **Validity:** an envelope is accepted once and only within ±120 s of `ts_ms`, or ±600 s when it was carried by hand as a code. Its XAEAD nonce is remembered until `ts_ms + 600 s`. When too many fresh nonces are pending, new envelopes are refused rather than old nonces forgotten.
- **Tags:** `from` and `to` are random tags, one per app session. They never identify a person.
- **Kinds:**

| kind | name | body |
|---|---|---|
| 1, 2, 3 | HS1, HS2, HS3 | link handshake messages (§3) |
| 4 | SESSION | a session frame relayed when no direct path exists (§4) |
| 5 | TAKEN | empty: "this one-to-one link is already used"; in a room, "you were refused" (§10) |
| 6 | HERE | contact presence: the sender's identifier hash; in a room, how it is entered (§10) |
| 7, 8, 9 | C1, C2, C3 | contact handshake messages (§6) |
| 10 | LOOKUP | empty: "who owns this identifier?"; in a room, "is someone there?" (§10) |
| 11 | BUNDLE | the owner's signed bundle (§5) |
| 12 | REQUEST | `requester_id_hash(32) ‖ pow_nonce(u64) ‖ C1` |
| 13 | KNOCK | `pow_nonce(u64) ‖ HS1`: asking to enter a room (§10) |

**Transports.** These carry `b64u(envelope)` and never look inside:
- **Nostr:** ephemeral events of kind 21918, tagged `["t", hex(topic)]` and signed with a throwaway secp256k1 key.
- **WebTorrent trackers:** the `info_hash` is `topic[..20]`, and the envelope goes in an offer's `sdp` field.
- **By hand:** `hushcode:` + b64u(envelope), as a QR code or text. A code longer than 1400 characters (a handshake carries ML-KEM-1024 ciphertexts and ML-DSA-87 signatures) is shown as several QR codes, `hushpart:` tag `:` i `/` n `:` chunk, where the tag is the code's last 6 characters; the reader joins the parts, in any order, back into the code. Parts carry no authority of their own: the joined code is opened like any other.

**Padding.** `pad(x) = u32(len(x)) || x || zeros`, up to `max(256, Padmé(len + 4))`.

## 3. Link handshake: `NNpsk0 + pqbox-max`

This is a Noise-style symmetric state (§5.2 of the Noise spec): `h`, `ck`, `k`, `n`.
- **MixKey:** `MixKey(ikm)` sets `ck, k = Expand(Extract(ck, ikm), "hush/v1/noise/mix", 64)`.
- **Encrypt:** `EncryptAndHash` uses `AEAD(k, n, aad = h)`.
- **Protocol name:** `hush/v3/link:NNpsk0+PqboxMax+SHA256+XChaChaPoly`.

J opens the link; C is a member (the creator, or in a group any member).

```
h = ck = H(protocol name)
MixHash("hush/v1/link/prologue" || mode || room_id || u64(expiry)); MixKey(psk)

HS1  J → C   e (KEM ek)              MixHash(e); MixKey(e)
             EncryptAndHash(H("hush/v1/sas-commit" || N_J) || payload1)
HS2  C → J   ct = Encap(e)           MixHash(ct); MixKey(ss)
             EncryptAndHash(N_C || payload2)        h2 = h after this message
HS3  J → C   EncryptAndHash(N_J || payload3)        C checks the commitment to N_J
root = Expand(ck, "hush/v1/noise/split" || h, 32)
SAS  = 5 × 6 bits of Expand(Extract("hush/v1/sas", h2), "hush/v1/sas/emoji" || N_C || N_J, 4)   (Matrix's 64 emojis)
```

Two rules make this safe:
- **`MixKey(e)`.** This is Noise's rule for `psk` handshakes: it gives every HS1 its own key. Without it, every HS1 of a link would be encrypted under one key and nonce.
- **The SAS covers the transcript up to HS2 only.** Each side's nonce is fixed before the other side's is known, and nothing sent after a reveal changes the emojis. Someone in the middle therefore gets one try, which succeeds with probability 2^-30.

The payloads are UTF-8 JSON:
- HS1: `{"v":1,"name":…}`
- HS2: `{"v":1,"name":…,"sdp":<offer>}` (web drop links may also carry an optional `dropCount` integer, from 1 to 4096, to indicate how many file offers the recipient must wait for; older clients ignore it).
- HS3: `{"v":1,"sdp":<answer>}`

A room's HS1 carries two more fields, `at` and `tag` (§10). Links and groups have neither.

**An HS2 is answered once.** The envelope's sender tag is not part of the handshake, and anyone holding the link can seal an HS2 again under another tag. A joiner therefore remembers each HS2 it answered by its hash, whoever sends it, and only ever sends the same HS3 bytes again: a second HS3 would reuse a key and a nonce, and a second session would start from the same root.

**A wrong HS3 changes nothing.** Whoever can write on the channel can send one under J's tag before the real one, and in a room that is anyone who guessed the id. C reads an HS3 on a copy of its state: one that does not open, or does not match the commitment, is dropped, while the handshake, its connection and its 45 s of patience stay. The entry goes when the right HS3 comes, or when its time is over.

**Capacity.** A group or a room holds 16 people. Each member counts itself, the people it has a session with, and those it is in a handshake with on either side (making or having sent an HS2, answering one), each tag once. It starts no handshake that would go over 16. (In a room, someone who has gone silent does not hold a place: §10.) It checks its sessions again before one is added, since others may have been faster: C then closes the new session with a BYE as soon as the HS3 is read and shows nobody, and J sends no HS3.

**SDP.** The SDP is non-trickle: ICE gathering is complete before it is sent.

**Who answers.**
- **One-to-one link:** C answers the first HS1 only. Later HS1s get TAKEN.
- **Group link:** every member answers a new HS1, which forms a full mesh. Once locked, members stop answering.
- **Room:** with a passphrase, as a group link. By approval, only once a member accepts (§10).

## 4. Session

```
epoch0   = Expand(root, "hush/v1/session/epoch0", 32)
id       = Expand(root, "hush/v1/session/id", 16)
contact  = Expand(root, "hush/v1/session/contact", 32)    contact secret, if cards are exchanged
signal   = Expand(root, "hush/v1/session/signal", 32)     env key and topics for relayed frames
chain    = Expand(epoch_root, "hush/v1/session/chain" || dir || lane, 32)
           dir: 0 = initiator → responder (J → C), 1 = the other way
mk_n     = HMAC(chain, 0x01);  chain = HMAC(chain, 0x02)
frame    = 0x02 || lane(1) || epoch(u32) || ctr(u64) || AEAD(mk_ctr, ctr, aad = header || id, pad(type(1) || body))
```

**Lanes.**
- 0: control.
- 1: chat.
- 2: file.
- 3: relayed signaling.

On WebRTC, lanes 0, 1 and 2 are the negotiated DataChannels with ids 0, 1 and 2 (`ctrl`, `chat`, `file`).

**Types.**
- `0` application data.
- `1` REKEY: `u32(next) || KEM ek`.
- `2` REKEY_ACK: `u32(next) || ct`.
- `3` BYE. It never waits for a direct path as other frames may: before a path works it is relayed at once, and once more a second later, or a peer could keep someone who is gone.

**Rekey.**
1. The initiator sends REKEY every 5 minutes or 1000 messages.
2. The responder encapsulates and answers REKEY_ACK, still in the old epoch.
3. Both then use `epoch_root' = Extract(epoch_root, ss || "hush/v1/session/rekey" || u32(next))`.
4. The previous epoch's receive chains are kept for 120 s, then erased.

**Rejected frames.** These leave the state untouched:
- a replayed counter;
- a counter more than 1000 ahead;
- a frame from an unknown epoch;
- any AEAD failure.

**Application messages** (UTF-8 JSON, lanes 0 and 1):

```
ctrl: {"t":"name","name"} {"t":"verified"} {"t":"lock","locked"} {"t":"card","card":b64u} {"t":"resume","fragment":string}
      {"t":"admit","hs1":b64u(32)} {"t":"refuse","hs1":b64u(32)}      (rooms, §10)
chat: {"t":"msg","id","ts","text","ttl"?} {"t":"del","id"}
      {"t":"file","id","ts","name","size","mime","sha256","ttl"?,"path"?} {"t":"file-get","id"} {"t":"file-end","id"} {"t":"file-cancel","id"}
      {"t":"file-drop-req","id"} {"t":"file-drop","id","hdr":b64u(32),"srv":[host…],"k":b64u(32)}
      {"t":"shared","more":bool,"missing"?}                           (rooms, §10)
file: 0x01 || id(16 ASCII) || u32(index) || ≤ 48 KiB of data          (lane 2, in order)
```

The optional PWA `resume` control message is sent only in an already
authenticated one-to-one session, by its creator. Its fragment is a new
random private direct invitation, not the public invitation or session key.
The two tabs listen on that private link while the conversation is active;
a reloaded tab opens it through the ordinary fresh link handshake. The old
session and private listener are discarded and a new capability is issued.
Unknown messages, on either lane, are ignored: older clients rely on it. This does not resume
the old ratchet or grant possession of the original public link any new
rights.


- `id` is 16 base64url characters.
- `text` is at most 16,000 characters (Unicode code points: an emoji is one, or a few when it joins several). A longer text goes as several messages. The web app cuts at 16,000 UTF-16 units, because its earlier versions refused more.
- `ttl` is in seconds (at most 30 days) and both sides delete the message when it runs out. For a file it runs from when the user gave it, not from when it was read and hashed. When it runs out, the sender stops offering the file and sending it.
- The receiver checks the SHA-256, then sends `file-end`.
- **Every request that is not served is answered with `file-cancel`:** a file that is unknown, unreadable, withdrawn or out of time, one request too many at once, a sealed copy that cannot be made. So is a request already being served, when the file goes meanwhile.
- **A receiver gives up** a download that nothing came of for 60 s, and one whose direct path is lost. It sends `file-cancel` itself, forgets what it had of the file, and lets the user ask again: a new attempt is a new `file-get`, and starts at chunk 0. A sender stops at that `file-cancel`. The receiver ignores chunks that come before chunk 0 of the new attempt: they are the end of the former one. A sender that serves several files at once may send them in any order between them, so a client may count the 60 s from the last chunk of any file of that peer.
- An offer stands until the file is saved, retracted, or its sender leaves, whatever became of the attempts.
- `path` places a file of a folder (`album/2024/a.jpg`): `/`-separated, no empty, `.` or `..` component, no backslash or control character, at most 1024 bytes. Receivers recreate the folders under their download folder, each name made safe, never through a symbolic link and never replacing a file.
- Without a direct path (only the relays), the receiver sends `file-drop-req`. The sender seals the file as a drop with no stanza (§9) on blob servers, once per file, and answers `file-drop` with the header's address, the servers, and the file key `k`, which only ever travels inside the session. The receiver checks that the drop holds exactly the offered file (size and SHA-256), downloads it, and sends `file-end`. In a one-to-one conversation the receiver then deletes the copy; the sender deletes its copies when the conversation ends. A sender with no blob server answers `file-cancel`, and so does the sender of a file shared under a room's id (§10). A file that is retracted or runs out of time is not handed over, even if its copy was being made, and the copy is deleted from the servers; a receiver that was fetching it keeps nothing. The sender says nothing while it seals and uploads, so the receiver's 60 s are extended by the time the file may take: one second per 128 KiB in the reference clients.

## 5. Identities, bundles, cards

```
seed (32) → sk = Sig key from raw Expand(seed, "hush/v1/identity/sign" || u8(i), 80)       ML-DSA-87 seed(32) || P-384 scalar(48)
spk(epoch) = KEM key from raw Expand(s, "hush/v1/kem/seed" || u8(i), 112),
             s = Expand(seed, "hush/v1/identity/spk" || u32(epoch), 32)                      ML-KEM-1024 seed(64) || P-384 scalar(48)
             i = the first counter (from 0) whose P-384 scalar is valid; 0 but with probability ~2^-190
             epoch = day / 7
pk         = the pqbox public key of sk (2695 bytes)
id_hash    = H("hush/v1/id" || pk)
identifier = bech32m("hush", 0x00 || id_hash)                                               64 characters
sig(purpose, m) = Sig(sk, M)     M = "hush/v1/sig" || id_hash || u8(len) || purpose || m      (4729 bytes)
bundle = 0x02 || pk || u32(spk_epoch) || spk(1671) || u64(created) || u64(expires) || u8(n) || name || sig("bundle", …)
card   = u16(len) || bundle || sig("card", session_hash || H(bundle))
```

A card is only valid for the session whose transcript hash it signs.

## 6. Contacts and requests

```
croot   = Extract("hush/v1/contact", contact_secret)
topic_d = Expand(croot, "hush/v1/contact/topic" || u32(d));  env = Expand(croot, "hush/v1/contact/env");  psk = Expand(croot, "hush/v1/contact/psk")
```

**Reconnecting.** Online clients post HERE on each contact's topic. The side with the smaller `id_hash` starts the contact handshake, `KKpsk0 + pqbox-max`, with protocol name `hush/v3/contact:KKpsk0+PqboxMax+SHA256+XChaChaPoly`:

```
MixHash("hush/v1/contact/prologue" || min(id_a, id_b) || max(id_a, id_b)); MixKey(psk)
C1  I → R  u32(epoch_R) || e_I || ct1 = Encap(spk_R)     MixHash each; MixKey(ss1); EncryptAndHash(payload1)
C2  R → I  u32(epoch_I) || ct2 = Encap(e_I) || ct3 = Encap(spk_I)     MixKey(ss2); MixKey(ss3); EncryptAndHash(payload2 = {sdp offer})
C3  I → R  EncryptAndHash(payload3 = {sdp answer})
```

**Requests by identifier.** These use the same handshake with the lookup keys:

```
lroot = Extract("hush/v1/lookup", id_hash); topic_d, env and psk as above with "hush/v1/lookup/…"
pow   = smallest u64 n such that H("hush/v1/pow" || id_hash || u32(day) || H(C1) || u64(n)) has ≥ 20 leading zero bits
```

C1's payload carries the requester's bundle. The owner only answers C2 after the user accepts.

## 7. Vault and backups

```
vault header = "HUSHVT" || 0x02 || u32(m_kib) || u32(t) || u32(p) || salt(16) || XAEAD(Argon2id(P), aad = header prefix, DEK)
record       = nonce(24) || XAEAD(Expand(DEK, "hush/v1/vault/records"), aad = "hush/v1/vault/rec" || kind || 0 || id, pad(json))
storage key  = hex(HMAC(Expand(DEK, "hush/v1/vault/index"), kind || 0 || id)[..16])
backup       = "HUSHBK" || 0x02 || u32(m_kib) || u32(t) || u32(p) || salt(16) || XAEAD(Argon2id(P), aad = header, pad(snapshot))
snapshot     = {"v":1, "identity": {"seed": b64u, "name"} | null, "contacts": [{"id","key","name","bundle","secret","added","history","met"?}], "history": {key: [{"id","mine","ts","text","expiresAt"?}]}}
```

Argon2id costs are read from the header. Costs above 256 MiB, 8 passes or 8 lanes are refused.

## 8. Nearby links (mobile)

The phone apps also find each other over Bluetooth LE and Wi-Fi, with no network at all. A nearby link carries exactly what the relays and WebRTC carry: it adds reach, never trust.

**Discovery tokens.** Every channel (a link, a saved contact) has a 16-byte token for each 10-minute slot:

```
token(slot) = HMAC(env_key, "hush/v2/local/adv" || u64(slot))[..16]      slot = floor(unix_ms / 600000)
```

Tokens derive from the envelope key, not the topic, so a relay cannot recognize a token it hears nearby. Scanners also accept the previous slot's token.

**Who advertises, who scans.** This avoids two devices dialing each other at once:

| Channel | Advertises | Scans |
|---|---|---|
| A link | Its creator (and the members of an open group) | Whoever opened it, until connected |
| A saved contact, not connected | The side with the larger identifier hash | The side with the smaller one, which also starts the contact handshake |

**Bluetooth LE.**
- The advertiser adds a GATT service whose UUID is the token, as a big-endian 128-bit UUID, and advertises that UUID.
- The service has three characteristics:

| Characteristic | UUID | Use |
|---|---|---|
| PSM | `e261fba8-836b-459c-84cc-e15cd0d124b4` | Read: the L2CAP PSM to connect to, `u16` big-endian |
| RX | `cb5f7ab3-a841-4a1b-9f80-5855197fd921` | Write without response: packets from the scanner |
| TX | `66c5f983-f8d0-406d-afb7-3cd1b35e1712` | Notify: packets to the scanner |

- The scanner connects and reads PSM. It then opens an L2CAP connection-oriented channel, which is a byte stream.
- When L2CAP is unavailable, the scanner falls back to RX/TX packets of at most `ATT MTU − 3` bytes.

**Wi-Fi.** A DNS-SD service `_hush._tcp`, whose instance name is the lowercase hex of the token, offers a TCP byte stream. It works:
- on a local network (Bonjour, Android NSD);
- between iPhones with no network (Apple peer-to-peer Wi-Fi);
- between Android phones with no network (Wi-Fi Direct service discovery, the group owner listening on the `port` given in a TXT record).

**Framing.**

| Link | Wire format |
|---|---|
| Byte streams (TCP over Wi-Fi, BLE L2CAP) | Each record is `lane(1) ‖ u32(len) ‖ data`. |
| Small packets (BLE GATT) | A record is split into packets of `flags(1: first = 1, last = 2) ‖ u16(seq) ‖ bytes`. A lost or reordered packet drops the partial record. |

**Lanes.**
- Lane 255 carries signaling: `topic(32) ‖ envelope`, the envelopes of §2, exactly as a relay would carry them. Handshakes run on it, and a peer whose handshake came over the link (or was heard on it) gets its session frames on the same link.
- Lanes 0 to 3 carry that peer's session frames (§4). When a handshake runs over a nearby link, the hello payloads carry no `sdp`: no WebRTC is set up.

**Limits.** Each device keeps at most 8 nearby links. A link that sends more than 32 records that fail to open is closed, and so is one that carries nothing authentic within 30 seconds.

## 9. Drops (sealed files)

A drop is files sealed once and stored as opaque blobs on [Blossom](https://github.com/hzrd149/blossom) servers (BUD-01, BUD-02). It opens with a drop link (whoever holds the link), with an identity it was sealed to, or with its file key received inside a session (§4). While the sender is online, a drop link is also a one-to-one conversation link (mode `d`, §3): whoever opens it gets the files peer to peer (`file` offers with `path`, §4), and the blob servers are only used when the sender is gone or there is no direct path.

**Stream and segments.** The files follow each other as one stream of `T` bytes (at most 4 GiB, at most 4096 files), cut into segments of 4 MiB:

```
n          = max(1, ceil(T / 4 MiB))
pt_i       = stream bytes of segment i, then zeros up to 4 MiB
             (when n = 1: up to min(4 MiB, padmé(max(T, 1024))))
K          = 32 random bytes (the file key); drop_id = 16 random bytes
segment_i  = XChaCha20-Poly1305(Expand(K, "hush/v2/drop/payload"), nonce_i, aad = drop_id, pt_i)
nonce_i    = 0^15 || last || u64(i)        last = 1 for the last segment, else 0
```

Every stored blob but a single-segment one is exactly 4 MiB + 16 bytes. Each segment opens on its own, and the nonce binds its index and whether it is the last: segments cannot be swapped, dropped or the stream cut short. Receivers check the zero padding.

**Header.**

```
header      = "HUSHDR" || 0x03 || drop_id(16) || u8(count) || stanza{count} || u32(len) || manifest_ct
aad         = "HUSHDR" || 0x03 || drop_id
stanza      = 0x01 || XAEAD(Expand(drop_root, "hush/v2/drop/wrap-link" || drop_id), aad, K)        (link, 78 bytes after the tag)
            | 0x02 || u32(epoch) || SealedBox(spk(epoch), drop_id || K)                          (identity, 1759 bytes after the epoch)
manifest_ct = XAEAD(Expand(K, "hush/v2/drop/manifest"), aad = header up to u32(len), pad(manifest))
```

- At most 16 stanzas. A drop with none opens only with `K` (§4).
- Link stanza: `drop_root = Extract("hush/v2/drop/link", L)`; with a passphrase `P`, `drop_root = Extract(that, Argon2id(P, salt = H("hush/v1/link/pass" || L)[..16], m = 64 MiB, t = 3, p = 1))`. The labels keep it apart from the session keys of the same link.
- Identity stanza: a sealed box to `spk(epoch)`, the recipient's signed prekey from its bundle (§5). It binds the recipient's key; the `drop_id` inside binds the drop, and a recipient refuses a stanza whose `drop_id` is not the header's. The recipient derives `spk(epoch)` from its seed and tries every identity stanza; the stanza does not name the recipient.

**Manifest.**

```
manifest = u64(created_ms) || u64(expires_ms) || u8(once) || delete_key(32)
         || u32(n) || H(segment_0) … H(segment_n-1)
         || u32(files) || { u16(len) || path || u64(size) || u8(len) || mime || H(file) }*
         || 0x00                                                               unsigned
          | 0x01 || pk(2695) || sig("drop", drop_id || H(stanzas) || H(manifest up to here))
```

- `H(segment_i)` is the blob address of each segment; the header's own address is in the link.
- Paths follow the rules of §4. Sizes add up to `T`.
- `once`: the first recipient to download it deletes it (and the sender, when it is delivered peer to peer). A client that cannot tell whether the files were kept (a browser download can be cancelled) asks first, and sends `file-end` only then. Nothing enforces it: a server may keep the bytes.
- `delete_key` is a throwaway secp256k1 secret: whoever can open the drop can delete its blobs.
- A signature is hybrid (§5) and covers the stanzas, so nobody holding `K` can re-address the drop as the sender's.
- Past `expires_ms` a drop is refused.

**Storing.** A sender seals the stream once to learn every segment's address and builds the header, which it uploads first (to 2 servers, the ones the link then names). It seals again while uploading, and checks each segment against its address before it leaves: a file that changed in between would reuse a nonce on other bytes. Uploads and deletions carry `Authorization: Nostr base64(event)`, a kind 24242 event signed by `delete_key` with tags `["t", "upload" | "delete"]`, `["x", hex(H(blob))]` and `["expiration", …]`. Receivers check every blob's SHA-256 and every file's.

**Defaults.** `nostr.download`, `blossom.yakihonne.com` and `files.sovbit.host` took anonymous uploads of opaque blobs, served them with CORS and honored deletions when this was written (October 2026). Each client lets you change them.

## 10. Rooms

A room is a group (§3, full mesh, at most 16 people) under an id its creator chooses, short enough to be dictated or typed. Such an id can be guessed, so it is no secret: it only leads to the room. Entering takes a passphrase, or the approval of a member.

```
https://hush.maxgfr.fr/#3.n.<id>[.p]
id      4 to 32 characters: groups of a-z 0-9 separated by single `-`, not starting with `hush1`
.p      entered with a passphrase; by approval otherwise
```

An id is trimmed and lowercased (ASCII) when it is typed. In a link it is already in that form, or the link is refused. A room has no expiry: it is open as long as someone is in it. Nobody owns an id, and the same id and passphrase open the same room again.

**Keys.** Only the root differs from a link's; `topic_d`, `env_key` and `room_id` derive from it as in §1, with the same labels.

```
N    = Argon2id(id, salt = H("hush/v1/room/name")[..16], m = 64 MiB, t = 3, p = 1)
root = Extract("hush/v1/room", N)
psk  = Expand(root, "hush/v1/link/psk", 32)                                                    by approval
psk  = Expand(Extract(root, Argon2id(P, salt = H("hush/v1/room/pass" || N)[..16], m = 64 MiB, t = 3, p = 1)), "hush/v1/link/psk", 32)
```

The handshake is that of §3, with `mode = "n"` and `expiry = 0` in the prologue. The topic does not depend on how the room is entered: a passphrase room and an approval room can share an id. They meet on the same channel, but neither's HS1 opens in the other, and nobody in one sees the other. A client creates a passphrase room only with a passphrase of at least 12 characters (after NFKC); it does not check this when joining.

**The channel is public** to whoever guesses the id. A full replay guard (§2) therefore forgets its oldest nonces there instead of refusing new envelopes, and nothing on the channel proves membership.

**Presence.** LOOKUP asks whether someone is there. Members answer HERE, at most once per second, with one byte: `0` = passphrase, `1` = approval. A client that only has the id learns from it whether to ask for a passphrase (a link already says it, and wins), and a creator that the id is already open. It asks up to 3 times, 2 s apart, and takes 2 s more of silence for an empty room.
- **Two people who open the same id at the same moment** both hear silence, and do not find each other: each is alone in a room. One of them has to leave and join.
- **HERE can be forged,** like all that is on the channel. Someone can claim that an id is taken, or, when only the id was typed, that a passphrase room is entered by approval: the guest then knocks at the forger's door, with its name and no passphrase. A client that was given a passphrase therefore ignores an answer that says "approval", and a link with `.p` leaves nothing to claim.

**Nearby links** (§8) do not carry rooms: a room's discovery token could be computed from a guessed id, and would tell who is in it to anyone around.

**Knocking** (approval rooms). The guest sends KNOCK to everyone:

```
KNOCK = u64(n) || HS1
pow   = smallest u64 n such that H("hush/v1/pow" || room_id || u32(day) || H(HS1) || u64(n)) has ≥ 20 leading zero bits
```

- The guest sends the same KNOCK body every 6 s, each time in a new envelope. The 6 s run from when one really left: the first proof takes a while, and one made for a new day goes with the next knock. Members accept the proof for today and yesterday, and forget a knock after 30 s of silence.
- Once in, the guest sends it 5 more times, for the members who missed it.
- **Then it takes no HS2 any more** (within 12 s of the last one). This is a requirement, not an economy. By approval the psk derives from the id alone, so whoever recorded a KNOCK can answer it with a valid HS2, and becomes a member in that guest's eyes, though no member let them in. Until then the guest cannot tell such an answer from a member's: only the emojis can.
- A member keeps at most 20 knocks waiting, and none when the room is locked or full. It looks for a known `H(HS1)` before it applies that limit, or a full list would let the guests on it expire while they still knock. When a new knock with a valid proof finds the list full, the user is told that some are not shown, once in a while (every 5 minutes in the reference clients) and not for each.
- **Names.** A waiting knock is marked when its name (without regard to case) is that of a member, of the user, or of another waiting knock: both are then marked, since nothing tells which is the real one. The marks follow the list and the names as they change. An empty name is nobody's.
- An HS1 sent alone (kind 1) is ignored in an approval room, and a KNOCK in a passphrase room.

**Whose HS1 it is, and how old.** Both kinds of room. The channel is public, so anyone can record an HS1 and send it again. Its payload (§3) therefore says, under the handshake's authentication:

```
{"v":1, "name":…, "at":<the sender's clock, integer ms>, "tag":<the sender's own rendezvous tag, base64url without padding, 22 characters>}
```

- A member drops an HS1 or a KNOCK whose `tag` is missing or is not the `from` of its envelope, before it shows, remembers or answers anything.
- In a passphrase room it also drops one whose `at` is missing, or more than 10 minutes from its own clock either way. A guest there who still waits, with no peer and no HS2 being answered, makes a new HS1 (hence a new `at`) once its present one is 5 minutes old. In an approval room a person looks at each request, and `at` is not checked.
- **One HS1, one session.** While an HS1 is being answered, the same bytes start nothing else, under any tag. In a passphrase room a member remembers the hashes of those that led to a session for 20 minutes, longer than `at` lets them serve: at most 1024, the oldest go first, and apart from the 64 decisions below.

**Admitting and refusing.** Any member may decide, and the decision holds for all. `hs1` is `H(HS1)`, so it is about this knock only.

- **Admit:** the member sends `{"t":"admit","hs1"}` on its sessions (§4, lane 0), then answers HS2. The others answer HS2 to the same HS1, as in a group. An `admit` that arrives before its KNOCK is kept for 5 minutes. It holds for the first tag that sent the KNOCK.
- **Newcomers are told.** When a session opens, a member sends on it the `admit` its own user decided in the last 5 minutes, spent or not, counted from the decision and not from its use: someone let in while the newcomer was on its way would otherwise knock at a member that knows nothing of it. It never passes on an `admit` it heard from another member, who tells the newcomer itself when their session opens. This is a requirement: a guest cannot yet tell a forged member from a real one (see above), so relaying would turn a forgery in its eyes into an admission to the room.
- **An admission is spent once used.** After an HS1 led to a session, a member neither answers it nor asks about it again, for 5 minutes from its use.
- **Refuse:** the member sends `{"t":"refuse","hs1"}` on its sessions, and TAKEN to the guest. The others drop the knock. If the guest still knocks, it missed the TAKEN: the member who refused sends it again, at most every 5 s. A knock that is still sent keeps its refusal alive for 5 more minutes each time: nobody is asked about it again until it stops.
- `admit` wins over `refuse`, whichever came first.
- Anyone who guesses the id can forge a TAKEN: the guest ignores it once it has a peer, or while it answers an HS2.
- A member remembers at most 64 decisions, for 5 minutes, and forgets the oldest first. Using one does not make it newer.
- **A lock is told by who set it.** In an approval room, a member tells a newcomer that the room is locked (`lock`, §4) only if its own user locked it and nobody unlocked it since. It applies a `lock` heard from another member, and never passes it on, for the reason given for `admit`: a stranger who answered a guest's knock could otherwise lock the real room through that guest. In a passphrase room, as in a group, whoever is in tells it.
- **No HS2 leaves before the approval:** it carries the SDP offer, hence IP addresses.

**Files shared under an id.** Whoever opens a room can share files under its id. They use the messages of §4, with two rules on the sender's side:

- **Newcomers are offered them too.** The sender sends each shared `file` once per session, so never before the person was let in. It leaves out files that were retracted or whose timer ended, and sends what remains of the timer as `ttl`. Other files and messages sent in the room are never repeated to newcomers.
- **No copy is stored.** The sender answers `file-drop-req` for these files with `file-cancel`: they only travel over a direct path. They are gone when the sender leaves.
- **The end is said.** A receiver cannot tell the end of a folder from a slow sender. A member who shares files sends `{"t":"shared","more":true}` (§4, lane 1) on a session as soon as it has files to offer there or still reads some, before the first offer, and `{"t":"shared","more":false}` once each of them was offered on that session. Files that could not be read are left out: the sender's own user is told, and the message with `"more":false` says how many in `missing`, an integer from 1 to 4096. It counts all the files shared under the id so far, so a later number replaces the former one, and it is omitted when it would be 0. An invalid `missing` is ignored, not the message. If more are shared later, the same goes again, for them. A member who shares nothing sends neither. Clients that have no use for it ignore it; `hush receive` leaves when everyone whose files it takes said `false` and those files arrived, and counts the missing ones as files that did not.

**Silent members.** Nothing acknowledges a session frame, so a member who lost its network, or whose device sleeps, looks like one who has nothing to say. In a room only:

- **Keeping oneself heard.** A client that has no direct path to a peer, and sent it nothing for 60 s, sends it `{"t":"name","name"}` again, whether or not it hears from that peer itself.
- **Away.** A peer is away when it has no direct path and nothing authentic came from it for 3 minutes. That time runs from its last frame, or from the end of its last direct path if that came later. The next frame ends it.
- **Making room.** Someone away stays a member: a phone that wakes up is still in. But when all 16 places are taken and a handshake ends with someone who was let in (or has the passphrase), the member ends with whoever has been silent the longest among those away, with a BYE, and takes the newcomer. A knock alone never does that. A room whose places are all taken is therefore full, for the rules above, only when nobody is away.

**Tie-break.** A guest who is in answers like any member, so two guests let in together answer each other's HS1, and each would wait for the other's HS3. When a guest receives an HS2 from a tag it is answering itself, the one with the smaller tag (compared as bytes) drops its own answer and takes the other's; the one with the larger tag ignores the HS2. It makes no difference whether its own HS2 was already sent or still being prepared, and in the second case the offer that comes late starts nothing. The HS2 must open before anything is dropped: one that does not is ignored. An HS2 that was lost comes again with the next KNOCK.

The name in a knock's HS1 is whatever the guest typed, and whoever guesses the id can answer as the room: only the emojis (§3) tell who is on the other side.

# Cryptography

Hush uses PQBox's stable default hybrid suite (ML-KEM-1024 + P-384 and composite
signatures). The existing authenticated session and stream protocol uses
explicit nonces under PQBox's AEAD raw API for its versioned frames; this is a
protocol-format exception, not an alternative cryptographic implementation.
Stored and exported application data use the ordinary sealed format. Keep
wire compatibility and never enable weaker suites by default.

Web app credentials are stored through llm-connect's PQBox sealed store; TLS,
WebRTC and Nostr signatures remain protocol-defined exceptions. Browser keys
in IndexedDB do not defend against a full profile copy or same-origin script.

## File sharing

- Direct file transfers use the same authenticated hybrid PQBox handshake and
  encrypted session frames as chat. Signaling retries only re-encapsulate
  already encrypted handshake messages in fresh authenticated envelopes.
- Link drops stored on Blossom use a fresh per-drop file key, wrapped under a
  key derived from the random 256-bit fragment secret (and Argon2id when a
  passphrase is required). The manifest and segments use PQBox
  XChaCha20-Poly1305; public storage sees neither filenames nor file plaintext.
- Drops sealed to identities wrap that file key with the PQBox Max hybrid KEM.
  A link drop's symmetric capability does not require the recipient to have a
  public key. It must be shared privately: anyone holding the full link and
  any required passphrase can decrypt the copy.
- The sender's address bar and copy/share/QR actions carry the complete drop
  link while the sending screen is open. It replaces the current history
  entry and is cleared when leaving the screen. The receiver removes the
  fragment after consuming it. Treat the complete URL as a secret capability.

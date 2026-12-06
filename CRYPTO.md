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

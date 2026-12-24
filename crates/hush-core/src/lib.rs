//! Sans-IO protocol core of hush.
//!
//! Everything cryptographic lives here, shared by the web app (through `hush-wasm`), the CLI and
//! later the mobile apps (through UniFFI). The core never touches the network, the disk or the
//! clock: hosts pass bytes in, get bytes out, and hand it `now_ms` and a CSPRNG.
//!
//! Every primitive comes from [pqbox](https://github.com/maxgfr/pqbox), suite `pqbox-max`. One
//! cipher suite, no negotiation:
//! - key exchange and sealed boxes: ML-KEM-1024 + ECDH P-384,
//! - signatures: composite ML-DSA-87 + ECDSA P-384 (both must verify),
//! - AEAD: XChaCha20-Poly1305,
//! - KDF: HKDF-SHA-256 / HMAC-SHA-256, SHA-256; Argon2id for passphrases.
//!
//! See `PROTOCOL.md` at the repository root for the byte-level specification.
#![forbid(unsafe_code)]

pub mod aead;
pub mod b64;
pub mod backup;
pub mod bundle;
pub mod contact;
pub mod drop;
pub mod envelope;
pub mod error;
pub mod handshake;
pub mod id;
pub mod identity;
pub mod kdf;
pub mod kem;
pub mod link;
pub mod lookup;
pub mod noise;
pub mod pad;
pub mod pow;
pub mod room;
pub mod sas;
pub mod session;
pub mod stream;
pub mod vault;

pub use error::{Error, Result};

/// The protocol version carried by every versioned structure.
pub const VERSION: u8 = 2;

/// A CSPRNG as the core expects it (rand_core 0.10, infallible).
pub trait Rng: rand_core::CryptoRng {}
impl<R: rand_core::CryptoRng + ?Sized> Rng for R {}

/// Fills a fresh array with random bytes.
pub(crate) fn random<const N: usize, R: Rng + ?Sized>(rng: &mut R) -> [u8; N] {
    let mut out = [0u8; N];
    rng.fill_bytes(&mut out);
    out
}

/// Days since the Unix epoch (UTC), the unit of every rotating rendezvous topic.
#[must_use]
pub fn utc_day(now_ms: u64) -> u32 {
    u32::try_from(now_ms / 86_400_000).unwrap_or(u32::MAX)
}

#[cfg(test)]
pub(crate) mod test_rng {
    use rand_core::UnwrapErr;

    pub fn rng() -> UnwrapErr<getrandom::SysRng> {
        UnwrapErr(getrandom::SysRng)
    }
}

//! Authenticated encryption from pqbox: XChaCha20-Poly1305 everywhere.
//!
//! - [`seal`] / [`open`]: an explicit 24-byte nonce (a counter, see [`counter_nonce`]), for the
//!   handshakes, session frames and drop segments; returns `ciphertext || tag`.
//! - [`xseal`] / [`xopen`]: a fresh random nonce, in pqbox's AEAD format
//!   (`"PQB" || version || type || cipher || nonce(24) || ciphertext || tag`, the header
//!   authenticated too), for envelopes and everything stored.

use pqbox::aead::{self, Algorithm};

use crate::{Error, Result, Rng};

/// The only cipher hush uses.
const ALG: Algorithm = Algorithm::XChaCha20Poly1305;

/// Poly1305 tag length.
pub const TAG_LEN: usize = aead::TAG_LEN;
/// XChaCha20 nonce length.
pub const NONCE_LEN: usize = aead::XCHACHA_NONCE_LEN;
/// Bytes [`xseal`] adds to the plaintext: pqbox's header, the nonce and the tag.
pub const XSEAL_OVERHEAD: usize = pqbox::format::HEADER_LEN + NONCE_LEN + TAG_LEN;

/// The nonce for counter `n`: 16 zero bytes then `n` big-endian.
#[must_use]
pub fn counter_nonce(n: u64) -> [u8; NONCE_LEN] {
    let mut nonce = [0u8; NONCE_LEN];
    nonce[16..].copy_from_slice(&n.to_be_bytes());
    nonce
}

/// XChaCha20-Poly1305 encryption under a nonce the caller never reuses with this key.
#[must_use]
pub fn seal(key: &[u8; 32], nonce: &[u8; NONCE_LEN], aad: &[u8], pt: &[u8]) -> Vec<u8> {
    aead::encrypt_raw(ALG, key, nonce, aad, pt).expect("XChaCha20-Poly1305 takes a 24-byte nonce")
}

/// XChaCha20-Poly1305 decryption.
///
/// # Errors
/// [`Error::Decrypt`] when the tag does not verify.
pub fn open(key: &[u8; 32], nonce: &[u8; NONCE_LEN], aad: &[u8], ct: &[u8]) -> Result<Vec<u8>> {
    let mut pt = aead::decrypt_raw(ALG, key, nonce, aad, ct).map_err(|_| Error::Decrypt)?;
    Ok(core::mem::take(&mut *pt))
}

/// XChaCha20-Poly1305 with a fresh random nonce, in pqbox's AEAD format.
#[must_use]
pub fn xseal<R: Rng + ?Sized>(key: &[u8; 32], aad: &[u8], pt: &[u8], rng: &mut R) -> Vec<u8> {
    aead::encrypt(ALG, key, pt, aad, rng).expect("a 32-byte key")
}

/// The random nonce of what [`xseal`] produced (after pqbox's header), unique per seal.
#[must_use]
pub fn xseal_nonce(data: &[u8]) -> Option<[u8; NONCE_LEN]> {
    let at = pqbox::format::HEADER_LEN;
    data.get(at..at + NONCE_LEN)?.try_into().ok()
}

/// Opens what [`xseal`] produced. Anything but XChaCha20-Poly1305 is refused.
///
/// # Errors
/// [`Error::Malformed`] when it is not a pqbox XChaCha20-Poly1305 ciphertext, [`Error::Decrypt`]
/// when the tag does not verify.
pub fn xopen(key: &[u8; 32], aad: &[u8], data: &[u8]) -> Result<Vec<u8>> {
    let (header, _) = pqbox::format::expect(data, pqbox::format::Kind::AeadCiphertext).map_err(|_| Error::Malformed)?;
    if header.suite != ALG as u8 {
        return Err(Error::Malformed);
    }
    match aead::decrypt(key, data, aad) {
        Ok(mut pt) => Ok(core::mem::take(&mut *pt)),
        Err(pqbox::Error::Decrypt) => Err(Error::Decrypt),
        Err(_) => Err(Error::Malformed),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counter_nonces_round_trip_and_bind() {
        let key = [7u8; 32];
        let ct = seal(&key, &counter_nonce(1), b"aad", b"hello");
        assert_eq!(ct.len(), 5 + TAG_LEN);
        assert_eq!(open(&key, &counter_nonce(1), b"aad", &ct).unwrap(), b"hello");
        assert_eq!(open(&key, &counter_nonce(2), b"aad", &ct), Err(Error::Decrypt));
        assert_eq!(open(&key, &counter_nonce(1), b"other", &ct), Err(Error::Decrypt));
        assert_eq!(open(&[8u8; 32], &counter_nonce(1), b"aad", &ct), Err(Error::Decrypt));
        let mut t = ct;
        t[0] ^= 1;
        assert_eq!(open(&key, &counter_nonce(1), b"aad", &t), Err(Error::Decrypt));
        assert_eq!(counter_nonce(0x0102)[..16], [0u8; 16]);
        assert_eq!(counter_nonce(0x0102)[16..], 0x0102u64.to_be_bytes());
    }

    #[test]
    fn tamper_and_wrong_key_are_rejected() {
        let mut rng = crate::test_rng::rng();
        let key = [7u8; 32];
        let mut ct = xseal(&key, b"aad", b"hello", &mut rng);
        assert_eq!(ct.len(), 5 + XSEAL_OVERHEAD);
        assert_ne!(xseal_nonce(&ct), xseal_nonce(&xseal(&key, b"aad", b"hello", &mut rng)));
        assert_eq!(xseal_nonce(&ct[..10]), None);
        assert_eq!(xopen(&key, b"aad", &ct).unwrap(), b"hello");
        assert_eq!(xopen(&key, b"other", &ct), Err(Error::Decrypt));
        assert_eq!(xopen(&[8u8; 32], b"aad", &ct), Err(Error::Decrypt));
        let last = ct.len() - 1;
        ct[last] ^= 1;
        assert_eq!(xopen(&key, b"aad", &ct), Err(Error::Decrypt));
        assert_eq!(xopen(&key, b"aad", &ct[..10]), Err(Error::Malformed));
        assert_eq!(
            xopen(&key, b"aad", b"not a ciphertext at all, not one"),
            Err(Error::Malformed)
        );
    }

    #[test]
    fn other_ciphers_are_refused() {
        let mut rng = crate::test_rng::rng();
        let key = [7u8; 32];
        let gcm = aead::encrypt(Algorithm::Aes256Gcm, &key, b"hello", b"aad", &mut rng).unwrap();
        assert_eq!(xopen(&key, b"aad", &gcm), Err(Error::Malformed));
    }
}

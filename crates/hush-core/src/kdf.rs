//! Key derivation, MAC and hashing, all from pqbox: HKDF-SHA-256, HMAC-SHA-256, SHA-256 and a
//! constant-time comparison. Every label is a full byte string starting with `hush/v1/`, so no
//! two derivations in the protocol can collide.
//!
//! The protocol writes its derivations as `Extract(salt, ikm)` and `Expand(key, info, L)`. Both
//! are one call to pqbox's HKDF-SHA-256 (RFC 5869, extract then expand):
//!
//! ```text
//! Extract(salt, ikm)  = HKDF(ikm, salt, info = "hush/v1/extract", 32)
//! Expand(key, info, L) = HKDF(key, no salt, info, L)
//! ```

use pqbox::hash::{Algorithm, Hasher};

/// The HKDF info of [`extract`].
const EXTRACT_INFO: &[u8] = b"hush/v1/extract";

/// SHA-256 over the concatenation of `parts`.
#[must_use]
pub fn sha256(parts: &[&[u8]]) -> [u8; 32] {
    pqbox::hash::sha256_parts(parts)
}

/// Streaming SHA-256, for files that do not fit in memory.
#[derive(Clone)]
pub struct Sha256(Hasher);

impl Default for Sha256 {
    fn default() -> Self {
        Self::new()
    }
}

impl Sha256 {
    #[must_use]
    pub fn new() -> Self {
        Self(Hasher::new(Algorithm::Sha256))
    }

    pub fn update(&mut self, data: &[u8]) {
        self.0.update(data);
    }

    #[must_use]
    pub fn finalize(self) -> [u8; 32] {
        self.0.finalize()
    }
}

/// `Extract(salt, ikm)`: a 32-byte key from input keying material.
#[must_use]
pub fn extract(salt: &[u8], ikm: &[u8]) -> [u8; 32] {
    let mut out = [0u8; 32];
    pqbox::kdf::hkdf_sha256_into(ikm, salt, &[EXTRACT_INFO], &mut out).expect("32 bytes is within HKDF bounds");
    out
}

/// `Expand(key, label || extra..., L)` into `out`.
///
/// # Panics
/// Only if `out` is longer than 255 * 32 bytes, which no caller does.
pub fn expand_into(key: &[u8; 32], label: &[u8], extra: &[&[u8]], out: &mut [u8]) {
    let mut info: Vec<&[u8]> = Vec::with_capacity(extra.len() + 1);
    info.push(label);
    info.extend_from_slice(extra);
    pqbox::kdf::hkdf_sha256_into(key, &[], &info, out).expect("output length within HKDF bounds");
}

/// `Expand` to 32 bytes.
#[must_use]
pub fn expand32(key: &[u8; 32], label: &[u8], extra: &[&[u8]]) -> [u8; 32] {
    let mut out = [0u8; 32];
    expand_into(key, label, extra, &mut out);
    out
}

/// `Expand` to 16 bytes.
#[must_use]
pub fn expand16(key: &[u8; 32], label: &[u8], extra: &[&[u8]]) -> [u8; 16] {
    let mut out = [0u8; 16];
    expand_into(key, label, extra, &mut out);
    out
}

/// HMAC-SHA-256(key, parts...).
#[must_use]
pub fn hmac(key: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    pqbox::kdf::hmac_sha256(key, &parts.concat()).expect("HMAC takes any key length")
}

/// Constant-time equality (lengths are not secret).
#[must_use]
pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    pqbox::ct_eq(a, b)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn extract_and_expand_are_pqbox_hkdf() {
        // RFC 5869 test case 1, through pqbox: Expand(Extract(...)) is plain HKDF.
        let ikm = [0x0bu8; 22];
        let salt: Vec<u8> = (0x00..=0x0c).collect();
        let info: Vec<u8> = (0xf0..=0xf9).collect();
        assert_eq!(
            pqbox::kdf::hkdf_sha256(&ikm, &salt, &info, 42).unwrap().to_vec(),
            hex("3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865")
        );
        let prk = extract(&salt, &ikm);
        assert_eq!(
            prk.to_vec(),
            pqbox::kdf::hkdf_sha256(&ikm, &salt, b"hush/v1/extract", 32)
                .unwrap()
                .to_vec()
        );
        let mut okm = [0u8; 42];
        expand_into(&prk, b"label", &[b"extra"], &mut okm);
        assert_eq!(
            okm.to_vec(),
            pqbox::kdf::hkdf_sha256(&prk, b"", b"labelextra", 42).unwrap().to_vec()
        );
        assert_eq!(expand32(&prk, b"label", &[b"extra"]), okm[..32]);
        assert_eq!(expand16(&prk, b"label", &[b"extra"]), okm[..16]);
        // Every input separates the outputs.
        assert_ne!(extract(b"a", b"x"), extract(b"b", b"x"));
        assert_ne!(extract(b"a", b"x"), extract(b"a", b"y"));
        assert_ne!(expand32(&prk, b"a", &[]), expand32(&prk, b"b", &[]));
    }

    #[test]
    fn sha256_and_hmac_known_answers() {
        assert_eq!(
            sha256(&[b"ab", b"c"]).to_vec(),
            hex("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        );
        let mut h = Sha256::new();
        h.update(b"a");
        h.update(b"bc");
        assert_eq!(h.finalize(), sha256(&[b"abc"]));
        // RFC 4231 test case 2.
        assert_eq!(
            hmac(b"Jefe", &[b"what do ya want ", b"for nothing?"]).to_vec(),
            hex("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843")
        );
    }

    #[test]
    fn ct_eq_works() {
        assert!(ct_eq(b"abc", b"abc"));
        assert!(!ct_eq(b"abc", b"abd"));
        assert!(!ct_eq(b"abc", b"ab"));
    }

    pub(crate) fn hex(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }
}
